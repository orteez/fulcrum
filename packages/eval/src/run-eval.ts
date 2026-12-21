import fs from 'node:fs';
import path from 'node:path';
import {
  compileNaturalLanguageToAst,
  decodeAstFromUrlParam,
  encodeAstToUrlParam,
  GOLDEN_NL_CASES,
  NBAPlugin,
  QueryASTSchema,
  simulateClusterCoverage,
  simulateDeltaCourtNull,
  simulateDeltaCourtPower,
  simulateGlobalNullInference,
  simulateTsCoverage,
  simulateWilsonCoverage,
  type QueryAST,
  type QueryResult,
} from '@fulcrum/core';
import {
  evaluateChemistryPairWithOracle,
  evaluateQueryWithOracle,
  FulcrumQueryRunner,
  generateNbaDataset,
  generateRandomAsts,
  writeDatasetToParquet,
} from '@fulcrum/engine';
import { createServer, NBA_PRESET_QUERIES } from '@fulcrum/api';
import { validateAdrs } from './adr-validator.js';

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

function approxEq(a: number, b: number, tol = 1e-4): boolean {
  return Math.abs(a - b) <= tol;
}

const RAW_FIELDS = ['possessions', 'durationSec', 'points', 'expectedPoints', 'fga', 'fgm', 'fg3a', 'fg3m', 'fta', 'ftm', 'tov', 'oreb'] as const;

/** SQL raw cohort totals vs oracle raw totals, BEFORE any shared metric layer (ADR-0019). */
function rawTotalsMatch(sql: QueryResult['rawTotals'], oracle: ReturnType<typeof evaluateQueryWithOracle>): boolean {
  for (const cohort of ['cohortA', 'cohortB'] as const) {
    for (const side of ['off', 'def'] as const) {
      for (const f of RAW_FIELDS) {
        if (!approxEq(sql[cohort][side][f], oracle[cohort][side][f], 1e-6)) return false;
      }
    }
  }
  return true;
}

interface GateResult {
  name: string;
  passed: boolean;
  metric: string;
  threshold: string;
  details?: Record<string, unknown>;
}

