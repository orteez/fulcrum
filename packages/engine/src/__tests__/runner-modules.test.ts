import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  NBAPlugin,
  QueryASTSchema,
  type PlayerMeta,
  type QueryAST,
  type TeamMeta,
} from '@fulcrum/core';
import { UnknownEntityError } from '../errors.js';
import { metricVarsForCohort } from '../runner/aggregates.js';
import { rollupLineups } from '../runner/chemistry.js';
import { CohortSqlBuilder, buildChemistrySql, SHOT_DOT_LIMIT } from '../runner/cohort-sql.js';
import { dateExtent, EntityIndex, resolveContext } from '../runner/context.js';
import { resolveRibbonCacheGameId } from '../runner/ribbons.js';

const player = (id: string, teamId: string, shortName = id): PlayerMeta => ({
  id,
  sport: 'nba',
  name: id,
  shortName,
  teamId,
  position: 'F',
  jersey: 1,
  aliases: [],
  archetype: 'x',
});
const team = (id: string): TeamMeta => ({
  id,
  sport: 'nba',
  abbr: id.toUpperCase(),
  name: id,
  city: id,
  primaryColor: '#000',
  secondaryColor: '#fff',
});

const PLAYERS = [player('a_one', 'aaa', 'Alpha'), player('b_two', 'aaa', 'Beta'), player('c_three', 'bbb'), player('d_orphan', 'zzz')];
const index = new EntityIndex(PLAYERS, [team('aaa'), team('bbb')]);
const ast = (over: Partial<QueryAST> = {}): QueryAST =>
  QueryASTSchema.parse({ version: 1, subjectPlayerId: 'a_one', wowy: { withIds: ['b_two'], withoutIds: [] }, ...over });

describe('resolveContext (shared by query / chemistry / ribbons)', () => {
  it('resolves plugin, subject, team and roster once', () => {
    const ctx = resolveContext(index, ast(), undefined, { seasons: ['2025-26'], recordedFlags: new Set(['home']) });
    expect(ctx.plugin).toBe(NBAPlugin);
    expect(ctx.subject.id).toBe('a_one');
    expect(ctx.team.id).toBe('aaa');
    expect(ctx.teamPlayers.map((p) => p.id)).toEqual(['a_one', 'b_two']);
    expect(ctx.shortName('b_two')).toBe('Beta');
    expect(ctx.shortName('nobody')).toBe('nobody');
    expect(ctx.footnote()).toContain('Alpha');
  });

  it('throws typed UnknownEntityError for an unknown subject (client fault) and a dangling team (dataset fault)', () => {
    const unknownSubject = (() => {
      try {
        resolveContext(index, ast({ subjectPlayerId: 'ghost' }));
      } catch (err) {
        return err;
      }
    })();
    expect(unknownSubject).toBeInstanceOf(UnknownEntityError);
    expect(unknownSubject).toMatchObject({ kind: 'player', entityId: 'ghost' });
    expect((unknownSubject as Error).message).toBe('Unknown subjectPlayerId "ghost"');

    const dangling = (() => {
      try {
        resolveContext(index, ast({ subjectPlayerId: 'd_orphan', wowy: { withIds: [], withoutIds: [] } }));
      } catch (err) {
        return err;
      }
    })();
    expect(dangling).toMatchObject({ kind: 'team', entityId: 'zzz' });
  });

  it('rejects an unregistered sport before touching the dataset', () => {
    expect(() => resolveContext(index, ast({ sport: 'curling' }))).toThrow(/Unknown sport plugin/);
  });

  it('computes the date extent of cohort rows, ignoring empties', () => {
    expect(dateExtent(['2026-01-05', undefined, ''], ['2026-03-01', '2026-02-01'])).toEqual({
      start: '2026-01-05',
      end: '2026-03-01',
    });
    expect(dateExtent([undefined], [])).toEqual({ start: null, end: null });
  });
});

describe('ribbon cache key canonicalisation', () => {
  const windows = new Map([['aaa', new Set(['g1', 'g2'])]]);
  it('only keeps a requested game the team ribbon can select', () => {
    expect(resolveRibbonCacheGameId(index, windows, ast(), 'g2')).toBe('g2');
    expect(resolveRibbonCacheGameId(index, windows, ast(), 'junk')).toBeNull();
    expect(resolveRibbonCacheGameId(index, windows, ast(), undefined)).toBeNull();
    expect(resolveRibbonCacheGameId(index, windows, ast({ subjectPlayerId: 'c_three', wowy: { withIds: [], withoutIds: [] } }), 'g1')).toBeNull();
  });
});

