import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compileNaturalLanguageToAst,
  decodeAstFromUrlParam,
  encodeAstToUrlParam,
  NBA_GOLDEN_NL_CASES,
  NL_AMBIGUITY_FIXTURE_PLAYERS,
  NL_TRANSPARENCY_CASES,
  NBAPlugin,
  QueryASTSchema,
  simulateClusterCoverage,
  simulateConcentratedNull,
  simulateCorrelatedSidesNull,
  simulateDeltaCoverage,
  simulateDeltaCourtNull,
  simulateDeltaCourtPower,
  simulateGlobalNullInference,
  simulateKnownShiftDetection,
  simulateXRatingSeCalibration,
  simulateSigmaRecovery,
  estimateSigmas,
  regulationDurationSec,
  RATING_SIGMA,
  X_NET_RATING_SIGMA,
  X_RATING_SIGMA,
  PACE_SIGMA_PER_SQRT_POSS,
  simulatePaceSe,
  simulateTsCoverage,
  simulateWilsonCoverage,
  type QueryAST,
  type QueryResult,
} from '@fulcrum/core';
import {
  applyOutOfSampleExpectedValues,
  datasetContentDigest,
  GENERATOR_VERSION,
  GOLDEN_DATASET,
  GOLDEN_DATASET_DIGEST,
  GOLDEN_DATASET_GENERATOR_VERSION,
  readManifest,
  compileFilterNodeToSql,
  acquireSeedLock,
  diagnoseExpectedValues,
  ensureDataset,
  evaluateChemistryPairWithOracle,
  evaluateQueryWithOracle,
  FulcrumQueryRunner,
  generateNbaDataset,
  hasParquetDataset,
  inspectDataset,
  generateRandomAsts,
  QueryAbortedError,
  QueryGovernor,
  QueryOverloadedError,
  writeDatasetToParquet,
} from '@fulcrum/engine';
import { createServer, NBA_PRESET_QUERIES, rateLimitKey, readEdgeEnv, FixedWindowRateLimiter } from '@fulcrum/api';
import { validateAdrs } from './adr-validator.js';
import { measureLatencyP95 } from './latency.js';
import { runIngestGate } from './gates/ingest.js';
import { runApiContractGate } from './gates/api-contract.js';
import { runSecondSportGate } from './gates/second-sport.js';
import { runTradedPlayerGate } from './gates/traded-player.js';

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

/**
 * Golden NL cases that are KNOWN to parse wrongly, by id. Deliberately empty: the NL gate requires EVERY golden
 * case to be an exact parse (`nlExact === total`), so one wrong parse fails `pnpm eval` (a `>= 95%` ratio let a
 * wrong golden parse through). Adding an id here is a documented, reviewed exception (say why, and link the
 * issue, in the commit); a listed case that starts passing is reported as `staleAllowlist` and also fails.
 */
const NL_EXPECTED_FAILURES: readonly string[] = [];

interface GateResult {
  name: string;
  passed: boolean;
  metric: string;
  threshold: string;
  details?: Record<string, unknown>;
}

