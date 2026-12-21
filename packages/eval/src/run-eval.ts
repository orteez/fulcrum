import fs from 'node:fs';
import path from 'node:path';
import {
  compileNaturalLanguageToAst,
  decodeAstFromUrlParam,
  encodeAstToUrlParam,
  GOLDEN_NL_CASES,
  NL_AMBIGUITY_FIXTURE_PLAYERS,
  NL_TRANSPARENCY_CASES,
  NBAPlugin,
  QueryASTSchema,
  type QueryAST,
} from '@fulcrum/core';
import {
  evaluateChemistryPairWithOracle,
  evaluateQueryWithOracle,
  FulcrumQueryRunner,
  generateNbaDataset,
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
        actual.cohortA.possessions === expected.cohortA.possessions &&
        actual.cohortB.possessions === expected.cohortB.possessions &&
        approxEq(actual.cohortA.offRtg, expected.cohortA.offRtg) &&
        approxEq(actual.cohortA.defRtg, expected.cohortA.defRtg) &&
        approxEq(actual.cohortB.offRtg, expected.cohortB.offRtg) &&
        approxEq(actual.cohortB.defRtg, expected.cohortB.defRtg) &&
        approxEq(actual.cohortA.xOffRtg, expected.cohortA.xOffRtg) &&
        approxEq(actual.cohortA.tsPct, expected.cohortA.tsPct) &&
        approxEq(actual.cohortA.rimFreq, expected.cohortA.rimFreq) &&
        approxEq(actual.cohortB.rimFreq, expected.cohortB.rimFreq);
      if (ok) oracleMatches++;
      else oracleMismatches.push(c.id);
    }

    const oraclePct = (oracleMatches / oracleCases.length) * 100;
    gates.push({
      name: 'Oracle Accuracy Audit',
      passed: oracleMatches === oracleCases.length,
      metric: `${oracleMatches}/${oracleCases.length} (${oraclePct.toFixed(1)}%) exact parity`,
      threshold: '100% match (tol 1e-4)',
      details: { total: oracleCases.length, matched: oracleMatches, mismatches: oracleMismatches },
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
      if (!compiled.ast || compiled.state !== 'clear') {
        nlFailures.push(`${tc.id} (state=${compiled.state})`);
        continue;
      }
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

    // Transparency contract: never default a subject, report unrecognized words, ask on ambiguity.
    let transparencyOk = 0;
    const transparencyFailures: string[] = [];
    for (const tc of NL_TRANSPARENCY_CASES) {
      const roster = tc.withAmbiguityFixture
        ? [...runner.players, ...NL_AMBIGUITY_FIXTURE_PLAYERS]
        : runner.players;
      const res = compileNaturalLanguageToAst(tc.query, roster, NBAPlugin);
      const e = tc.expected;
      const suggestionOk =
        !e.suggestion ||
        res.suggestions.some(
          (s) =>
            s.kind === e.suggestion?.kind &&
            s.text === e.suggestion?.text &&
            JSON.stringify(s.candidates.map((c) => c.playerId).sort()) ===
              JSON.stringify([...e.suggestion.candidateIds].sort()),
        );
      const ok =
        res.state === e.state &&
        (res.ast !== null) === e.hasAst &&
        (!e.needs || res.needs === e.needs) &&
        (!e.unmatched || JSON.stringify(res.unmatched) === JSON.stringify(e.unmatched)) &&
        (!e.warningIncludes || res.warnings.some((w) => w.includes(e.warningIncludes as string))) &&
        (!e.withIds || JSON.stringify(res.ast?.wowy.withIds) === JSON.stringify(e.withIds)) &&
        (!e.withoutIds || JSON.stringify(res.ast?.wowy.withoutIds) === JSON.stringify(e.withoutIds)) &&
        (!e.defaultsUsed || JSON.stringify(res.defaultsUsed) === JSON.stringify(e.defaultsUsed)) &&
        suggestionOk;
      if (ok) transparencyOk++;
      else transparencyFailures.push(tc.id);
    }

    const nlAccuracy = (nlExact / GOLDEN_NL_CASES.length) * 100;
    gates.push({
      name: 'NL → AST Compiler & Codec',
      passed:
        nlAccuracy >= 95 &&
        schemaValid === GOLDEN_NL_CASES.length &&
        urlRoundTrip === GOLDEN_NL_CASES.length &&
        transparencyOk === NL_TRANSPARENCY_CASES.length,
      metric: `${nlExact}/${GOLDEN_NL_CASES.length} (${nlAccuracy.toFixed(1)}%) exact, ${urlRoundTrip}/${GOLDEN_NL_CASES.length} codec, ${transparencyOk}/${NL_TRANSPARENCY_CASES.length} transparency`,
      threshold: '>= 95% exact, 100% valid/codec/transparency',
      details: {
        total: GOLDEN_NL_CASES.length,
        nlExact,
        schemaValid,
        urlRoundTrip,
        failures: nlFailures,
        transparencyFailures,
      },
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