async function runEval() {
  const repoRoot = path.resolve(process.cwd(), '../..');
  const dataDir = process.env['DATA_DIR']
    ? path.resolve(process.env['DATA_DIR'])
    : path.join(repoRoot, 'data');

  if (!fs.existsSync(path.join(dataDir, 'stints.parquet'))) {
    console.info(`Generating Parquet dataset in ${dataDir}...`);
    await writeDatasetToParquet(dataDir);
  }

  const gates: GateResult[] = [];
  // Cache disabled on the audited runner so latency / oracle gates always measure real DuckDB work;
  // the dedicated cache gate below uses its own cached runner.
  const runner = await FulcrumQueryRunner.create(dataDir, { cacheSize: 0 });
  const cachedRunner = await FulcrumQueryRunner.create(dataDir, { cacheSize: 256 });

  try {
    /* ---------------------------------------------------------------------- */
    /* Gate 1: OLAP Latency Benchmark (50 diverse WOWY + context queries)     */
    /* ---------------------------------------------------------------------- */
    const benchmarkAsts: QueryAST[] = [];
    const basePairs: Array<[string, string[], string[]]> = [
      ['nikola_jokic', ['jamal_murray'], ['aaron_gordon']],
      ['nikola_jokic', ['jamal_murray'], []],
      ['nikola_jokic', [], ['jamal_murray']],
      ['nikola_jokic', [], []],
      ['stephen_curry', ['draymond_green'], []],
      ['stephen_curry', [], ['draymond_green']],
      ['jayson_tatum', ['derrick_white', 'jrue_holiday'], []],
      ['jayson_tatum', [], ['jaylen_brown']],
      ['shai_gilgeous_alexander', ['chet_holmgren'], []],
      ['shai_gilgeous_alexander', ['jalen_williams'], ['luguentz_dort']],
    ];
    const filterVariants: Array<QueryAST['filter']> = [
      undefined,
      { type: 'context', flag: 'garbage_time', value: false },
      { type: 'context', flag: 'clutch', value: true },
      { type: 'context', flag: 'playoffs', value: true },
      {
        type: 'group',
        op: 'AND',
        children: [
          { type: 'context', flag: 'garbage_time', value: false },
          { type: 'range', field: 'score_diff', min: -8, max: 8 },
        ],
      },
    ];

    for (const [subj, withIds, withoutIds] of basePairs) {
      for (const filter of filterVariants) {
        benchmarkAsts.push(
          QueryASTSchema.parse({
            version: 1,
            sport: 'nba',
            subjectPlayerId: subj,
            wowy: { withIds, withoutIds },
            filter,
            minPossessions: 100,
            customMetrics: [],
          }),
        );
      }
    }

    // Warmup 1 query so DuckDB planner caches are warm
    await runner.executeQuery(benchmarkAsts[0]!);

    const latencies: number[] = [];
    for (const ast of benchmarkAsts) {
      const res = await runner.executeQuery(ast);
      latencies.push(res.queryTimeMs);
    }
    latencies.sort((a, b) => a - b);
    const minMs = latencies[0] ?? 0;
    const p50Ms = percentile(latencies, 50);
    const p95Ms = percentile(latencies, 95);
    const p99Ms = percentile(latencies, 99);
    const maxMs = latencies[latencies.length - 1] ?? 0;

    gates.push({
      name: 'OLAP Latency (50 WOWY queries)',
      passed: p95Ms < 100,
      metric: `p95=${p95Ms.toFixed(2)}ms (p50=${p50Ms.toFixed(2)}ms, max=${maxMs.toFixed(2)}ms)`,
      threshold: 'p95 < 100ms',
      details: { queries: benchmarkAsts.length, minMs, p50Ms, p95Ms, p99Ms, maxMs },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 1b: Query Result Cache (cold vs warm wall-clock, exact hit parity) */
    /* ---------------------------------------------------------------------- */
    const timeOne = async (ast: QueryAST) => {
      const t0 = performance.now();
      const res = await cachedRunner.executeQuery(ast);
      return { ms: performance.now() - t0, res };
    };
    const coldRuns: Array<{ ms: number; res: Awaited<ReturnType<typeof timeOne>>['res'] }> = [];
    for (const ast of benchmarkAsts) coldRuns.push(await timeOne(ast));
    const statsAfterCold = cachedRunner.cacheStats();
    const warmRuns: typeof coldRuns = [];
    for (const ast of benchmarkAsts) warmRuns.push(await timeOne(ast));
    const statsAfterWarm = cachedRunner.cacheStats();

    const coldMs = coldRuns.map((r) => r.ms).sort((a, b) => a - b);
    const warmMs = warmRuns.map((r) => r.ms).sort((a, b) => a - b);
    const coldP50 = percentile(coldMs, 50);
    const coldP95 = percentile(coldMs, 95);
    const warmP50 = percentile(warmMs, 50);
    const warmP95 = percentile(warmMs, 95);
    const exactHits = warmRuns.every(
      (w, i) => JSON.stringify(w.res) === JSON.stringify(coldRuns[i]!.res),
    );
    const warmHits = statsAfterWarm.hits - statsAfterCold.hits;
    const warmMisses = statsAfterWarm.misses - statsAfterCold.misses;

    gates.push({
      name: 'Query Result Cache (warm vs cold)',
      passed:
        exactHits &&
        warmHits === benchmarkAsts.length &&
        warmMisses === 0 &&
        statsAfterWarm.size <= statsAfterWarm.maxSize &&
        warmP95 < 10 &&
        warmP95 * 5 < coldP50,
      metric: `warm p95=${warmP95.toFixed(2)}ms vs cold p50=${coldP50.toFixed(2)}ms (cold p95=${coldP95.toFixed(2)}ms), hits=${warmHits}/${benchmarkAsts.length}`,
      threshold: 'warm p95 < 10ms & < cold p50 / 5; 100% exact hits',
      details: { coldP50, coldP95, warmP50, warmP95, exactHits, warmHits, warmMisses, statsAfterWarm },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 2: SQL vs Brute-Force Reference Oracle Accuracy (12 queries)      */
    /* ---------------------------------------------------------------------- */
    const oracleData = generateNbaDataset({ games: 168, seed: 20260421 });
    const oracleCases: Array<{ id: string; teamId: string; ast: QueryAST }> = [
      ...benchmarkAsts.slice(0, 8).map((ast, i) => ({
        id: `oracle_${i + 1}`,
        teamId: runner.players.find((p) => p.id === ast.subjectPlayerId)?.teamId ?? 'den',
        ast,
      })),
      {
        id: 'oracle_or_group',
        teamId: 'den',
        ast: QueryASTSchema.parse({
          version: 1,
          sport: 'nba',
          subjectPlayerId: 'nikola_jokic',
          wowy: { withIds: ['jamal_murray'], withoutIds: [] },
          filter: {
            type: 'group',
            op: 'OR',
            children: [
              { type: 'context', flag: 'clutch', value: true },
              { type: 'context', flag: 'b2b', value: true },
            ],
          },
          minPossessions: 50,
          customMetrics: [],
        }),
      },
      {
        id: 'oracle_not_playoffs',
        teamId: 'bos',
        ast: QueryASTSchema.parse({
          version: 1,
          sport: 'nba',
          subjectPlayerId: 'jayson_tatum',
          wowy: { withIds: ['derrick_white'], withoutIds: ['al_horford'] },
          filter: { type: 'not', child: { type: 'context', flag: 'playoffs', value: true } },
          minPossessions: 50,
          customMetrics: [],
        }),
      },
      {
        id: 'oracle_date_range',
        teamId: 'gsw',
        ast: QueryASTSchema.parse({
          version: 1,
          sport: 'nba',
          subjectPlayerId: 'stephen_curry',
          wowy: { withIds: [], withoutIds: ['draymond_green'] },
          filter: { type: 'date_range', start: '2026-01-01', end: '2026-04-01' },
          minPossessions: 50,
          customMetrics: [],
        }),
      },
      {
        id: 'oracle_opp_lineup',
        teamId: 'okc',
        ast: QueryASTSchema.parse({
          version: 1,
          sport: 'nba',
          subjectPlayerId: 'shai_gilgeous_alexander',
          wowy: { withIds: ['chet_holmgren'], withoutIds: [] },
          filter: { type: 'lineup', side: 'opponent', op: 'has_any', playerIds: ['nikola_jokic'] },
          minPossessions: 10,
          customMetrics: [],
        }),
      },
      {
        id: 'oracle_def_vs_top10',
        teamId: 'den',
        ast: QueryASTSchema.parse({
          version: 1,
          sport: 'nba',
          subjectPlayerId: 'nikola_jokic',
          wowy: { withIds: [], withoutIds: [] },
          filter: { type: 'context', flag: 'vs_top10_def', value: true },
          minPossessions: 10,
          customMetrics: [],
        }),
      },
      {
        id: 'oracle_duration_range',
        teamId: 'den',
        ast: QueryASTSchema.parse({
          version: 1,
          sport: 'nba',
          subjectPlayerId: 'nikola_jokic',
          wowy: { withIds: ['jamal_murray'], withoutIds: [] },
          filter: { type: 'range', field: 'duration_sec', min: 80 },
          minPossessions: 10,
          customMetrics: [],
        }),
      },
    ];

    let oracleMatches = 0;
    const oracleMismatches: string[] = [];
    for (const c of oracleCases) {
      const actual = await runner.executeQuery(c.ast);
      const expected = evaluateQueryWithOracle(c.ast, c.teamId, oracleData.stints, oracleData.events);
      const ok =
        rawTotalsMatch(actual.rawTotals, expected) &&
        actual.deltaCourt.totalWithShots === expected.cohortA.shotAttempts &&
        actual.deltaCourt.totalWithoutShots === expected.cohortB.shotAttempts &&
        actual.cohortA.possessions === Math.round(expected.cohortA.off.possessions) &&
        actual.cohortB.possessions === Math.round(expected.cohortB.off.possessions) &&
        approxEq(
          actual.cohortA.rimFreq,
          expected.cohortA.shotAttempts > 0 ? expected.cohortA.rimAttempts / expected.cohortA.shotAttempts : 0,
        ) &&
        approxEq(
          actual.cohortB.rimFreq,
          expected.cohortB.shotAttempts > 0 ? expected.cohortB.rimAttempts / expected.cohortB.shotAttempts : 0,
        );
      if (ok) oracleMatches++;
      else oracleMismatches.push(c.id);
    }

    const oraclePct = (oracleMatches / oracleCases.length) * 100;
    gates.push({
      name: 'Oracle Accuracy Audit',
      passed: oracleMatches === oracleCases.length,
      metric: `${oracleMatches}/${oracleCases.length} (${oraclePct.toFixed(1)}%) exact parity`,
      threshold: '100% raw-total match (12 fields x A/B x off/def, tol 1e-6)',
      details: { total: oracleCases.length, matched: oracleMatches, mismatches: oracleMismatches },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 2b: Seeded random-AST property test (SQL vs oracle raw totals)    */
    /* ---------------------------------------------------------------------- */
    const randomAsts = generateRandomAsts(20260421, 100, runner.players);
    let randomMatches = 0;
    const randomMismatches: number[] = [];
    for (const [i, ast] of randomAsts.entries()) {
      const teamId = runner.players.find((p) => p.id === ast.subjectPlayerId)?.teamId ?? 'den';
      const actual = await runner.executeQuery(ast);
      const expected = evaluateQueryWithOracle(ast, teamId, oracleData.stints, oracleData.events);
      if (
        rawTotalsMatch(actual.rawTotals, expected) &&
        actual.deltaCourt.totalWithShots === expected.cohortA.shotAttempts &&
        actual.deltaCourt.totalWithoutShots === expected.cohortB.shotAttempts
      ) {
        randomMatches++;
      } else randomMismatches.push(i);
    }
    gates.push({
      name: 'Oracle Raw-Total Property Test',
      passed: randomMatches === randomAsts.length,
      metric: `${randomMatches}/${randomAsts.length} random ASTs exact raw-total parity`,
      threshold: '100% (seeded, ~100 random valid ASTs)',
      details: { total: randomAsts.length, matched: randomMatches, mismatches: randomMismatches },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 2c: Statistical self-checks (null simulation + interval coverage) */
    /* ---------------------------------------------------------------------- */
    const courtNull = simulateDeltaCourtNull({ trials: 800, seed: 424242 });
    const courtPower = simulateDeltaCourtPower({ trials: 150, seed: 99 });
    const bhNull = simulateGlobalNullInference({ trials: 250, seed: 1234 });
    const tsCov = simulateTsCoverage({ trials: 1500, seed: 2718 });
    const wilsonCov = simulateWilsonCoverage({ trials: 2000, seed: 31337 });
    const clusterCov = simulateClusterCoverage({ trials: 600, seed: 8080 });
    gates.push({
      name: 'Null Simulation & Coverage',
      passed:
        courtNull.gatedRate <= 0.1 &&
        courtPower.powerRate >= 0.85 &&
        bhNull.anyFlagRate <= 0.09 &&
        bhNull.worstUnadjustedMissRate <= 0.095 &&
        tsCov.coverageNew >= 0.93 &&
        tsCov.inBounds &&
        wilsonCov.worstCoverage >= 0.93 &&
        clusterCov.clusterCoverage >= 0.92,
      metric: `court null vectors ${(courtNull.gatedRate * 100).toFixed(1)}% (legacy ${(courtNull.legacyRate * 100).toFixed(0)}%), power ${(courtPower.powerRate * 100).toFixed(0)}%, BH any-flag ${(bhNull.anyFlagRate * 100).toFixed(1)}%, TS% cover ${(tsCov.coverageNew * 100).toFixed(1)}% (legacy ${(tsCov.coverageLegacy * 100).toFixed(1)}%), cluster cover ${(clusterCov.clusterCoverage * 100).toFixed(1)}% (const ${(clusterCov.constantCoverage * 100).toFixed(1)}%)`,
      threshold: 'null vectors <= 10%, power >= 85%, BH any-flag <= 9%, coverage >= 93%',
      details: { courtNull, courtPower, bhNull, tsCov, wilsonCov, clusterCov },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 2d: Luck calibration (expected points are not tautological/biased) */
    /* ---------------------------------------------------------------------- */
    let calSum = 0;
    let calSsq = 0;
    let calN = 0;
    let calPoss = 0;
    let shotSum = 0;
    let shotSsq = 0;
    let shotN = 0;
    for (const seed of [11, 22, 33, 44, 55]) {
      const d = generateNbaDataset({ games: 168, seed });
      for (const st of d.stints) {
        const r = st.points - st.expected_points;
        calSum += r;
        calSsq += r * r;
        calN++;
        calPoss += st.possessions;
      }
      for (const e of d.events) {
        const r = e.value - e.expected_value;
        shotSum += r;
        shotSsq += r * r;
        shotN++;
      }
    }
    const calMean = calSum / calN;
    const calZ = calMean / Math.sqrt((calSsq / calN - calMean * calMean) / calN);
    const shotMean = shotSum / shotN;
    const shotZ = shotMean / Math.sqrt((shotSsq / shotN - shotMean * shotMean) / shotN);
    const fullX = oracleData.stints.reduce((a, st) => a + st.expected_points, 0);
    const fullShotX = oracleData.events.reduce((a, e) => a + e.expected_value, 0);
    const fullFta = oracleData.stints.reduce((a, st) => a + st.fta, 0);
    const identityGap = Math.abs(fullX - (fullShotX + 0.8 * fullFta));
    gates.push({
      name: 'Luck Calibration',
      passed: Math.abs(calZ) < 2.5 && Math.abs(shotZ) < 2.5 && identityGap < 5,
      metric: `league luck ${((calSum / calPoss) * 100).toFixed(3)} pts/100 (z=${calZ.toFixed(2)}, shot z=${shotZ.toFixed(2)}), xPts identity gap ${identityGap.toFixed(3)}`,
      threshold: '|z| < 2.5 pooled over 5 seeds; stint xPts = shot xPts + 0.8*FTA',
      details: { calZ, shotZ, identityGap, leaguePer100: (calSum / calPoss) * 100 },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 3: NL → AST Compiler & URL Codec Round-Trip (26 golden cases)     */
    /* ---------------------------------------------------------------------- */
    let nlExact = 0;
    let urlRoundTrip = 0;
    let schemaValid = 0;
    const nlFailures: string[] = [];

    for (const tc of GOLDEN_NL_CASES) {
      const compiled = compileNaturalLanguageToAst(tc.query, runner.players, NBAPlugin);
      if (QueryASTSchema.safeParse(compiled.ast).success) schemaValid++;
      const decoded = decodeAstFromUrlParam(encodeAstToUrlParam(compiled.ast));
      if (JSON.stringify(decoded) === JSON.stringify(compiled.ast)) urlRoundTrip++;

      const ok =
        compiled.ast.subjectPlayerId === tc.expected.subjectPlayerId &&
        JSON.stringify(compiled.ast.wowy.withIds) === JSON.stringify(tc.expected.withIds) &&
        JSON.stringify(compiled.ast.wowy.withoutIds) === JSON.stringify(tc.expected.withoutIds) &&
        compiled.ast.minPossessions === tc.expected.minPossessions &&
        JSON.stringify(compiled.ast.filter) === JSON.stringify(tc.expected.filter);
      if (ok) nlExact++;
      else nlFailures.push(tc.id);
    }

    const nlAccuracy = (nlExact / GOLDEN_NL_CASES.length) * 100;
    gates.push({
      name: 'NL → AST Compiler & Codec',
      passed: nlAccuracy >= 95 && schemaValid === GOLDEN_NL_CASES.length && urlRoundTrip === GOLDEN_NL_CASES.length,
      metric: `${nlExact}/${GOLDEN_NL_CASES.length} (${nlAccuracy.toFixed(1)}%) exact, ${urlRoundTrip}/${GOLDEN_NL_CASES.length} codec`,
      threshold: '>= 95% exact, 100% valid/codec',
      details: { total: GOLDEN_NL_CASES.length, nlExact, schemaValid, urlRoundTrip, failures: nlFailures },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 4: API End-to-End Audit (Fastify inject)                          */
    /* ---------------------------------------------------------------------- */
    const { app } = await createServer({ dataDir, autoSeed: false, logLevel: 'silent' });
    try {
      const checks: Array<{ name: string; ok: boolean; latencyMs: number }> = [];

      const timedInject = async (name: string, opts: { method: 'GET' | 'POST'; url: string; payload?: unknown }, assertFn: (status: number, body: unknown) => boolean) => {
        const t0 = performance.now();
        const res = await app.inject({
          method: opts.method,
          url: opts.url,
          payload: opts.payload as Record<string, unknown> | undefined,
        });
        const latencyMs = Number((performance.now() - t0).toFixed(2));
        checks.push({ name, ok: assertFn(res.statusCode, res.json()), latencyMs });
      };

      await timedInject('GET /api/health', { method: 'GET', url: '/api/health' }, (s, b) => s === 200 && (b as { status: string }).status === 'ok');
      await timedInject('GET /api/meta', { method: 'GET', url: '/api/meta' }, (s, b) => s === 200 && (b as { players: unknown[] }).players.length === 24);
      await timedInject(
        'POST /api/nl-to-ast',
        { method: 'POST', url: '/api/nl-to-ast', payload: { query: 'Curry w/o Draymond clutch' } },
        (s, b) => s === 200 && (b as { ast: QueryAST }).ast.subjectPlayerId === 'stephen_curry',
      );
      const preset = NBA_PRESET_QUERIES[0]!;
      await timedInject(
        'POST /api/query',
        { method: 'POST', url: '/api/query', payload: preset.ast },
        (s, b) => s === 200 && (b as { cohortA: { possessions: number } }).cohortA.possessions > 0,
      );
      await timedInject(
        'GET /api/query?ast=',
        { method: 'GET', url: `/api/query?ast=${encodeURIComponent(encodeAstToUrlParam(preset.ast))}` },
        (s, b) => s === 200 && (b as { deltaCourt: { zones: unknown[] } }).deltaCourt.zones.length === 7,
      );

      await timedInject(
        'POST /api/query exposes delta intervals, scopes & warnings (ADR-0019)',
        { method: 'POST', url: '/api/query', payload: preset.ast },
        (s, b) => {
          const r = b as QueryResult;
          return (
            s === 200 &&
            Object.keys(r.deltaHalos).length === 8 &&
            r.inference.looks === 8 &&
            r.inference.method === 'benjamini-hochberg' &&
            Array.isArray(r.warnings) &&
            r.metricScopes.tsPct === 'team' &&
            r.balance.covariates.length === 7 &&
            r.deltaCourt.zones.every((z) => !z.noData || (z.withPps === null || z.withoutPps === null))
          );
        },
      );

      // ADR-0015: client faults stay 4xx (never 5xx) and every response is correlatable.
      await timedInject(
        'POST /api/query unknown subject -> 400',
        { method: 'POST', url: '/api/query', payload: { ...preset.ast, subjectPlayerId: 'nobody_here' } },
        (s) => s === 400,
      );
      const rid = await app.inject({ method: 'GET', url: '/api/health' });
      checks.push({ name: 'x-request-id header present', ok: Boolean(rid.headers['x-request-id']), latencyMs: 0 });

      const apiPassed = checks.filter((c) => c.ok).length;
      const maxApiMs = Math.max(...checks.map((c) => c.latencyMs));
      gates.push({
        name: 'API End-to-End Audit',
        passed: apiPassed === checks.length && maxApiMs < 100,
        metric: `${apiPassed}/${checks.length} passed, max=${maxApiMs.toFixed(2)}ms`,
        threshold: '100% pass & < 100ms',
        details: { checks },
      });

      /* -------------------------------------------------------------------- */
      /* Gate 5: ADR Governance Audit                                         */
      /* -------------------------------------------------------------------- */
      const adrRes = validateAdrs(repoRoot);
      gates.push({
        name: 'ADR Governance Audit',
        passed: adrRes.passed,
        metric: adrRes.passed
          ? `${adrRes.count}/${adrRes.count} valid & indexed`
          : `${adrRes.errors.length} error(s)`,
        threshold: '100% sequential & indexed',
        details: { count: adrRes.count, errors: adrRes.errors },
      });

      /* -------------------------------------------------------------------- */
      /* Gate 6: Chemistry & Ribbons Latency + Pair Oracle Parity             */
      /* -------------------------------------------------------------------- */
      const chemPreset = NBA_PRESET_QUERIES[0]!;
      const encodedChem = encodeURIComponent(encodeAstToUrlParam(chemPreset.ast));
      const tChem = performance.now();
      const chemResp = await app.inject({ method: 'GET', url: `/api/chemistry?ast=${encodedChem}` });
      const chemMs = Number((performance.now() - tChem).toFixed(2));
      const chemBody = chemResp.json() as {
        nodes: unknown[];
        edges: Array<{ source: string; target: string; sharedPossessions: number; netRtg: number }>;
      };

      const tRib = performance.now();
      const ribResp = await app.inject({ method: 'GET', url: `/api/ribbons?ast=${encodedChem}` });
      const ribMs = Number((performance.now() - tRib).toFixed(2));
      const ribBody = ribResp.json() as { gameSegments: unknown[]; continuityBands: unknown[] };

      const pairEdge = chemBody.edges.find(
        (e) =>
          (e.source === 'nikola_jokic' && e.target === 'jamal_murray') ||
          (e.source === 'jamal_murray' && e.target === 'nikola_jokic'),
      );
      const pairOracle = evaluateChemistryPairWithOracle(
        'den',
        'nikola_jokic',
        'jamal_murray',
        chemPreset.ast.filter,
        oracleData.stints,
      );
      const pairMatch =
        pairEdge !== undefined &&
        pairEdge.sharedPossessions === pairOracle.sharedPossessions &&
        approxEq(pairEdge.netRtg, pairOracle.netRtg);

      gates.push({
        name: 'Chemistry & Ribbons Audit',
        passed:
          chemResp.statusCode === 200 &&
          ribResp.statusCode === 200 &&
          chemMs < 100 &&
          ribMs < 100 &&
          pairMatch &&
          ribBody.gameSegments.length > 0 &&
          ribBody.continuityBands.length === 6,
        metric: `chem=${chemMs.toFixed(1)}ms, rib=${ribMs.toFixed(1)}ms, pairOracle=${pairMatch ? '100%' : 'FAIL'}`,
        threshold: '< 100ms & exact pair parity',
        details: { chemMs, ribMs, pairMatch, pairEdge, pairOracle },
      });
    } finally {
      await app.close();
    }

    const report = {
      timestamp: new Date().toISOString(),
      dataset: runner.stats,
      allPassed: gates.every((g) => g.passed),
      gates,
    };

    const reportPath = path.join(repoRoot, 'eval-report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

    console.info('\n=== FULCRUM SELF-EVALUATION SCORECARD ===');
    console.info(`Dataset: ${runner.stats.stints.toLocaleString()} stints | ${runner.stats.events.toLocaleString()} events | ${runner.stats.dateMin}..${runner.stats.dateMax}\n`);
    for (const g of gates) {
      const badge = g.passed ? 'PASS' : 'FAIL';
      console.info(`[${badge}] ${g.name.padEnd(32)} ${g.metric}  (gate: ${g.threshold})`);
    }
    console.info(`\nReport written to ${reportPath}\n`);

    if (!report.allPassed) {
      process.exitCode = 1;
    }
  } finally {
    runner.close();
    cachedRunner.close();
  }
}

runEval().catch((err) => {
  console.error('Eval failed:', err);
  process.exit(1);
});
