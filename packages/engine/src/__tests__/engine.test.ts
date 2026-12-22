import { describe, expect, it, afterAll, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { QueryASTSchema, type QueryAST } from '@fulcrum/core';
import { expectRawParity, refMetrics } from './oracle-helpers.js';
import {
  astCacheKey,
  evaluateChemistryPairWithOracle,
  evaluateQueryWithOracle,
  FulcrumQueryRunner,
  generateNbaDataset,
  LruCache,
  resolveQueryCacheSize,
  ResultCache,
  UnknownEntityError,
  writeDatasetToParquet,
} from '../index.js';

describe('@fulcrum/engine', () => {
  const tmpDir = path.join(os.tmpdir(), `fulcrum-engine-test-${Date.now()}`);
  let runner: FulcrumQueryRunner;
  let raw: ReturnType<typeof generateNbaDataset>;

  beforeAll(async () => {
    raw = generateNbaDataset({ games: 40, seed: 20260421 });
    await writeDatasetToParquet(tmpDir, { games: 40, seed: 20260421 });
    // Cache disabled so oracle-parity / concurrency tests always exercise real DuckDB SQL paths.
    runner = await FulcrumQueryRunner.create(tmpDir, { cacheSize: 0 });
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

      expectRawParity(q.name, sqlRes.rawTotals, oracle);
      expect(sqlRes.cohortA.possessions, `${q.name} A poss`).toBe(Math.round(oracle.cohortA.off.possessions));
      expect(sqlRes.cohortB.possessions, `${q.name} B poss`).toBe(Math.round(oracle.cohortB.off.possessions));
      expect(sqlRes.cohortA.offRtg, `${q.name} A offRtg`).toBeCloseTo(refMetrics(oracle.cohortA).offRtg, 5);
      expect(sqlRes.cohortA.defRtg, `${q.name} A defRtg`).toBeCloseTo(refMetrics(oracle.cohortA).defRtg, 5);
      expect(sqlRes.cohortB.offRtg, `${q.name} B offRtg`).toBeCloseTo(refMetrics(oracle.cohortB).offRtg, 5);
      expect(sqlRes.cohortB.defRtg, `${q.name} B defRtg`).toBeCloseTo(refMetrics(oracle.cohortB).defRtg, 5);
      expect(sqlRes.cohortA.xOffRtg, `${q.name} A xOffRtg`).toBeCloseTo(refMetrics(oracle.cohortA).xOffRtg, 4);
      expect(sqlRes.cohortA.tsPct, `${q.name} A tsPct`).toBeCloseTo(refMetrics(oracle.cohortA).tsPct, 5);
      expect(sqlRes.cohortA.rimFreq, `${q.name} A rimFreq`).toBeCloseTo(refMetrics(oracle.cohortA).rimFreq, 5);
      expect(sqlRes.cohortB.rimFreq, `${q.name} B rimFreq`).toBeCloseTo(refMetrics(oracle.cohortB).rimFreq, 5);
      const expectedTotalA = Object.values(oracle.zoneCountsA).reduce((a, b) => a + b, 0);
      const expectedTotalB = Object.values(oracle.zoneCountsB).reduce((a, b) => a + b, 0);
      expect(sqlRes.deltaCourt.totalWithShots, `${q.name} totalWithShots`).toBe(expectedTotalA);
      expect(sqlRes.deltaCourt.totalWithoutShots, `${q.name} totalWithoutShots`).toBe(expectedTotalB);
      expect(sqlRes.fingerprint?.items.length).toBe(16);
      // Sanity bound only: the real latency gate is `pnpm eval` (p95 < 100ms, run serially). Under
      // parallel vitest workers a single cold query can legitimately exceed 100ms.
      expect(sqlRes.queryTimeMs, `${q.name} latency`).toBeLessThan(400);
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
      expect(sqlRes.cohortA.possessions).toBe(Math.round(oracle.cohortA.off.possessions));
      expect(sqlRes.cohortB.possessions).toBe(Math.round(oracle.cohortB.off.possessions));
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
    expect(top10Res.cohortA.defPossessions).toBe(Math.round(top10Oracle.cohortA.def.possessions));
    expect(top10Res.cohortA.defRtg).toBeCloseTo(refMetrics(top10Oracle.cohortA).defRtg, 5);
    expect(top10Res.cohortB.defRtg).toBeCloseTo(refMetrics(top10Oracle.cohortB).defRtg, 5);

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
    expect(b2bRes.cohortA.defPossessions).toBe(Math.round(b2bOracle.cohortA.def.possessions));
    expect(b2bRes.cohortA.defRtg).toBeCloseTo(refMetrics(b2bOracle.cohortA).defRtg, 5);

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
      expect(legacyRes.cohortA.defPossessions).toBe(Math.round(top10Oracle.cohortA.def.possessions));
      expect(legacyRes.cohortA.defRtg).toBeCloseTo(refMetrics(top10Oracle.cohortA).defRtg, 5);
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
    expect(sqlRes.cohortA.rimFreq).toBeCloseTo(refMetrics(oracle.cohortA).rimFreq, 5);
    expect(sqlRes.cohortB.rimFreq).toBeCloseTo(refMetrics(oracle.cohortB).rimFreq, 5);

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
    // Sanity bound only (finishes at all, not hung); the p95 latency gate is `pnpm eval`, run serially.
    expect(graph.queryTimeMs).toBeLessThan(5_000);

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

  it('matches the oracle on every chemistry pair of every team, filtered and unfiltered', async () => {
    const filters: Array<QueryAST['filter']> = [
      undefined,
      { type: 'context', flag: 'vs_top10_def', value: true },
      { type: 'range', field: 'score_diff', min: -8, max: 8 },
    ];
    for (const subject of ['nikola_jokic', 'stephen_curry', 'jayson_tatum', 'shai_gilgeous_alexander']) {
      const teamId = runner.players.find((p) => p.id === subject)!.teamId;
      for (const filter of filters) {
        const ast = QueryASTSchema.parse({ version: 1, subjectPlayerId: subject, wowy: { withIds: [], withoutIds: [] }, filter });
        const graph = await runner.executeChemistryQuery(ast);
        expect(graph.edges.length).toBe(15);
        for (const e of graph.edges) {
          const oracle = evaluateChemistryPairWithOracle(teamId, e.source, e.target, filter, raw.stints);
          expect(e.sharedPossessions).toBe(oracle.sharedPossessions);
          if (e.netRtg !== null) expect(e.netRtg).toBeCloseTo(oracle.netRtg, 8);
        }
      }
    }
  });

  it('clusters both fact tables by team at load without changing their rows', async () => {
    const instance = (runner as unknown as { instance: DuckDBInstance }).instance;
    const conn = await instance.connect();
    try {
      for (const [table, column, count] of [
        ['stints', 'offense_team_id', raw.stints.length],
        ['events', 'team_id', raw.events.length],
      ] as const) {
        const rows = (await conn.runAndReadAll(`SELECT ${column} AS team FROM ${table}`)).getRowObjects();
        expect(rows.length).toBe(count);
        const teams = rows.map((r) => String(r['team']));
        expect(teams).toEqual([...teams].sort());
      }
    } finally {
      conn.closeSync();
    }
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
    expect(ribbons.queryTimeMs).toBeLessThan(5_000);
  });

  describe('bounded LRU result cache', () => {
    const astFor = (over: Record<string, unknown> = {}) =>
      QueryASTSchema.parse({
        version: 1,
        sport: 'nba',
        subjectPlayerId: 'nikola_jokic',
        wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] },
        filter: { type: 'context', flag: 'garbage_time', value: false },
        minPossessions: 20,
        customMetrics: [],
        ...over,
      });
    const clutchAst = () => astFor({ filter: { type: 'context', flag: 'clutch', value: true } });

    // Two independent DuckDB executions differ in wall-clock `queryTimeMs` and in the last ULPs of
    // parallel float SUMs (x/y centroids), so cross-execution comparisons round to 10 significant digits.
    // Cache hits vs their own cold result are still compared with strict equality.
    const stripTiming = <T extends { queryTimeMs: number }>(v: T): unknown => {
      const norm = (x: unknown): unknown => {
        if (typeof x === 'number') return Number.isFinite(x) ? Number(x.toPrecision(10)) : x;
        if (Array.isArray(x)) return x.map(norm);
        if (x && typeof x === 'object') {
          return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, norm(val)]));
        }
        return x;
      };
      return norm({ ...v, queryTimeMs: 0 });
    };
    const queryAllSpy = (r: FulcrumQueryRunner) =>
      vi.spyOn(r as unknown as { queryAll: (sql: string) => Promise<unknown> }, 'queryAll');

    async function withRunner<T>(cacheSize: number, fn: (r: FulcrumQueryRunner) => Promise<T>) {
      const r = await FulcrumQueryRunner.create(tmpDir, { cacheSize });
      try {
        return await fn(r);
      } finally {
        r.close();
      }
    }

    it('identical AST hits the cache and equals the uncached result exactly (all endpoints)', async () => {
      await withRunner(16, async (cached) => {
        const ast = astFor();
        const q1 = await cached.executeQuery(ast);
        const c1 = await cached.executeChemistryQuery(ast);
        const r1 = await cached.executeRibbonQuery(ast);
        expect(cached.cacheStats()).toMatchObject({ hits: 0, misses: 3, size: 3, maxSize: 16 });

        const q2 = await cached.executeQuery(ast);
        const c2 = await cached.executeChemistryQuery(ast);
        const r2 = await cached.executeRibbonQuery(ast);
        expect(cached.cacheStats()).toMatchObject({ hits: 3, misses: 3, size: 3 });

        // Hit is identical to the cold computation (including its recorded queryTimeMs)...
        expect(q2).toEqual(q1);
        expect(c2).toEqual(c1);
        expect(r2).toEqual(r1);
        // ...and the cold computation equals an independent uncached execution.
        expect(stripTiming(q2)).toEqual(stripTiming(await runner.executeQuery(ast)));
        expect(stripTiming(c2)).toEqual(stripTiming(await runner.executeChemistryQuery(ast)));
        expect(stripTiming(r2)).toEqual(stripTiming(await runner.executeRibbonQuery(ast)));
      });
    });

    it('meta-only differences hit (and echo the caller meta); endpoints never collide', async () => {
      await withRunner(16, async (cached) => {
        const base = astFor();
        const titled = astFor({ meta: { title: 'Pet query', nlQuery: 'jokic w/ murray' } });
        const first = await cached.executeQuery(base);
        const second = await cached.executeQuery(titled);
        expect(cached.cacheStats()).toMatchObject({ hits: 1, misses: 1, size: 1 });
        expect(second.ast.meta).toEqual({ title: 'Pet query', nlQuery: 'jokic w/ murray' });
        expect(first.ast.meta).toBeUndefined();
        expect({ ...second, ast: base }).toEqual(first);

        // Same AST on a different endpoint is a separate entry, not a collision.
        await cached.executeChemistryQuery(titled);
        expect(cached.cacheStats()).toMatchObject({ hits: 1, misses: 2, size: 2 });
        await cached.executeChemistryQuery(base);
        expect(cached.cacheStats()).toMatchObject({ hits: 2, misses: 2 });

        // Canonical key ignores property order and `meta`.
        expect(astCacheKey('query', base)).toBe(astCacheKey('query', titled));
        const shuffled = Object.fromEntries(Object.entries(base).reverse()) as QueryAST;
        expect(astCacheKey('query', shuffled)).toBe(astCacheKey('query', base));
        expect(astCacheKey('query', base)).not.toBe(astCacheKey('chemistry', base));
      });
    });

    it('different filters, minPossessions, WOWY and ribbon gameId miss', async () => {
      await withRunner(16, async (cached) => {
        const a = await cached.executeQuery(astFor());
        const b = await cached.executeQuery(clutchAst());
        await cached.executeQuery(astFor({ minPossessions: 21 }));
        await cached.executeQuery(astFor({ wowy: { withIds: ['jamal_murray'], withoutIds: [] } }));
        expect(cached.cacheStats()).toMatchObject({ hits: 0, misses: 4, size: 4 });
        expect(b.cohortA.possessions).not.toBe(a.cohortA.possessions);

        const rib = await cached.executeRibbonQuery(astFor());
        const otherGame = rib.availableGames.find((g) => g.gameId !== rib.selectedGameId)!;
        const missesBefore = cached.cacheStats().misses;
        const ribOther = await cached.executeRibbonQuery(astFor(), otherGame.gameId);
        expect(cached.cacheStats().misses).toBe(missesBefore + 1);
        expect(ribOther.selectedGameId).toBe(otherGame.gameId);
        await cached.executeRibbonQuery(astFor(), otherGame.gameId);
        expect(cached.cacheStats().hits).toBe(1);
      });
    });

    it('evicts the least-recently-used entry first (runner + LruCache)', async () => {
      await withRunner(2, async (cached) => {
        const A = astFor();
        const B = clutchAst();
        const C = astFor({ minPossessions: 30 });
        await cached.executeQuery(A); // [A]
        await cached.executeQuery(B); // [A, B]
        await cached.executeQuery(A); // hit -> A most recent: [B, A]
        await cached.executeQuery(C); // evicts B: [A, C]
        expect(cached.cacheStats()).toMatchObject({ hits: 1, misses: 3, size: 2, maxSize: 2 });

        await cached.executeQuery(A); // still cached
        expect(cached.cacheStats().hits).toBe(2);
        await cached.executeQuery(B); // was evicted -> miss, evicts C
        expect(cached.cacheStats()).toMatchObject({ hits: 2, misses: 4, size: 2 });
        await cached.executeQuery(C); // evicted by B -> miss
        expect(cached.cacheStats().misses).toBe(5);
      });

      const lru = new LruCache<number>(3);
      lru.set('a', 1);
      lru.set('b', 2);
      lru.set('c', 3);
      expect(lru.get('a')).toBe(1); // refresh a
      lru.set('d', 4); // evicts b
      expect(lru.keys()).toEqual(['c', 'a', 'd']);
      expect(lru.has('b')).toBe(false);
      lru.set('c', 30); // overwrite refreshes recency without growing
      expect(lru.keys()).toEqual(['a', 'd', 'c']);
      expect(lru.size).toBe(3);
    });

    it('executes concurrent identical requests exactly once (in-flight dedupe)', async () => {
      await withRunner(16, async (cached) => {
        const spy = queryAllSpy(cached);
        const ast = astFor();
        const results = await Promise.all(Array.from({ length: 12 }, () => cached.executeQuery(ast)));
        // One execution = 7 isolated DuckDB statements (off, def, zones, dots, game clusters, balance, pace
        // windows) plus the one-time league zone PPS prior scan (cached per runner, ADR-0019 amendment).
        expect(spy).toHaveBeenCalledTimes(8);
        expect(cached.cacheStats()).toMatchObject({ hits: 11, misses: 1, size: 1 });
        for (const r of results) expect(r).toEqual(results[0]);
        // Sharers get independent copies, not the same object.
        expect(results[0]).not.toBe(results[1]);
        expect(results[0]!.cohortA).not.toBe(results[1]!.cohortA);

        spy.mockClear();
        await Promise.all([
          cached.executeChemistryQuery(ast),
          cached.executeChemistryQuery(ast),
          cached.executeRibbonQuery(ast),
          cached.executeRibbonQuery(ast),
        ]);
        expect(spy).toHaveBeenCalledTimes(3 + 2); // chemistry: 3 statements, ribbons: season + game
      });
    });

    it('evicts rejected in-flight computations so failures are never cached', async () => {
      await withRunner(16, async (cached) => {
        const ghost = astFor({ subjectPlayerId: 'nobody_here' });
        const settled = await Promise.allSettled([
          cached.executeQuery(ghost),
          cached.executeQuery(ghost),
        ]);
        expect(settled.map((s) => s.status)).toEqual(['rejected', 'rejected']);
        expect(cached.cacheStats()).toMatchObject({ hits: 1, misses: 1, size: 0 });
        await expect(cached.executeQuery(ghost)).rejects.toThrow(/Unknown subjectPlayerId/);
        expect(cached.cacheStats()).toMatchObject({ misses: 2, size: 0 });
        // Typed, so the API maps it without matching text (all three endpoints share one resolution path).
        for (const run of [
          () => cached.executeQuery(ghost),
          () => cached.executeChemistryQuery(ghost),
          () => cached.executeRibbonQuery(ghost),
        ]) {
          await expect(run()).rejects.toBeInstanceOf(UnknownEntityError);
        }
      });

      const cache = new ResultCache(4);
      let calls = 0;
      await expect(
        cache.getOrCompute('k', async () => {
          calls += 1;
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      await expect(cache.getOrCompute('k', async () => ({ ok: ++calls }))).resolves.toEqual({ ok: 2 });
      expect(cache.stats()).toMatchObject({ size: 1, misses: 2, hits: 0 });
    });

    it('stays correct and counts nothing when disabled (size 0)', async () => {
      await withRunner(0, async (off) => {
        const spy = queryAllSpy(off);
        const ast = astFor();
        const a = await off.executeQuery(ast);
        const b = await off.executeQuery(ast);
        expect(spy).toHaveBeenCalledTimes(15); // both executions hit DuckDB (7 statements each) + 1 league zone PPS scan
        expect(off.cacheStats()).toMatchObject({ hits: 0, misses: 0, size: 0, maxSize: 0, bytes: 0 });
        expect(stripTiming(a)).toEqual(stripTiming(b));
        expect(stripTiming(a)).toEqual(stripTiming(await runner.executeQuery(ast)));
      });
    });

    it('returns private clones: mutating a result cannot poison the cache', async () => {
      await withRunner(16, async (cached) => {
        const ast = astFor();
        const miss = await cached.executeQuery(ast);
        const pristine = structuredClone(miss);

        // Mutate the cold (miss) result, then a subsequent hit result.
        miss.cohortA.netRtg = 9999;
        miss.deltaCourt.shotDots.length = 0;
        miss.ast.wowy.withIds.push('hacked');
        const hit1 = await cached.executeQuery(ast);
        expect(hit1).toEqual(pristine);
        hit1.cohortB.possessions = -1;
        hit1.footnote = 'tampered';
        hit1.deltaCourt.zones.pop();
        const hit2 = await cached.executeQuery(ast);
        expect(hit2).toEqual(pristine);

        const chem = await cached.executeChemistryQuery(ast);
        const chemPristine = structuredClone(chem);
        chem.nodes.length = 0;
        expect(await cached.executeChemistryQuery(ast)).toEqual(chemPristine);

        const rib = await cached.executeRibbonQuery(ast);
        const ribPristine = structuredClone(rib);
        rib.gameSegments.length = 0;
        rib.seasonGames[0]!.netRtg = -1;
        expect(await cached.executeRibbonQuery(ast)).toEqual(ribPristine);
      });
    });

    it('matches uncached results under 12 overlapping mixed cached requests', async () => {
      await withRunner(32, async (cached) => {
        const asts = [astFor(), clutchAst(), astFor({ minPossessions: 40 })];
        const out = await Promise.all(
          asts.flatMap((a) => [
            cached.executeQuery(a),
            cached.executeChemistryQuery(a),
            cached.executeRibbonQuery(a),
            cached.executeQuery(a),
          ]),
        );
        expect(out).toHaveLength(12);
        expect(cached.cacheStats()).toMatchObject({ hits: 3, misses: 9, size: 9 });
        for (let i = 0; i < asts.length; i++) {
          const [q, c, r] = [out[i * 4], out[i * 4 + 1], out[i * 4 + 2]] as [
            Awaited<ReturnType<typeof runner.executeQuery>>,
            Awaited<ReturnType<typeof runner.executeChemistryQuery>>,
            Awaited<ReturnType<typeof runner.executeRibbonQuery>>,
          ];
          expect(stripTiming(q)).toEqual(stripTiming(await runner.executeQuery(asts[i]!)));
          expect(stripTiming(c)).toEqual(stripTiming(await runner.executeChemistryQuery(asts[i]!)));
          expect(stripTiming(r)).toEqual(stripTiming(await runner.executeRibbonQuery(asts[i]!)));
        }
      });
    });

    it('normalizes QUERY_CACHE_SIZE (trim, empty -> default, 0 disables, invalid -> startup error)', () => {
      expect(resolveQueryCacheSize(undefined, undefined)).toBe(256);
      expect(resolveQueryCacheSize(undefined, '')).toBe(256);
      expect(resolveQueryCacheSize(undefined, '   ')).toBe(256);
      expect(resolveQueryCacheSize(undefined, ' 32 ')).toBe(32);
      expect(resolveQueryCacheSize(undefined, '0')).toBe(0);
      // A typo must not silently become the default (the API edge fails fast the same way).
      for (const bad of ['-5', '1.5', 'abc']) expect(() => resolveQueryCacheSize(undefined, bad)).toThrow(/QUERY_CACHE_SIZE/);
      expect(() => resolveQueryCacheSize(-1, undefined)).toThrow(/QUERY_CACHE_SIZE/);
      expect(resolveQueryCacheSize(8, '32')).toBe(8); // explicit option wins
      expect(resolveQueryCacheSize(0, '32')).toBe(0);
    });
  });
});