describe('CohortSqlBuilder', () => {
  const builder = new CohortSqlBuilder(ast(), 'aaa', (id) => index.shortName(id));

  it('samples shots AFTER the cohort filter, one ordered LIMIT subquery per cohort (AGENTS.md rule 4)', () => {
    const sql = builder.shotDots();
    expect(sql).not.toMatch(/USING SAMPLE/i);
    expect(sql.match(/ORDER BY hash\(event_id\)\s+LIMIT 260/g)).toHaveLength(2);
    expect(SHOT_DOT_LIMIT).toBe(260);
  });

  it('aggregates both cohorts on both sides and tracks subject attempts separately', () => {
    expect(builder.stintAggregates('offense')).toContain(builder.compiled.offenseAWhere);
    expect(builder.stintAggregates('offense')).toContain(builder.compiled.offenseBWhere);
    expect(builder.stintAggregates('defense')).toContain(builder.compiled.defenseBWhere);
    expect(builder.zoneAggregates("a_one")).toContain("actor_id = 'a_one'");
    expect(builder.zoneAggregates("o'brien")).toContain("o''brien");
    expect(builder.gameClusters().match(/UNION ALL/g)).toHaveLength(3);
    expect(builder.balance()).toContain("list_has(context_flags, 'b2b')");
  });

  it('compiles game segments with a validated table alias instead of rewriting SQL', () => {
    const sql = builder.gameSegments('g1');
    expect(sql).toContain('o.offense_ids');
    expect(sql).toContain("o.game_id = 'g1'");
    expect(builder.seasonGames()).toContain('LIMIT 24');
  });

  it('builds chemistry SQL that groups by lineup and never names a player', () => {
    const sql = buildChemistrySql(ast(), 'aaa');
    expect(sql.offense).toContain('GROUP BY offense_ids');
    expect(sql.defense).toContain('GROUP BY defense_ids');
    expect(sql.offense).toContain("offense_team_id = 'aaa'");
    expect(sql.defense).toContain("defense_team_id = 'aaa'");
    expect(`${sql.offense}${sql.defense}`).not.toContain('list_has');
    // A traded subject's tenure restricts all three statements (ADR-0028).
    const scoped = buildChemistrySql(ast(), 'aaa', NBAPlugin, ['g1']);
    for (const stmt of [scoped.offense, scoped.defense, scoped.shots]) expect(stmt).toContain("game_id IN ('g1')");
  });

  it('folds lineup totals into nodes and pairs with set membership', () => {
    const roster = [player('a', 'aaa'), player('b', 'aaa'), player('c', 'aaa')];
    const { base, nodes, pairs } = rollupLineups(
      [
        { ids: ['b', 'a', 'guest'], poss: 3, pts: 4, fga: 2 },
        { ids: ['a', 'b', 'c'], poss: 5, pts: 6, fga: 3 },
        { ids: ['c', 'c'], poss: 7, pts: 1, fga: 1 },
        { ids: [], poss: 11, pts: 2, fga: 0 },
      ],
      roster,
    );
    expect(base).toEqual({ poss: 26, pts: 13, fga: 6 });
    expect(nodes.map((n) => n.poss)).toEqual([8, 8, 12]);
    expect(pairs.map((row) => row.map((p) => p.poss))).toEqual([[8, 5], [5], []]);
  });
});

describe('metricVarsForCohort', () => {
  it('binds generic variables plus the plugin-declared extras by name', () => {
    const m = { offRtg: 1, defRtg: 2, netRtg: -1, xOffRtg: 1, xDefRtg: 2, xNetRtg: -1, pace: 3, tsPct: 0.5, efgPct: 0.5, threeFreq: 0.3, possessions: 9, luckOffDelta: 0, luckNetDelta: 0, rimFreq: 0.42 };
    const vars = metricVarsForCohort(m as never, NBAPlugin);
    expect(vars['rimFreq']).toBe(0.42);
    expect(Object.keys(vars)).toHaveLength(14);
    expect(metricVarsForCohort(m as never, { customMetricVars: [] })['rimFreq']).toBeUndefined();
  });
});

describe('runner modules stay free of game-length literals', () => {
  it('takes regulation length from the plugin, never 2880 / 720', () => {
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'runner');
    const files = [...fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => path.join(dir, f)), path.resolve(dir, '..', 'query-runner.ts')];
    expect(files.length).toBeGreaterThan(8);
    for (const file of files) {
      const code = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, `${path.basename(file)} hard-codes a game length`).not.toMatch(/\b(2880|720)\b/);
    }
  });
});
