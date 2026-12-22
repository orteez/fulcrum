import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSportPlugin, HOCKEY_PLAYERS, QueryASTSchema, type FilterNode, type QueryAST } from '@fulcrum/core';
import {
  evaluateChemistryPairWithOracle,
  evaluateQueryWithOracle,
  FulcrumQueryRunner,
  generateHockeyDataset,
  generateRandomAsts,
  inspectDataset,
  UnknownEntityError,
  writeHockeyDatasetToParquet,
} from '../index.js';
import { expectRawParity } from './oracle-helpers.js';

/** The second sport end to end (ADR-0025): same schemas, same SQL, same independent oracle. */
const data = generateHockeyDataset();
const stintsById = new Map(data.stints.map((s) => [s.stint_id, s]));
const teamOf = (id: string) => HOCKEY_PLAYERS.find((p) => p.id === id)!.teamId;
let dir: string;
let runner: FulcrumQueryRunner;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-hockey-'));
  await writeHockeyDatasetToParquet(dir);
  runner = await FulcrumQueryRunner.create(dir, { cacheSize: 0 });
}, 120_000);

afterAll(() => {
  runner?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const ast = (over: Record<string, unknown> = {}): QueryAST =>
  QueryASTSchema.parse({
    sport: 'hockey',
    subjectPlayerId: 'tavio_brennholt',
    wowy: { withIds: ['oren_kastelvik'], withoutIds: [] },
    minPossessions: 10,
    ...over,
  });

describe('synthetic hockey dataset', () => {
  it('is deterministic and records its sport in a valid manifest', () => {
    expect(generateHockeyDataset()).toEqual(data);
    const inspected = inspectDataset(dir);
    expect(inspected.state).toBe('valid');
    expect((inspected.manifest as { sport?: string }).sport).toBe('hockey');
    expect(runner.sport).toBe('hockey');
    expect(runner.stats.stints).toBe(data.stints.length);
    expect(runner.stats.events).toBe(data.events.length);
  });

  it('keeps hockey domain invariants (independent of the query layer)', () => {
    const plugin = getSportPlugin('hockey');
    const goalies = new Set(HOCKEY_PLAYERS.filter((p) => p.position === 'G').map((p) => p.id));
    expect(new Set(data.stints.map((s) => s.game_id)).size).toBe(60);
    for (const s of data.stints) {
      for (const ids of [s.offense_ids, s.defense_ids]) {
        expect(ids).toHaveLength(6);
        expect(ids.filter((i) => goalies.has(i))).toHaveLength(1);
      }
      expect(s.period).toBeLessThanOrEqual(4);
      expect(s.points).toBe(s.fgm);
      expect(s.fg3a + s.fta).toBe(0);
      // home ice is team-asymmetric: exactly one perspective carries it
      expect(s.context_flags.includes('home')).not.toBe(s.defense_context_flags!.includes('home'));
    }
    for (const e of data.events) {
      expect(e.shot_zone).toBe(plugin.classifyZone(e.x, e.y));
      expect(goalies.has(e.actor_id)).toBe(false);
    }
    const goals = data.events.reduce((a, e) => a + e.value, 0);
    const xg = data.events.reduce((a, e) => a + e.expected_value, 0);
    expect(goals / data.events.length).toBeGreaterThan(0.04);
    expect(goals / data.events.length).toBeLessThan(0.13);
    expect(Math.abs(goals - xg)).toBeLessThan(3 * Math.sqrt(goals));
    expect(data.stints.some((s) => s.period === 4)).toBe(true);
  });
});

describe('oracle parity on hockey', () => {
  it('matches raw totals, zone counts and key-zone share for 100 random ASTs', async () => {
    const asts = generateRandomAsts(20260421, 100, HOCKEY_PLAYERS);
    let nonEmpty = 0;
    for (const q of asts) {
      expect(q.sport).toBe('hockey');
      const res = await runner.executeQuery(q);
      const oracle = evaluateQueryWithOracle(q, teamOf(q.subjectPlayerId), data.stints, data.events);
      const label = JSON.stringify(q);
      for (const cohort of ['cohortA', 'cohortB'] as const) {
        for (const side of ['off', 'def'] as const) {
          for (const [field, value] of Object.entries(oracle[cohort][side])) {
            expect(res.rawTotals[cohort][side][field as keyof typeof oracle.cohortA.off], label).toBeCloseTo(value, 6);
          }
        }
        // independent textbook metrics: goals per 100 possessions and goals per attempt
        const { off } = oracle[cohort];
        expect(res[cohort].offRtg).toBeCloseTo(off.possessions ? (100 * off.points) / off.possessions : 0, 8);
        expect(res[cohort].tsPct).toBeCloseTo(off.fga ? off.points / off.fga : 0, 8);
        expect(res[cohort].efgPct).toBeCloseTo(off.fga ? off.fgm / off.fga : 0, 8);
        const { shotAttempts, rimAttempts } = oracle[cohort];
        expect(res[cohort].keyZoneShare).toBeCloseTo(shotAttempts ? rimAttempts / shotAttempts : 0, 8);
      }
      const zones = res.deltaCourt.zones;
      expect(Object.fromEntries(zones.filter((z) => z.withAttempts).map((z) => [z.zoneId, z.withAttempts])), label).toEqual(
        oracle.zoneCountsA,
      );
      if (res.cohortA.possessions > 0) nonEmpty++;
    }
    expect(nonEmpty).toBeGreaterThan(40);
  }, 60_000);

  it('applies asymmetric flags and stint ranges identically on query, chemistry and ribbons', async () => {
    const filters: FilterNode[] = [
      { type: 'context', flag: 'vs_strong_def', value: true },
      { type: 'context', flag: 'home', value: false },
      { type: 'range', field: 'duration_sec', min: 40, max: 46 },
      { type: 'range', field: 'possessions', min: 2 },
    ];
    for (const filter of filters) {
      const q = ast({ filter });
      const res = await runner.executeQuery(q);
      const oracle = evaluateQueryWithOracle(q, 'hcg', data.stints, data.events);
      expectRawParity(filter.type, res.rawTotals, oracle); // float sums depend on row order (ADR-0026)
      expect(res.cohortA.defPossessions).toBeGreaterThan(0);

      const chem = await runner.executeChemistryQuery(q);
      const pair = evaluateChemistryPairWithOracle('hcg', 'tavio_brennholt', 'oren_kastelvik', filter, data.stints);
      const edge = chem.edges.find((e) => [e.source, e.target].sort().join() === 'oren_kastelvik,tavio_brennholt')!;
      expect(edge.sharedPossessions).toBe(pair.sharedPossessions);
      expect(edge.netRtg).toBeCloseTo(pair.netRtg, 8);

      const ribbons = await runner.executeRibbonQuery(q);
      expect(ribbons.gameSegments.length).toBeGreaterThan(0);
      for (const seg of ribbons.gameSegments) {
        expect(seg.lineupIds).toHaveLength(6);
        expect(seg.startSec).toBeLessThan(3900);
        const s = stintsById.get(seg.stintId)!;
        if (seg.matchesCohortA && filter.type === 'context') {
          expect(s.context_flags.includes(filter.flag)).toBe(filter.value);
        }
      }
    }
  });

  it('serves hockey balance covariates and a hockey fingerprint', async () => {
    const res = await runner.executeQuery(ast());
    expect(res.balance.covariates.map((c) => c.id)).toEqual([
      ...getSportPlugin('hockey').balanceCovariates.map((c) => c.id),
      'scoreDiff',
    ]);
    expect(res.balance.covariates.find((c) => c.id === 'home')!.a).toBeGreaterThan(0.2);
    const ids = res.fingerprint!.items.map((i) => i.metricId);
    expect(ids).toContain('innerSlotFreq');
    expect(ids).not.toContain('rimFreq');
    expect(res.fingerprint!.items.find((i) => i.metricId === 'pace')!.label).toBe('Pace (poss/60m)');
    expect(res.deltaCourt.zones).toHaveLength(6);
    expect(res.deltaCourt.shotDots.length).toBeGreaterThan(0);
    // planted effect: more inner-slot shots with his playmaker
    expect(res.cohortA.keyZoneShare).toBeGreaterThan(res.cohortB.keyZoneShare);
  });

  it('rejects an AST whose sport is not the dataset sport', async () => {
    for (const run of [
      () => runner.executeQuery(ast({ sport: 'nba' })),
      () => runner.executeChemistryQuery(ast({ sport: 'nba' })),
      () => runner.executeRibbonQuery(ast({ sport: 'nba' })),
    ]) {
      await expect(run()).rejects.toBeInstanceOf(UnknownEntityError);
    }
  });
});
