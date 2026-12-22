import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryASTSchema, type FilterNode, type QueryAST } from '@fulcrum/core';
import { generateNbaDataset, type GeneratedDataset } from '../generator.js';
import { writeParquetDataset } from '../parquet-writer.js';
import { FulcrumQueryRunner } from '../query-runner.js';
import { generateRandomAsts } from '../random-ast.js';
import { evaluateChemistryPairWithOracle, evaluateQueryWithOracle } from '../reference-oracle.js';
import { NBA_PLAYERS, NBA_TEAMS } from '../roster-data.js';

const RAW = ['possessions', 'durationSec', 'points', 'expectedPoints', 'fga', 'fgm', 'fg3a', 'fg3m', 'fta', 'ftm', 'tov', 'oreb'] as const;
const SEASONS = ['2024-25', '2025-26'];

const ast = (filter?: FilterNode, over: Record<string, unknown> = {}): QueryAST =>
  QueryASTSchema.parse({ version: 1, subjectPlayerId: 'nikola_jokic', filter, ...over });
const home = (value: boolean): FilterNode => ({ type: 'context', flag: 'home', value });

/** The synthetic data with the two things only real data has: a second season and a home side per game. */
function withSeasonsAndHome(): GeneratedDataset {
  const data = generateNbaDataset({ games: 40, seed: 11 });
  const gameIds = [...new Set(data.stints.map((s) => s.game_id))].sort();
  const season = new Map(gameIds.map((id, i) => [id, SEASONS[i % 3 === 0 ? 0 : 1]!]));
  const teams = new Map(data.stints.map((s) => [s.game_id, [s.offense_team_id, s.defense_team_id].sort()]));
  const homeTeam = new Map(gameIds.map((id, i) => [id, teams.get(id)![i % 2]!]));
  const flags = (game: string, team: string, base: readonly string[]) =>
    homeTeam.get(game) === team ? [...base, 'home'] : [...base];
  for (const s of data.stints) {
    s.season = season.get(s.game_id)!;
    s.context_flags = flags(s.game_id, s.offense_team_id, s.context_flags);
    s.defense_context_flags = flags(s.game_id, s.defense_team_id, s.defense_context_flags!);
  }
  for (const e of data.events) {
    e.season = season.get(e.game_id)!;
    e.context_flags = flags(e.game_id, e.team_id, e.context_flags);
  }
  return data;
}

