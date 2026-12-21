import { describe, expect, it, afterAll, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QueryASTSchema, type QueryAST } from '@fulcrum/core';
import {
  evaluateQueryWithOracle,
  FulcrumQueryRunner,
  generateNbaDataset,
  writeDatasetToParquet,
} from '../index.js';

describe('@fulcrum/engine', () => {
  const tmpDir = path.join(os.tmpdir(), `fulcrum-engine-test-${Date.now()}`);
  let runner: FulcrumQueryRunner;
  let raw: ReturnType<typeof generateNbaDataset>;

  beforeAll(async () => {
    raw = generateNbaDataset({ games: 40, seed: 20260421 });
    await writeDatasetToParquet(tmpDir, { games: 40, seed: 20260421 });
    runner = await FulcrumQueryRunner.create(tmpDir);
  });

  afterAll(() => {
    runner?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('loads Parquet tables and exposes accurate row counts', () => {
    expect(runner.teams.length).toBe(4);
    expect(runner.players.length).toBe(24);
    expect(runner.stats.stints).toBe(raw.stints.length);
    expect(runner.stats.events).toBe(raw.events.length);
  });

  it('matches brute-force reference oracle exactly across complex WOWY + nested filters', async () => {
    const queries: Array<{ name: string; teamId: string; ast: QueryAST }> = [
      {
        name: 'Jokic with Murray without Gordon non-garbage',
        teamId: 'den',
        ast: QueryASTSchema.parse({
          version: 1,
          sport: 'nba',
          subjectPlayerId: 'nikola_jokic',
          wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] },
          filter: { type: 'context', flag: 'garbage_time', value: false },
          minPossessions: 20,
          customMetrics: [],
        }),
      },
      {
        name: 'Curry without Draymond (OR clutch/b2b)',
        teamId: 'gsw',
        ast: QueryASTSchema.parse({
          version: 1,
          sport: 'nba',
          subjectPlayerId: 'stephen_curry',
          wowy: { withIds: [], withoutIds: ['draymond_green'] },
          filter: {
            type: 'group',
            op: 'OR',
            children: [
              { type: 'context', flag: 'clutch', value: true },
              { type: 'context', flag: 'b2b', value: true },
            ],
          },
          minPossessions: 10,
          customMetrics: [],
        }),
      },
      {
        name: 'Tatum with White & Holiday (symmetric score_diff range)',
        teamId: 'bos',
        ast: QueryASTSchema.parse({
          version: 1,
          sport: 'nba',
          subjectPlayerId: 'jayson_tatum',
          wowy: { withIds: ['derrick_white', 'jrue_holiday'], withoutIds: [] },
          filter: { type: 'range', field: 'score_diff', min: -8, max: 8 },
          minPossessions: 10,
          customMetrics: [],
        }),
      },
      {
        name: 'SGA On vs Off (NOT playoffs)',
        teamId: 'okc',
        ast: QueryASTSchema.parse({
          version: 1,
          sport: 'nba',
          subjectPlayerId: 'shai_gilgeous_alexander',
          wowy: { withIds: [], withoutIds: [] },
          filter: { type: 'not', child: { type: 'context', flag: 'playoffs', value: true } },
          minPossessions: 10,
          customMetrics: [],
        }),
      },
    ];

    for (const q of queries) {
      const sqlRes = await runner.executeQuery(q.ast);
      const oracle = evaluateQueryWithOracle(q.ast, q.teamId, raw.stints, raw.events);

      expect(sqlRes.cohortA.possessions, `${q.name} A poss`).toBe(oracle.cohortA.possessions);
      expect(sqlRes.cohortB.possessions, `${q.name} B poss`).toBe(oracle.cohortB.possessions);
      expect(sqlRes.cohortA.offRtg, `${q.name} A offRtg`).toBeCloseTo(oracle.cohortA.offRtg, 5);
      expect(sqlRes.cohortA.defRtg, `${q.name} A defRtg`).toBeCloseTo(oracle.cohortA.defRtg, 5);
      expect(sqlRes.cohortB.offRtg, `${q.name} B offRtg`).toBeCloseTo(oracle.cohortB.offRtg, 5);
      expect(sqlRes.cohortB.defRtg, `${q.name} B defRtg`).toBeCloseTo(oracle.cohortB.defRtg, 5);
      expect(sqlRes.cohortA.xOffRtg, `${q.name} A xOffRtg`).toBeCloseTo(oracle.cohortA.xOffRtg, 4);
      expect(sqlRes.cohortA.tsPct, `${q.name} A tsPct`).toBeCloseTo(oracle.cohortA.tsPct, 5);
      expect(sqlRes.fingerprint?.items.length).toBe(16);
      expect(sqlRes.queryTimeMs, `${q.name} latency`).toBeLessThan(100);
    }
  });

  it('computes Chemistry Graph matching brute-force pair oracle under 100ms', async () => {
    const ast = QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: ['jamal_murray'], withoutIds: [] },
      filter: { type: 'context', flag: 'garbage_time', value: false },
      minPossessions: 20,
      customMetrics: [],
    });

    const graph = await runner.executeChemistryQuery(ast);
    expect(graph.nodes.length).toBe(6);
    expect(graph.edges.length).toBeGreaterThan(0);
    expect(graph.queryTimeMs).toBeLessThan(100);

    const edge = graph.edges.find(
      (e) =>
        (e.source === 'nikola_jokic' && e.target === 'jamal_murray') ||
        (e.source === 'jamal_murray' && e.target === 'nikola_jokic'),
    );
    expect(edge).toBeDefined();

    const { evaluateChemistryPairWithOracle } = await import('../reference-oracle.js');
    const oracle = evaluateChemistryPairWithOracle(
      'den',
      'nikola_jokic',
      'jamal_murray',
      ast.filter,
      raw.stints,
    );
    expect(edge?.sharedPossessions).toBe(oracle.sharedPossessions);
    expect(edge?.netRtg).toBeCloseTo(oracle.netRtg, 4);
  });

  it('computes Stint Ribbons and continuity bands under 100ms', async () => {
    const ast = QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: ['jamal_murray'], withoutIds: [] },
      filter: { type: 'context', flag: 'garbage_time', value: false },
      minPossessions: 20,
      customMetrics: [],
    });

    const ribbons = await runner.executeRibbonQuery(ast);
    expect(ribbons.seasonGames.length).toBeGreaterThan(0);
    expect(ribbons.selectedGameId).toBeTruthy();
    expect(ribbons.gameSegments.length).toBeGreaterThan(0);
    expect(ribbons.continuityBands.length).toBe(6);
    expect(ribbons.queryTimeMs).toBeLessThan(100);
  });
});