async function runEval() {
  const repoRoot = path.resolve(process.cwd(), '../..');
  // Hermetic by default: eval seeds its OWN temp data dir, so a stale `./data` from an older generator can never
  // change an eval result. Set `DATA_DIR` to audit a specific directory instead; it must then carry a manifest
  // written by this build's generator (checked below) or the "Dataset Content Golden" gate fails.
  const explicitDataDir = process.env['DATA_DIR']?.trim() ? path.resolve(process.env['DATA_DIR'].trim()) : null;
  const dataDir = explicitDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-eval-data-'));
  const cleanupDataDir = () => {
    if (!explicitDataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  };

  // Atomic, lock-protected, manifest-gated seed (ADR-0017); never overwrites a non-empty dir.
  await ensureDataset(dataDir);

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

    // p95 over 3 passes (150 samples) after a 5-query warm-up, one bounded retry (see latency.ts).
    const olap = await measureLatencyP95(
      async (i) => (await runner.executeQuery(benchmarkAsts[(i < 0 ? -1 - i : i) % benchmarkAsts.length]!)).queryTimeMs,
      { gateMs: 100, warmup: 5, samples: benchmarkAsts.length * 3 },
    );
    const latencies = olap.samples;
    const minMs = latencies[0] ?? 0;
    const p50Ms = olap.p50Ms;
    const p95Ms = olap.p95Ms;
    const p99Ms = percentile(latencies, 99);
    const maxMs = olap.maxMs;

    gates.push({
      name: 'OLAP Latency (50 WOWY queries)',
      passed: olap.passed,
      metric: `p95=${p95Ms.toFixed(2)}ms (p50=${p50Ms.toFixed(2)}ms, max=${maxMs.toFixed(2)}ms, ${latencies.length} samples, ${olap.attempts} attempt(s))`,
      threshold: 'p95 < 100ms over 3 passes after warm-up (one retry allowed)',
      details: { queries: benchmarkAsts.length, minMs, p50Ms, p95Ms, p99Ms, maxMs, attempts: olap.attempts, attemptP95s: olap.attemptP95s },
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
    // >= 2000 trials: the SE of a 5% rate is ~0.5pp, so a 6.5% per-metric ceiling is ~3 sigma.
    const bhNull = simulateGlobalNullInference({ trials: 2500, seed: 1234 });
    const corrNull = simulateCorrelatedSidesNull({ trials: 2000, seed: 77 });
    const concNull = Object.fromEntries(
      [1, 2, 3, 5, 12].map((k) => [k, simulateConcentratedNull({ trials: 1500, seed: 600 + k, gamesInA: k })]),
    ) as Record<number, ReturnType<typeof simulateConcentratedNull>>;
    const nonNull = simulateDeltaCoverage({ trials: 2000, seed: 9 });
    const paceSe = simulatePaceSe({ trials: 2000, seed: 5 });
    // Power, not only false alarms: a never-flag / over-conservative (e.g. Bonferroni) regression passes every null gate.
    const shiftPower = simulateKnownShiftDetection({ trials: 800 });
    const tsCov = simulateTsCoverage({ trials: 1500, seed: 2718 });
    const wilsonCov = simulateWilsonCoverage({ trials: 2000, seed: 31337 });
    const clusterCov = simulateClusterCoverage({ trials: 600, seed: 8080 });
    const pct = (v: number, d = 1) => (v * 100).toFixed(d);
    const concOk =
      concNull[1]!.anyFlagRate === 0 &&
      concNull[2]!.anyFlagRate === 0 &&
      concNull[3]!.anyFlagRate <= 0.09 &&
      concNull[5]!.anyFlagRate <= 0.09 &&
      concNull[12]!.anyFlagRate <= 0.07;
    gates.push({
      name: 'Null Simulation & Coverage',
      passed:
        courtNull.gatedRate <= 0.1 &&
        courtPower.powerRate >= 0.85 &&
        bhNull.anyFlagRate <= 0.07 &&
        bhNull.worstUnadjustedMissRate <= 0.065 &&
        corrNull.anyFlagRate <= 0.08 &&
        corrNull.worstUnadjustedMissRate <= 0.07 &&
        concOk &&
        shiftPower.detection['offRtg']! >= 0.5 &&
        shiftPower.meanDetection >= 0.6 &&
        nonNull.worstCoverage >= 0.93 &&
        paceSe.zSd > 0.93 &&
        paceSe.zSd < 1.07 &&
        paceSe.missRate <= 0.065 &&
        paceSe.zSdLegacy > 1.2 && // the sim must still be able to catch the old independent-sides pace SE
        tsCov.coverageNew >= 0.93 &&
        tsCov.inBounds &&
        wilsonCov.worstCoverage >= 0.93 &&
        clusterCov.clusterCoverage >= 0.92,
      metric: `court null vectors ${pct(courtNull.gatedRate)}% (legacy ${pct(courtNull.legacyRate, 0)}%), power ${pct(courtPower.powerRate, 0)}%, BH any-flag ${pct(bhNull.anyFlagRate)}% / worst per-metric miss ${pct(bhNull.worstUnadjustedMissRate)}% (${bhNull.trials} trials), correlated sides ${pct(corrNull.anyFlagRate)}% / ${pct(corrNull.worstUnadjustedMissRate)}%, concentrated any-flag 1/2/3/5/12 games ${[1, 2, 3, 5, 12].map((k) => pct(concNull[k]!.anyFlagRate)).join('/')}%, non-null coverage ${pct(nonNull.worstCoverage)}%, BH detection of a known +8/-5 shift: offRtg ${pct(shiftPower.detection['offRtg']!, 0)}% / netRtg ${pct(shiftPower.detection['netRtg']!, 0)}% / eFG% ${pct(shiftPower.detection['efgPct']!, 0)}% (mean ${pct(shiftPower.meanDetection, 0)}%), pace z sd ${paceSe.zSd.toFixed(2)} (legacy ${paceSe.zSdLegacy.toFixed(2)}), TS% cover ${pct(tsCov.coverageNew)}% (legacy ${pct(tsCov.coverageLegacy)}%), cluster cover ${pct(clusterCov.clusterCoverage)}% (const ${pct(clusterCov.constantCoverage)}%)`,
      threshold:
        'BH any-flag <= 7%, per-metric miss <= 6.5% (>= 2000 trials); correlated sides <= 8% / 7%; concentrated cohorts 0% below 3 games, <= 9% at 3-5, <= 7% at 12; non-null coverage >= 93%; BH detection of the seeded known shift: offRtg >= 50% and mean(off, net, eFG%) >= 60% (Bonferroni measures 41% / 53%); pace z sd in (0.93, 1.07); null vectors <= 10%, power >= 85%; coverage >= 93%',
      details: { shiftPower, courtNull, courtPower, bhNull, corrNull, concNull, nonNull, paceSe, tsCov, wilsonCov, clusterCov },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 2d: Luck calibration (out-of-sample expected points, not circular) */
    /* ---------------------------------------------------------------------- */
    // The expected values are cross-fitted by game fold with NO fitted intercept, so this gate can fail. It
    // checks (1) pooled shot-level calibration, (2) the shooter-level residual vs the generator's TRUE skill
    // (used here only to prove its absence; a zone-only control must show the check has power), (3) shot-level
    // calibration slope, and (4) the strict out-of-sample property: rewriting every outcome of one game leaves
    // that game's expected values unchanged.
    const diags = [11, 22, 33, 44, 55].map((seed) => diagnoseExpectedValues(generateNbaDataset({ games: 168, seed }).events));
    const mean = (f: (d: (typeof diags)[number]) => number) => diags.reduce((a, d) => a + f(d), 0) / diags.length;
    const pooledZ = diags.reduce((a, d) => a + d.pooledZ, 0) / Math.sqrt(diags.length);
    const skillSlope = mean((d) => d.skillSlope);
    const controlSlope = mean((d) => d.controlSkillSlope);
    const calSlope = mean((d) => d.calibrationSlope);
    const shooterZ2 = mean((d) => d.meanShooterZ2);
    const probe = generateNbaDataset({ games: 30, seed: 5 });
    const probeGame = probe.events[Math.floor(probe.events.length / 2)]!.game_id;
    const flipped = {
      stints: probe.stints.map((st) => ({ ...st })),
      events: probe.events.map((e) => (e.game_id === probeGame ? { ...e, value: e.value > 0 ? 0 : e.event_type === 'shot_3' ? 3 : 2 } : { ...e })),
    };
    applyOutOfSampleExpectedValues(flipped.stints, flipped.events);
    const ownGameLeak = probe.events.filter((e, i) => e.game_id === probeGame && flipped.events[i]!.expected_value !== e.expected_value).length;
    const fullX = oracleData.stints.reduce((a, st) => a + st.expected_points, 0);
    const fullShotX = oracleData.events.reduce((a, e) => a + e.expected_value, 0);
    const fullFta = oracleData.stints.reduce((a, st) => a + st.fta, 0);
    const identityGap = Math.abs(fullX - (fullShotX + 0.8 * fullFta));
    gates.push({
      name: 'Luck Calibration',
      passed:
        Math.abs(pooledZ) < 2.5 &&
        skillSlope >= -0.05 &&
        skillSlope < 0.3 * controlSlope &&
        controlSlope > 1 &&
        calSlope > 0.8 &&
        calSlope < 1.2 &&
        shooterZ2 < 1.5 &&
        ownGameLeak === 0 &&
        identityGap < 5,
      metric: `pooled shot z=${pooledZ.toFixed(2)} (5 seeds, no intercept), shooter residual-vs-true-skill slope ${skillSlope.toFixed(2)} (zone-only control ${controlSlope.toFixed(2)}), calibration slope ${calSlope.toFixed(2)}, mean shooter z^2 ${shooterZ2.toFixed(2)}, own-game leakage ${ownGameLeak} shots, xPts identity gap ${identityGap.toFixed(3)}`,
      threshold:
        '|pooled z| < 2.5; skill slope in [-0.05, 0.3 x control]; calibration slope in (0.8, 1.2); shooter z^2 < 1.5; 0 own-game leakage; stint xPts = shot xPts + 0.8*FTA',
      details: { pooledZ, skillSlope, controlSlope, calSlope, shooterZ2, ownGameLeak, identityGap },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 2e: Expected-rating SE calibration (the constants are measured, not free) */
    /* ---------------------------------------------------------------------- */
    const xCal = simulateXRatingSeCalibration(oracleData.stints, { seed: 2 });
    const xPooledErr = Math.abs(xCal.pooledSigma / X_RATING_SIGMA - 1);
    gates.push({
      name: 'Expected-Rating SE Calibration',
      passed:
        [X_RATING_SIGMA, X_NET_RATING_SIGMA, PACE_SIGMA_PER_SQRT_POSS].join('/') === '46/65/18' &&
        xPooledErr < 0.03 &&
        xCal.zSd > 0.95 &&
        xCal.zSd < 1.05,
      metric: `pooled sd ${xCal.pooledSigma.toFixed(2)} vs X_RATING_SIGMA ${X_RATING_SIGMA} (${(xPooledErr * 100).toFixed(1)}% off), empirical SD of xNetRtg differences ${xCal.empiricalSd.toFixed(3)} vs claimed ${xCal.claimedSe.toFixed(3)} (z sd ${xCal.zSd.toFixed(3)}, ${xCal.pairs} cohort pairs)`,
      threshold: 'constants 46/65/18 as measured; pooled sd within 3% of X_RATING_SIGMA; empirical/claimed SE of expected net-rating deltas in (0.95, 1.05)',
      details: { ...xCal, X_RATING_SIGMA, X_NET_RATING_SIGMA, PACE_SIGMA_PER_SQRT_POSS },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 2e2: Calibration tool recovers known constants (ADR-0019 Amendment B) */
    /* ---------------------------------------------------------------------- */
    const recovery = simulateSigmaRecovery({ seed: 11 });
    const measured = estimateSigmas(
      oracleData.stints.map((st) => ({
        gameId: st.game_id,
        period: st.period,
        startSec: st.start_sec,
        durationSec: st.duration_sec,
        possessions: st.possessions,
        points: st.points,
        expectedPoints: st.expected_points,
      })),
      { regulationSec: regulationDurationSec(NBAPlugin) },
    ).sigmas;
    const synthOff = [measured.rating / RATING_SIGMA - 1, measured.xRating / X_RATING_SIGMA - 1];
    gates.push({
      name: 'Uncertainty Calibration Recovery',
      passed:
        Math.abs(recovery.errors.rating) < 0.03 &&
        Math.abs(recovery.errors.xRating) < 0.03 &&
        Math.abs(recovery.errors.pace) < 0.04 &&
        recovery.falseFlagRateMeasured > 0.03 &&
        recovery.falseFlagRateMeasured < 0.07 &&
        recovery.falseFlagRateBuiltIn > 0.1 &&
        Math.abs(synthOff[0]!) < 0.03 &&
        Math.abs(synthOff[1]!) < 0.02 &&
        measured.pace > 14.5 &&
        measured.pace < 16.5,
      metric: `known-truth errors rating ${(recovery.errors.rating * 100).toFixed(1)}% / xRating ${(recovery.errors.xRating * 100).toFixed(1)}% / pace ${(recovery.errors.pace * 100).toFixed(1)}%; null false-flag rate ${(recovery.falseFlagRateMeasured * 100).toFixed(1)}% measured vs ${(recovery.falseFlagRateBuiltIn * 100).toFixed(1)}% built-in control; synthetic rating ${measured.rating.toFixed(1)}, xRating ${measured.xRating.toFixed(1)}, pace ${measured.pace.toFixed(1)}`,
      threshold:
        'known truth within 3/3/4%; null false-flag rate in (3%, 7%) with measured sigma and > 10% with the built-in control; synthetic rating within 3% of 112, xRating within 2% of 46, pace in (14.5, 16.5)',
      details: { ...recovery, synthetic: measured },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 2f: Dataset Content Golden (ADR-0010) + on-disk dataset provenance */
    /* ---------------------------------------------------------------------- */
    const contentDigest = datasetContentDigest(oracleData);
    const onDisk = readManifest(dataDir);
    gates.push({
      name: 'Dataset Content Golden',
      passed:
        contentDigest === GOLDEN_DATASET_DIGEST &&
        GENERATOR_VERSION === GOLDEN_DATASET_GENERATOR_VERSION &&
        oracleData.stints.length === runner.stats.stints &&
        oracleData.events.length === runner.stats.events &&
        onDisk?.source === 'synthetic' &&
        onDisk.generatorVersion === GENERATOR_VERSION,
      metric: `sha256 ${contentDigest.slice(0, 12)}... (golden ${GOLDEN_DATASET_DIGEST.slice(0, 12)}...), generator ${GENERATOR_VERSION}, on-disk manifest generator ${onDisk?.generatorVersion ?? 'none'}, ${oracleData.stints.length} stints / ${oracleData.events.length} events`,
      threshold: `canonical digest of generateNbaDataset(${GOLDEN_DATASET.games} games, seed ${GOLDEN_DATASET.seed}) equals the pinned golden; evaluated data dir was written by this generator version`,
      details: { contentDigest, golden: GOLDEN_DATASET_DIGEST, generatorVersion: GENERATOR_VERSION, onDiskGeneratorVersion: onDisk?.generatorVersion ?? null, hermetic: explicitDataDir === null },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 3: NL → AST Compiler & URL Codec Round-Trip (31 golden cases)     */
    /* ---------------------------------------------------------------------- */
    let nlExact = 0;
    let urlRoundTrip = 0;
    let schemaValid = 0;
    const nlFailures: string[] = [];
    const nlFailedIds: string[] = [];

    for (const tc of NBA_GOLDEN_NL_CASES) {
      const compiled = compileNaturalLanguageToAst(tc.query, runner.players, NBAPlugin);
      if (!compiled.ast || compiled.state !== 'clear') {
        nlFailures.push(`${tc.id} (state=${compiled.state})`);
        nlFailedIds.push(tc.id);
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
      else {
        nlFailures.push(tc.id);
        nlFailedIds.push(tc.id);
      }
    }
    const nlUnexpectedFailures = nlFailedIds.filter((id) => !NL_EXPECTED_FAILURES.includes(id));
    const nlStaleAllowlist = NL_EXPECTED_FAILURES.filter((id) => !nlFailedIds.includes(id));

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

    const nlAccuracy = (nlExact / NBA_GOLDEN_NL_CASES.length) * 100;
    gates.push({
      name: 'NL → AST Compiler & Codec',
      passed:
        nlUnexpectedFailures.length === 0 &&
        nlStaleAllowlist.length === 0 &&
        nlExact === NBA_GOLDEN_NL_CASES.length - NL_EXPECTED_FAILURES.length &&
        schemaValid >= NBA_GOLDEN_NL_CASES.length - NL_EXPECTED_FAILURES.length &&
        urlRoundTrip >= NBA_GOLDEN_NL_CASES.length - NL_EXPECTED_FAILURES.length &&
        transparencyOk === NL_TRANSPARENCY_CASES.length,
      metric: `${nlExact}/${NBA_GOLDEN_NL_CASES.length} (${nlAccuracy.toFixed(1)}%) exact, ${urlRoundTrip}/${NBA_GOLDEN_NL_CASES.length} codec, ${transparencyOk}/${NL_TRANSPARENCY_CASES.length} transparency`,
      threshold: `every golden case exact (nlExact === total, expected-failure allowlist: ${NL_EXPECTED_FAILURES.length} entries), 100% valid/codec/transparency`,
      details: {
        total: NBA_GOLDEN_NL_CASES.length,
        nlExact,
        schemaValid,
        urlRoundTrip,
        failures: nlFailures,
        expectedFailures: NL_EXPECTED_FAILURES,
        staleAllowlist: nlStaleAllowlist,
        transparencyFailures,
      },
    });

    /* ---------------------------------------------------------------------- */
    /* Gate 4: API End-to-End Audit (Fastify inject)                          */
    /* ---------------------------------------------------------------------- */
    const { app } = await createServer({
      dataDir,
      autoSeed: false,
      logLevel: 'silent',
      // Uncached: repeated passes must keep measuring real DuckDB work, not cache hits.
      runnerOptions: { cacheSize: 0 },
    });
    try {
      const apiPass = async () => {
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
      return checks;
      };

      // Correctness must hold on EVERY pass; latency is the p95 of the timed requests over 3 passes after a
      // warm-up pass, with one bounded retry (latency.ts), instead of one cold sample's max.
      const firstChecks = await apiPass();
      const allChecks = [...firstChecks];
      let apiPassIdx = 0;
      const apiLat = await measureLatencyP95(
        async (i) => {
          if (i < 0) return 0; // the correctness pass above already warmed routes, planner and JIT
          const pass = await apiPass();
          allChecks.push(...pass);
          apiPassIdx++;
          return Math.max(...pass.map((c) => c.latencyMs));
        },
        { gateMs: 100, warmup: 0, samples: 3 },
      );
      const apiPassed = allChecks.filter((c) => c.ok).length;
      gates.push({
        name: 'API End-to-End Audit',
        passed: apiPassed === allChecks.length && apiLat.passed,
        metric: `${apiPassed}/${allChecks.length} passed over ${apiPassIdx + 1} passes, per-pass max p95=${apiLat.p95Ms.toFixed(2)}ms (max ${apiLat.maxMs.toFixed(2)}ms, ${apiLat.attempts} attempt(s))`,
        threshold: '100% pass on every pass & p95 of per-pass max < 100ms (one retry allowed)',
        details: { checks: firstChecks, passes: apiPassIdx + 1, attemptP95s: apiLat.attemptP95s },
      });

      /* -------------------------------------------------------------------- */
      /* Gate 5: ADR Governance Audit                                         */
      /* -------------------------------------------------------------------- */
      const adrRes = validateAdrs(repoRoot);
      gates.push({
        name: 'ADR Governance Audit',
        passed: adrRes.passed,
        metric: adrRes.passed
          ? `${adrRes.count}/${adrRes.count} valid, indexed & mapped`
          : `${adrRes.errors.length} error(s)`,
        threshold: '100% sequential, indexed & mapped to critical areas',
        details: { count: adrRes.count, errors: adrRes.errors },
      });

      /* -------------------------------------------------------------------- */
      /* Gate 6: Chemistry & Ribbons Latency + Pair Oracle Parity             */
      /* -------------------------------------------------------------------- */
      const preset0Ast = () => structuredClone(NBA_PRESET_QUERIES[0]!.ast);
      const chemPreset = NBA_PRESET_QUERIES[0]!;
      const encodedChem = encodeURIComponent(encodeAstToUrlParam(chemPreset.ast));
      const timedGet = async (url: string) => {
        const t0 = performance.now();
        const resp = await app.inject({ method: 'GET', url });
        return { resp, ms: Number((performance.now() - t0).toFixed(2)) };
      };
      const chemUrl = `/api/chemistry?ast=${encodedChem}`;
      const ribUrl = `/api/ribbons?ast=${encodedChem}`;
      const chemLat = await measureLatencyP95(async () => (await timedGet(chemUrl)).ms, { gateMs: 100, warmup: 2, samples: 10 });
      const ribLat = await measureLatencyP95(async () => (await timedGet(ribUrl)).ms, { gateMs: 100, warmup: 2, samples: 10 });
      const chemMs = chemLat.p95Ms;
      const ribMs = ribLat.p95Ms;
      const chemResp = (await timedGet(chemUrl)).resp;
      const chemBody = chemResp.json() as {
        nodes: unknown[];
        edges: Array<{ source: string; target: string; sharedPossessions: number; netRtg: number }>;
      };

      const ribResp = (await timedGet(ribUrl)).resp;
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
          chemLat.passed &&
          ribLat.passed &&
          pairMatch &&
          ribBody.gameSegments.length > 0 &&
          ribBody.continuityBands.length === 6,
        metric: `chem p95=${chemMs.toFixed(1)}ms, rib p95=${ribMs.toFixed(1)}ms, pairOracle=${pairMatch ? '100%' : 'FAIL'}`,
        threshold: 'p95 < 100ms over 10 samples after warm-up (one retry allowed) & exact pair parity',
        details: { chemMs, ribMs, pairMatch, pairEdge, pairOracle },
      });

      /* -------------------------------------------------------------------- */
      /* Gate 7: Dataset Integrity & Resource Governance (ADR-0017 / ADR-0018) */
      /* Promotes: torn-seed crash loop, empty-OR identity, AST amplification,  */
      /* ribbons cache-key cardinality, rate-limit URL-normalization bypass.   */
      /* -------------------------------------------------------------------- */
      const govChecks: Array<{ name: string; ok: boolean }> = [];
      const note = (name: string, ok: boolean) => govChecks.push({ name, ok });

      // (a) atomic seed + manifest: a zero-byte events.parquet must NOT look like a dataset.
      const integrityDir = path.join(os.tmpdir(), `fulcrum-eval-integrity-${process.pid}-${Date.now()}`);
      try {
        await writeDatasetToParquet(integrityDir, { games: 6, seed: 11 });
        note('manifest written and dataset recognised', hasParquetDataset(integrityDir));
        note('no .seed-* temp debris after seed', !fs.readdirSync(integrityDir).some((e) => e.startsWith('.seed-')));
        fs.writeFileSync(path.join(integrityDir, 'events.parquet'), '');
        note('zero-byte events.parquet is NOT a valid dataset', !hasParquetDataset(integrityDir));
        const refused = await ensureDataset(integrityDir, { log: () => undefined }).then(
          () => false,
          (e: unknown) => e instanceof Error && /FORCE_RESEED=1/.test(e.message),
        );
        note('torn dataset refused with actionable error (no silent overwrite)', refused);
      } finally {
        fs.rmSync(integrityDir, { recursive: true, force: true });
      }

      // (b) empty OR is FALSE, empty AND is TRUE - end to end, independent of the oracle mirror.
      note(
        'empty OR compiles to FALSE, empty AND to TRUE',
        compileFilterNodeToSql({ type: 'group', op: 'OR', children: [] }, 'offense') === 'FALSE' &&
          compileFilterNodeToSql({ type: 'group', op: 'AND', children: [] }, 'offense') === 'TRUE',
      );
      const orAst = QueryASTSchema.parse({ ...NBA_PRESET_QUERIES[0]!.ast, wowy: { withIds: [], withoutIds: [] }, filter: { type: 'group', op: 'OR', children: [] } });
      const orRes = await cachedRunner.executeQuery(orAst);
      note('empty-OR query matches zero possessions', orRes.cohortA.possessions === 0 && orRes.cohortB.possessions === 0);

      // (c) AST limits + bounded error bodies through the real HTTP edge.
      let deepNot: unknown = { type: 'context', flag: 'clutch', value: true };
      for (let i = 0; i < 8; i++) deepNot = { type: 'not', child: deepNot };
      note('filter depth 9 rejected by schema', !QueryASTSchema.safeParse({ ...preset0Ast(), filter: deepNot }).success);
      note(
        '101 filter nodes rejected by schema',
        !QueryASTSchema.safeParse({
          ...preset0Ast(),
          filter: { type: 'group', op: 'AND', children: Array.from({ length: 100 }, () => ({ type: 'context', flag: 'clutch', value: true })) },
        }).success,
      );
      let bogus: unknown = { type: 'bogus' };
      for (let i = 0; i < 7; i++) bogus = { type: 'group', op: 'AND', children: [bogus, bogus] };
      const nestedRes = await app.inject({
        method: 'POST',
        url: '/api/query',
        payload: { ...preset0Ast(), filter: { type: 'group', op: 'AND', children: [bogus, ...Array.from({ length: 60 }, () => ({ type: 'nope', pad: 'y'.repeat(100) }))] } },
      });
      note('nested invalid body -> 400 with a small flat issue list', nestedRes.statusCode === 400 && nestedRes.body.length < 4000 && !nestedRes.body.includes('unionErrors') && (nestedRes.json() as { issues: unknown[] }).issues.length <= 10);
      const deepBody = `{"version":1,"subjectPlayerId":"nikola_jokic","filter":${'{"type":"not","child":'.repeat(8_000)}{"type":"context","flag":"clutch","value":true}${'}'.repeat(8_000)}}`;
      const deepRes = await app.inject({ method: 'POST', url: '/api/query', headers: { 'content-type': 'application/json' }, payload: deepBody });
      note('8k-deep body -> 400 (no stack overflow / 500)', deepRes.statusCode === 400);
      const ghostRes = await app.inject({ method: 'POST', url: '/api/query', payload: { ...preset0Ast(), wowy: { withIds: ['not_a_player'], withoutIds: [] } } });
      note('unknown wowy id -> 400', ghostRes.statusCode === 400);

      // (d) ribbons cache keys use the RESOLVED game id: 300 junk ids -> one entry.
      cachedRunner.clearCache();
      for (let i = 0; i < 300; i++) await cachedRunner.executeRibbonQuery(preset0Ast(), `junk_${i}`);
      const ribStats = cachedRunner.cacheStats();
      note('300 junk gameIds share one ribbons cache entry', ribStats.size === 1 && ribStats.misses === 1);

      // (e) rate limiter keys on the matched route, so URL spellings cannot bypass it.
      const limited = await createServer({ dataDir, autoSeed: false, logLevel: 'silent', rateLimitPerMin: 3 });
      try {
        const codes: number[] = [];
        for (const u of ['/api/meta', '/%61pi/meta', '/api//meta', 'http://localhost/api/meta', '/api/meta', '/%61pi/meta', '/api/meta']) {
          codes.push((await limited.app.inject({ method: 'GET', url: u })).statusCode);
        }
        note('limiter not bypassable via encoded / absolute-form URLs', codes.filter((c) => c === 429).length >= 3);
        note('health stays exempt under limit', (await limited.app.inject({ method: 'GET', url: '/api/health' })).statusCode === 200);
      } finally {
        await limited.app.close();
      }

      // (f) ADR-0017/0018 amendments: restart-safe lock, repeated query params, governor queue/abort, health, config.
      const lockDir = path.join(os.tmpdir(), `fulcrum-eval-lock-${process.pid}-${Date.now()}`);
      try {
        fs.mkdirSync(lockDir, { recursive: true });
        // a restarted container reuses pid AND hostname; only the per-process nonce marks the old lock as dead
        fs.writeFileSync(
          path.join(lockDir, '.seed.lock'),
          JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: Date.now(), nonce: 'previous-incarnation', token: 'old' }),
        );
        const t0 = Date.now();
        const takenOver = await acquireSeedLock(lockDir, () => false, { pollMs: 10, waitTimeoutMs: 5_000 });
        note('lock left by a previous incarnation (same pid + host, foreign nonce) is stale immediately', takenOver !== null && Date.now() - t0 < 2_000);
        takenOver?.release();
        note('release() removes only our own lock', !fs.existsSync(path.join(lockDir, '.seed.lock')));
      } finally {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }

      const markerDir = path.join(os.tmpdir(), `fulcrum-eval-marker-${process.pid}-${Date.now()}`);
      try {
        await writeDatasetToParquet(markerDir, { games: 6, seed: 11 });
        fs.writeFileSync(path.join(markerDir, '.seed-in-progress'), '1\n');
        note('stale seed marker next to a valid manifest stays valid', inspectDataset(markerDir).state === 'valid');
        fs.appendFileSync(path.join(markerDir, 'stints.parquet'), 'junk');
        note('marker + manifest + size mismatch is invalid (no auto-wipe)', inspectDataset(markerDir).state === 'invalid');
      } finally {
        fs.rmSync(markerDir, { recursive: true, force: true });
      }

      const ast0 = encodeAstToUrlParam(preset0Ast());
      const repeated: number[] = [];
      for (const ep of ['query', 'chemistry', 'ribbons']) {
        repeated.push((await app.inject({ method: 'GET', url: `/api/${ep}?ast=${ast0}&ast=${ast0}` })).statusCode);
      }
      note('repeated ?ast= -> 400 on query/chemistry/ribbons (never 500)', repeated.every((c) => c === 400));

      const longSport = 'LEAK'.padEnd(2_000, 'x');
      const sportRes = await app.inject({ method: 'POST', url: '/api/query', payload: { ...preset0Ast(), sport: longSport } });
      const unknownSport = await app.inject({ method: 'GET', url: '/api/meta?sport=SECRETSPORT' });
      note(
        'over-long / unknown sport -> 400 without echoing the value',
        sportRes.statusCode === 400 && unknownSport.statusCode === 400 && !sportRes.body.includes('LEAK') && !unknownSport.body.includes('SECRETSPORT'),
      );

      const health = (await app.inject({ method: 'GET', url: '/api/health?detail=1' })).json() as Record<string, unknown>;
      note('health default is minimal (status + dataset.source only)', Object.keys(health).sort().join() === 'dataset,status' && JSON.stringify(health.dataset) === '{"source":"synthetic"}');

      const gov = new QueryGovernor({ maxConcurrent: 1, maxQueued: 4, maxQueueWaitMs: 50, timeoutMs: 5_000 });
      let releaseSlot!: () => void;
      const holder = gov.run(() => new Promise<void>((r) => (releaseSlot = r)));
      await new Promise((r) => setTimeout(r, 5));
      const shed = await gov.run(async () => 'ran').then(() => 'ran', (e: unknown) => (e instanceof QueryOverloadedError ? 'shed' : 'other'));
      note('queued request is shed after MAX_QUEUE_WAIT_MS (503 semantics)', shed === 'shed');
      const gone = new AbortController();
      const abandoned = gov.run(async () => 'ran', { signal: gone.signal }).then(() => 'ran', (e: unknown) => (e instanceof QueryAbortedError ? 'aborted' : 'other'));
      await new Promise((r) => setTimeout(r, 5));
      const queuedBefore = gov.stats().queued;
      gone.abort();
      note('client abort frees the queue slot', (await abandoned) === 'aborted' && queuedBefore === 1 && gov.stats().queued === 0);
      releaseSlot();
      await holder;

      const fast = await createServer({ dataDir, autoSeed: false, logLevel: 'silent', runnerOptions: { governor: { timeoutMs: 1 }, cacheSize: 0 } });
      try {
        const timeoutCodes = [
          (await fast.app.inject({ method: 'POST', url: '/api/chemistry', payload: preset0Ast() })).statusCode,
          (await fast.app.inject({ method: 'POST', url: '/api/ribbons', payload: preset0Ast() })).statusCode,
        ];
        note('chemistry and ribbons statements hitting the governor deadline -> 504', timeoutCodes.join() === '504,504');
      } finally {
        await fast.app.close();
      }

      const throws = (fn: () => unknown, re: RegExp) => {
        try {
          fn();
          return false;
        } catch (e) {
          return e instanceof Error && re.test(e.message);
        }
      };
      note('TRUST_PROXY=true refused without TRUST_PROXY_UNSAFE_ALLOW_ALL', throws(() => readEdgeEnv({ TRUST_PROXY: 'true' }), /TRUST_PROXY_UNSAFE_ALLOW_ALL/));
      note('BODY_LIMIT_BYTES=0 and NL_RATE_LIMIT_PER_MIN=0 are startup errors', throws(() => readEdgeEnv({ BODY_LIMIT_BYTES: '0' }), /BODY_LIMIT_BYTES/) && throws(() => readEdgeEnv({ NL_RATE_LIMIT_PER_MIN: '0' }), /NL_RATE_LIMIT_PER_MIN/));
      note('IPv6 /64 grouping in limiter keys', rateLimitKey('2001:db8:1:2::1') === rateLimitKey('2001:db8:1:2:ffff::9') && rateLimitKey('2001:db8:1:2::1') !== rateLimitKey('2001:db8:1:3::1'));
      const flood = new FixedWindowRateLimiter(3, 60_000, 20);
      for (let i = 0; i < 5; i++) flood.check('limited-client', 1_000 + i);
      for (let i = 0; i < 500; i++) flood.check(`noise-${i}`, 1_100 + i);
      note('key flood cannot evict an actively limited client', !flood.check('limited-client', 2_000).allowed);

      const govPassed = govChecks.filter((c) => c.ok).length;
      gates.push({
        name: 'Integrity & Governance Audit',
        passed: govPassed === govChecks.length,
        metric: `${govPassed}/${govChecks.length} invariants hold`,
        threshold: '100% (ADR-0017/0018)',
        details: { failed: govChecks.filter((c) => !c.ok).map((c) => c.name) },
      });
    } finally {
      await app.close();
    }

    gates.push(await runTradedPlayerGate());
    gates.push(await runIngestGate());
    gates.push(await runApiContractGate({ dataDir }));
    gates.push(await runSecondSportGate());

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
    cleanupDataDir();
  }
}

runEval().catch((err) => {
  console.error('Eval failed:', err);
  process.exit(1);
});
