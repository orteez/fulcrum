import { describe, expect, it, afterAll, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { QueryASTSchema, type QueryAST } from '@fulcrum/core';
import {
  evaluateChemistryPairWithOracle,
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
      expect(sqlRes.cohortA.rimFreq, `${q.name} A rimFreq`).toBeCloseTo(oracle.cohortA.rimFreq, 5);
      expect(sqlRes.cohortB.rimFreq, `${q.name} B rimFreq`).toBeCloseTo(oracle.cohortB.rimFreq, 5);
      const expectedTotalA = Object.values(oracle.zoneCountsA).reduce((a, b) => a + b, 0);
      const expectedTotalB = Object.values(oracle.zoneCountsB).reduce((a, b) => a + b, 0);
      expect(sqlRes.deltaCourt.totalWithShots, `${q.name} totalWithShots`).toBe(expectedTotalA);
      expect(sqlRes.deltaCourt.totalWithoutShots, `${q.name} totalWithoutShots`).toBe(expectedTotalB);
      expect(sqlRes.fingerprint?.items.length).toBe(16);
      expect(sqlRes.queryTimeMs, `${q.name} latency`).toBeLessThan(100);
    }
  });

  it('supports duration_sec and possessions range filters across query, chemistry, and ribbons', async () => {
    const asts: QueryAST[] = [
      QueryASTSchema.parse({
        version: 1,
        sport: 'nba',
        subjectPlayerId: 'nikola_jokic',
        wowy: { withIds: ['jamal_murray'], withoutIds: [] },
        filter: { type: 'range', field: 'duration_sec', min: 80 },
        minPossessions: 10,
        customMetrics: [],
      }),
      QueryASTSchema.parse({
        version: 1,
        sport: 'nba',
        subjectPlayerId: 'nikola_jokic',
        wowy: { withIds: ['jamal_murray'], withoutIds: [] },
        filter: { type: 'range', field: 'possessions', min: 3 },
        minPossessions: 10,
        customMetrics: [],
      }),
    ];

    for (const ast of asts) {
      const sqlRes = await runner.executeQuery(ast);
      const oracle = evaluateQueryWithOracle(ast, 'den', raw.stints, raw.events);
      expect(sqlRes.cohortA.possessions).toBe(oracle.cohortA.possessions);
      expect(sqlRes.cohortB.possessions).toBe(oracle.cohortB.possessions);
      const expectedTotalA = Object.values(oracle.zoneCountsA).reduce((a, b) => a + b, 0);
      expect(sqlRes.deltaCourt.totalWithShots).toBe(expectedTotalA);

      const chem = await runner.executeChemistryQuery(ast);
      const edge = chem.edges.find(
        (e) =>
          (e.source === 'nikola_jokic' && e.target === 'jamal_murray') ||
          (e.source === 'jamal_murray' && e.target === 'nikola_jokic'),
      );
      const pairOracle = evaluateChemistryPairWithOracle(
        'den',
        'nikola_jokic',
        'jamal_murray',
        ast.filter,
        raw.stints,
      );
      expect(edge?.sharedPossessions).toBe(pairOracle.sharedPossessions);
      expect(edge?.netRtg).toBeCloseTo(pairOracle.netRtg, 4);

      const rib = await runner.executeRibbonQuery(ast);
      expect(rib.gameSegments.length).toBeGreaterThan(0);
    }
  });

  it('evaluates asymmetric defensive context flags accurately (and supports legacy parquet)', async () => {
    // Verify generated raw stints assign defense_context_flags from the defender's perspective
    const denDefVsBos = raw.stints.filter(
      (s) => s.defense_team_id === 'den' && s.offense_team_id === 'bos',
    );
    const denDefVsGsw = raw.stints.filter(
      (s) => s.defense_team_id === 'den' && s.offense_team_id === 'gsw',
    );
    expect(denDefVsBos.length).toBeGreaterThan(0);
    expect(denDefVsGsw.length).toBeGreaterThan(0);
    expect(denDefVsBos.every((s) => s.defense_context_flags?.includes('vs_top10_def'))).toBe(true);
    expect(denDefVsGsw.every((s) => !s.defense_context_flags?.includes('vs_top10_def'))).toBe(true);

    const vsTop10Ast = QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: [], withoutIds: [] },
      filter: { type: 'context', flag: 'vs_top10_def', value: true },
      minPossessions: 10,
      customMetrics: [],
    });
    const top10Res = await runner.executeQuery(vsTop10Ast);
    const top10Oracle = evaluateQueryWithOracle(vsTop10Ast, 'den', raw.stints, raw.events);
    expect(top10Res.cohortA.defPossessions).toBeGreaterThan(0);
    expect(top10Res.cohortA.defRtg).toBeGreaterThan(0);
    expect(top10Res.cohortA.defPossessions).toBe(top10Oracle.cohortA.defPossessions);
    expect(top10Res.cohortA.defRtg).toBeCloseTo(top10Oracle.cohortA.defRtg, 5);
    expect(top10Res.cohortB.defRtg).toBeCloseTo(top10Oracle.cohortB.defRtg, 5);

    const chemTop10 = await runner.executeChemistryQuery(vsTop10Ast);
    const pairTop10 = evaluateChemistryPairWithOracle(
      'den',
      'nikola_jokic',
      'jamal_murray',
      vsTop10Ast.filter,
      raw.stints,
    );
    const edgeTop10 = chemTop10.edges.find(
      (e) =>
        (e.source === 'nikola_jokic' && e.target === 'jamal_murray') ||
        (e.source === 'jamal_murray' && e.target === 'nikola_jokic'),
    );
    expect(edgeTop10?.defRtg).toBeCloseTo(pairTop10.defRtg, 4);

    const b2bAst = QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: ['jamal_murray'], withoutIds: [] },
      filter: { type: 'context', flag: 'b2b', value: true },
      minPossessions: 10,
      customMetrics: [],
    });
    const b2bRes = await runner.executeQuery(b2bAst);
    const b2bOracle = evaluateQueryWithOracle(b2bAst, 'den', raw.stints, raw.events);
    expect(b2bRes.cohortA.defPossessions).toBe(b2bOracle.cohortA.defPossessions);
    expect(b2bRes.cohortA.defRtg).toBeCloseTo(b2bOracle.cohortA.defRtg, 5);

    // Legacy stints.parquet compatibility (no defense_context_flags column)
    const legacyDir = path.join(os.tmpdir(), `fulcrum-legacy-test-${Date.now()}`);
    fs.mkdirSync(legacyDir, { recursive: true });
    let legacyRunner: FulcrumQueryRunner | undefined;
    try {
      for (const f of ['teams.parquet', 'players.parquet', 'events.parquet']) {
        fs.copyFileSync(path.join(tmpDir, f), path.join(legacyDir, f));
      }
      const inst = await DuckDBInstance.create(':memory:');
      const conn = await inst.connect();
      try {
        const src = path.join(tmpDir, 'stints.parquet').replace(/'/g, "''");
        const dst = path.join(legacyDir, 'stints.parquet').replace(/'/g, "''");
        await conn.run(
          `COPY (SELECT * EXCLUDE (defense_context_flags) FROM read_parquet('${src}')) TO '${dst}' (FORMAT PARQUET, COMPRESSION ZSTD)`,
        );
      } finally {
        conn.closeSync();
        inst.closeSync();
      }
      legacyRunner = await FulcrumQueryRunner.create(legacyDir);
      const legacyRes = await legacyRunner.executeQuery(vsTop10Ast);
      expect(legacyRes.cohortA.defPossessions).toBe(top10Oracle.cohortA.defPossessions);
      expect(legacyRes.cohortA.defRtg).toBeCloseTo(top10Oracle.cohortA.defRtg, 5);
    } finally {
      legacyRunner?.close();
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('compares team shots apples-to-apples for ON/OFF splits and preserves subject shotShare', async () => {
    const ast = QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: [], withoutIds: [] },
      minPossessions: 20,
      customMetrics: [],
    });
    const sqlRes = await runner.executeQuery(ast);
    const oracle = evaluateQueryWithOracle(ast, 'den', raw.stints, raw.events);
    const expectedTotalA = Object.values(oracle.zoneCountsA).reduce((a, b) => a + b, 0);
    const expectedTotalB = Object.values(oracle.zoneCountsB).reduce((a, b) => a + b, 0);

    expect(sqlRes.deltaCourt.totalWithShots).toBe(expectedTotalA);
    expect(sqlRes.deltaCourt.totalWithoutShots).toBe(expectedTotalB);
    expect(sqlRes.cohortA.rimFreq).toBeCloseTo(oracle.cohortA.rimFreq, 5);
    expect(sqlRes.cohortB.rimFreq).toBeCloseTo(oracle.cohortB.rimFreq, 5);

    const shotShareItem = sqlRes.fingerprint?.items.find((x) => x.metricId === 'shotShare');
    expect(shotShareItem).toBeDefined();
    expect(shotShareItem!.valueA).toBeGreaterThan(0);
    expect(shotShareItem!.valueA).toBeLessThan(0.5);
    expect(shotShareItem!.valueB).toBe(0);
  });

  it('samples up to 260 shot chart dots after applying cohort filters', async () => {
    const ast = QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: [], withoutIds: [] },
      minPossessions: 20,
      customMetrics: [],
    });
    const sqlRes = await runner.executeQuery(ast);
    const dotsA = sqlRes.deltaCourt.shotDots.filter((d) => d.cohort === 'a');
    const dotsB = sqlRes.deltaCourt.shotDots.filter((d) => d.cohort === 'b');
    expect(sqlRes.deltaCourt.totalWithShots).toBeGreaterThan(260);
    expect(dotsA.length).toBe(260);
    expect(dotsB.length).toBe(Math.min(260, sqlRes.deltaCourt.totalWithoutShots));
  });

  it('handles 12 overlapping concurrent queries safely via isolated DuckDB connections', async () => {
    const baseAst = QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] },
      filter: { type: 'context', flag: 'garbage_time', value: false },
      minPossessions: 20,
      customMetrics: [],
    });
    const seqQuery = await runner.executeQuery(baseAst);
    const seqChem = await runner.executeChemistryQuery(baseAst);
    const seqRib = await runner.executeRibbonQuery(baseAst);

    const results = await Promise.all([
      runner.executeQuery(baseAst),
      runner.executeChemistryQuery(baseAst),
      runner.executeRibbonQuery(baseAst),
      runner.executeQuery(baseAst),
      runner.executeChemistryQuery(baseAst),
      runner.executeRibbonQuery(baseAst),
      runner.executeQuery(baseAst),
      runner.executeChemistryQuery(baseAst),
      runner.executeRibbonQuery(baseAst),
      runner.executeQuery(baseAst),
      runner.executeChemistryQuery(baseAst),
      runner.executeRibbonQuery(baseAst),
    ]);

    for (let i = 0; i < 12; i += 3) {
      const q = results[i] as Awaited<ReturnType<typeof runner.executeQuery>>;
      const c = results[i + 1] as Awaited<ReturnType<typeof runner.executeChemistryQuery>>;
      const r = results[i + 2] as Awaited<ReturnType<typeof runner.executeRibbonQuery>>;
      expect(q.cohortA.possessions).toBe(seqQuery.cohortA.possessions);
      expect(q.cohortA.netRtg).toBeCloseTo(seqQuery.cohortA.netRtg, 5);
      expect(c.teamBaselineNetRtg).toBeCloseTo(seqChem.teamBaselineNetRtg, 5);
      expect(r.gameSegments.length).toBe(seqRib.gameSegments.length);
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