describe('season filter and home flag (ADR-0029)', () => {
  const dirs: string[] = [];
  let data: GeneratedDataset;
  let rich: FulcrumQueryRunner;
  let plain: FulcrumQueryRunner;
  let plainData: GeneratedDataset;

  const serve = async (rows: GeneratedDataset) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-coverage-'));
    dirs.push(dir);
    await writeParquetDataset(dir, {
      seed: 0,
      games: new Set(rows.stints.map((s) => s.game_id)).size,
      generate: () => ({ teams: NBA_TEAMS, players: NBA_PLAYERS, ...rows }),
    });
    return FulcrumQueryRunner.create(dir, { cacheSize: 0 });
  };

  beforeAll(async () => {
    data = withSeasonsAndHome();
    plainData = generateNbaDataset({ games: 40, seed: 11 });
    [rich, plain] = await Promise.all([serve(data), serve(plainData)]);
  }, 120_000);

  afterAll(() => {
    rich?.close();
    plain?.close();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  async function expectParity(runner: FulcrumQueryRunner, rows: GeneratedDataset, query: QueryAST) {
    const teamId = NBA_PLAYERS.find((p) => p.id === query.subjectPlayerId)!.teamId;
    const sql = (await runner.executeQuery(query)).rawTotals;
    const oracle = evaluateQueryWithOracle(query, teamId, rows.stints, rows.events);
    for (const c of ['cohortA', 'cohortB'] as const) {
      for (const side of ['off', 'def'] as const) {
        for (const f of RAW) expect(sql[c][side][f], `${c}.${side}.${f} ${JSON.stringify(query.filter)}`).toBeCloseTo(oracle[c][side][f], 6);
      }
    }
    return sql;
  }

  it('matches the oracle on random ASTs on both a two-season home/away dataset and a plain one', async () => {
    for (const query of generateRandomAsts(2909, 60, NBA_PLAYERS)) {
      await expectParity(rich, data, query);
      await expectParity(plain, plainData, query);
    }
  }, 120_000);

  it('partitions the team by season and by home/away, on both sides', async () => {
    const all = await expectParity(rich, data, ast());
    for (const split of [
      SEASONS.map((s): FilterNode => ({ type: 'season', seasons: [s] })),
      [home(true), home(false)],
    ]) {
      const parts = await Promise.all(split.map((f) => expectParity(rich, data, ast(f))));
      for (const side of ['off', 'def'] as const) {
        const [a, b] = parts.map((p) => p.cohortA[side].possessions);
        expect(a! * b!).toBeGreaterThan(0);
        expect(a! + b!).toBeCloseTo(all.cohortA[side].possessions, 6);
      }
    }
    // A home stint's defense is on the road: the two perspectives never share the flag.
    const homeGames = (key: 'offense_team_id' | 'defense_team_id', flags: 'context_flags' | 'defense_context_flags') =>
      data.stints.filter((s) => s[key] === 'den' && s[flags]!.includes('home')).map((s) => s.game_id);
    expect(new Set(homeGames('offense_team_id', 'context_flags'))).toEqual(
      new Set(homeGames('defense_team_id', 'defense_context_flags')),
    );
  });

  it('filters chemistry, ribbons and shots by season and home', async () => {
    const filter: FilterNode = { type: 'group', op: 'AND', children: [{ type: 'season', seasons: ['2024-25'] }, home(true)] };
    const graph = await rich.executeChemistryQuery(ast(filter));
    const edge = graph.edges.find((e) => e.sharedPossessions > 0)!;
    const pair = evaluateChemistryPairWithOracle('den', edge.source, edge.target, filter, data.stints, {
      playerId: 'nikola_jokic',
    });
    expect(edge.sharedPossessions).toBe(pair.sharedPossessions);
    expect(edge.netRtg).toBeCloseTo(pair.netRtg, 6);

    const ribbons = await rich.executeRibbonQuery(ast(filter));
    const selected = data.stints.find((s) => s.game_id === ribbons.selectedGameId)!;
    expect(selected.season).toBe('2024-25');
    expect(ribbons.gameSegments.some((s) => s.matchesCohortA)).toBe(true);

    const result = await rich.executeQuery(ast(filter));
    const court = result.deltaCourt.zones.reduce((n, z) => n + z.withAttempts, 0);
    expect(court).toBeGreaterThan(0);
    expect(court).toBe(result.rawTotals.cohortA.off.fga);
  });

  it('treats an unrecorded flag as no data under either polarity, with a reason and no home balance row', async () => {
    for (const filter of [home(true), home(false), { type: 'not', child: home(true) } as FilterNode]) {
      const res = await plain.executeQuery(ast(filter));
      expect(res.cohortA.cohortEmpty && res.cohortB.cohortEmpty).toBe(true);
      expect(res.warnings.join(' ')).toMatch(/does not record "Home Games"/);
      expect((await plain.executeChemistryQuery(ast(filter))).edges.every((e) => e.sharedPossessions === 0)).toBe(true);
    }
    const res = await plain.executeQuery(ast());
    expect(res.balance.covariates.map((c) => c.id)).not.toContain('home');
    expect(res.warnings.join(' ')).not.toMatch(/home|season/i);
    expect((await rich.executeQuery(ast())).balance.covariates.map((c) => c.id)).toContain('home');
  });

  it('says so when baselines pool several seasons, or a season is not in the data', async () => {
    expect((await rich.executeQuery(ast())).warnings.join(' ')).toMatch(/pool all 2 seasons .*2024-25, 2025-26/);
    const res = await plain.executeQuery(ast({ type: 'season', seasons: ['2019-20'] }));
    expect(res.cohortA.cohortEmpty).toBe(true);
    expect(res.warnings.join(' ')).toMatch(/Season 2019-20 is not in this dataset \(it holds 2025-26\)/);
  });
});
