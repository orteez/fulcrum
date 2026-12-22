import { describe, expect, it } from 'vitest';
import {
  benjaminiHochberg,
  buildResultWarnings,
  classifyDeltaReliability,
  clusteredDelta,
  clusteredDeltaSE,
  clusteredRatingSE,
  cohortFromSegments,
  computeBalanceDiagnostics,
  computeChemistryGraphData,
  computeDeltaCourtData,
  computeDeltaInference,
  computeOutlierFingerprint,
  createSimRng,
  FINGERPRINT_METRICS,
  fingerprintMetricSe,
  NBAPlugin,
  normalCdf,
  normalQuantile,
  QueryASTSchema,
  RATING_SIGMA,
  ratioSumsFromPairs,
  ratioVariance,
  scoreConditioningTerms,
  simSegment,
  simulateClusterCoverage,
  simulateConcentratedNull,
  simulateCorrelatedSidesNull,
  simulateDeltaCoverage,
  simulateDeltaCourtNull,
  simulateDeltaCourtPower,
  simulateGlobalNullInference,
  simulatePaceSe,
  simulateTsCoverage,
  simulateWilsonCoverage,
  tCritical,
  twoSidedP,
  twoSidedPStudentT,
  wilsonInterval,
  X_NET_RATING_SIGMA,
  X_RATING_SIGMA,
  PACE_SIGMA_PER_SQRT_POSS,
  NET_RATING_SIGMA,
  simulateKnownShiftDetection,
  zCritical,
  type FingerprintMetricId,
  type PlayerLeagueBaseline,
  type SimSegment,
  type ZoneRawAggregate,
} from '../index.js';

describe('inference primitives', () => {
  it('normal CDF / quantile / two-sided p agree with known values', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 7);
    expect(normalCdf(1.959964)).toBeCloseTo(0.975, 5);
    expect(normalCdf(-1.959964)).toBeCloseTo(0.025, 5);
    expect(twoSidedP(1.959964)).toBeCloseTo(0.05, 5);
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(normalQuantile(normalCdf(0.7))).toBeCloseTo(0.7, 5);
  });

  it('Wilson interval stays inside [0, 1] and is never degenerate at the boundary', () => {
    const w0 = wilsonInterval(0, 20);
    expect(w0.low).toBe(0);
    expect(w0.high).toBeGreaterThan(0.1);
    const w1 = wilsonInterval(1, 20);
    expect(w1.high).toBe(1);
    expect(w1.low).toBeLessThan(0.9);
    const mid = wilsonInterval(0.5, 400);
    expect(mid.low).toBeCloseTo(0.5 - 0.049, 2);
    expect(mid.high).toBeCloseTo(0.5 + 0.049, 2);
  });

  it('Benjamini-Hochberg matches the textbook example and controls ordering', () => {
    const p = [0.001, 0.008, 0.039, 0.041, 0.042, 0.06, 0.074, 0.205];
    const bh = benjaminiHochberg(p, 0.05);
    expect(bh.rejected).toEqual([true, true, false, false, false, false, false, false]);
    expect(bh.adjusted[0]).toBeCloseTo(0.008, 9);
    expect(bh.adjusted[1]).toBeCloseTo(0.032, 9);
    for (let i = 1; i < p.length; i++) expect(bh.adjusted[i]!).toBeGreaterThanOrEqual(bh.adjusted[i - 1]! - 1e-12);
    expect(benjaminiHochberg([], 0.05)).toEqual({ adjusted: [], rejected: [] });
  });

  it('ratio-estimator variance equals the direct sum of squared residuals', () => {
    const pairs = [
      { y: 3, x: 10 },
      { y: 5, x: 12 },
      { y: 1, x: 8 },
      { y: 6, x: 11 },
    ];
    const sums = ratioSumsFromPairs(pairs);
    const r = sums.sumY / sums.sumX;
    const direct = pairs.reduce((a, p) => a + (p.y - r * p.x) ** 2, 0);
    expect(ratioVariance(sums)).toBeCloseTo(((4 / 3) * direct) / sums.sumX ** 2, 12);
    expect(ratioVariance(ratioSumsFromPairs([{ y: 1, x: 1 }]))).toBeNull();
  });
});

describe('Delta Court gating (null simulation)', () => {
  it('random split of one population draws vectors <= 10% of the time (old fixed cutoff: >= 85%)', () => {
    const r = simulateDeltaCourtNull({ trials: 1500, seed: 424242 });
    expect(r.gatedRate, `gated=${r.gatedRate}`).toBeLessThanOrEqual(0.1);
    expect(r.emphasisRate).toBeLessThanOrEqual(0.1);
    expect(r.legacyRate, `legacy=${r.legacyRate}`).toBeGreaterThanOrEqual(0.85);
  });

  it('still detects a real shot-diet shift (power)', () => {
    expect(simulateDeltaCourtPower({ trials: 300, seed: 99 }).powerRate).toBeGreaterThanOrEqual(0.85);
  });

  it('shrinks PPS toward the pooled value, flags no-data zones and honours the raised minimum attempts', () => {
    const data = computeDeltaCourtData({
      plugin: NBAPlugin,
      cohortAZones: [{ zoneId: 'rim', attempts: 25, makes: 25, points: 50, expectedPoints: 35, isThree: false }],
      cohortBZones: [
        { zoneId: 'rim', attempts: 200, makes: 130, points: 260, expectedPoints: 250, isThree: false },
        { zoneId: 'atb_3', attempts: 100, makes: 36, points: 108, expectedPoints: 108, isThree: true },
      ],
      centroidA: null,
      centroidB: null,
    });
    const rim = data.zones.find((z) => z.zoneId === 'rim')!;
    expect(rim.ppsDelta).toBeCloseTo(2 - 1.3, 9);
    // 25 perfect shots are shrunk hard toward the pooled zone PPS.
    expect(rim.ppsDeltaShrunk!).toBeLessThan(rim.ppsDelta! * 0.6);
    expect(rim.lowSample).toBe(true); // 25 < default 30
    expect(rim.ppsSignificant).toBe(false);
    expect(rim.freqSignificant).toBe(false);
    const atb = data.zones.find((z) => z.zoneId === 'atb_3')!;
    expect(atb.noData).toBe(true);
    expect(atb.withPps).toBeNull();
    expect(atb.withoutPps).toBe(1.08);
    expect(atb.ppsDelta).toBeNull();
    expect(data.significance.minZoneAttempts).toBe(30);
    expect(data.shiftVectors).toEqual([]);
  });
});

/* ------------------------------ interval coverage ------------------------------ */

describe('interval coverage simulations', () => {
  it('TS% Wilson-with-empirical-variance covers >= 93% where the old binomial Wald covers ~90%', () => {
    const r = simulateTsCoverage({ trials: 2500, seed: 2718 });
    expect(r.coverageNew, `new coverage ${r.coverageNew}`).toBeGreaterThanOrEqual(0.93);
    expect(r.coverageLegacy, `legacy coverage ${r.coverageLegacy}`).toBeLessThan(0.93);
    expect(r.coverageNew).toBeGreaterThan(r.coverageLegacy);
    expect(r.inBounds).toBe(true);
  });

  it('pure-proportion Wilson interval keeps >= 93% coverage at small n and p near the boundary', () => {
    expect(simulateWilsonCoverage({ trials: 3000, seed: 31337 }).worstCoverage).toBeGreaterThanOrEqual(0.93);
  });

  it('game-clustered rating SE keeps coverage when games share a random effect; constant sigma does not', () => {
    const r = simulateClusterCoverage({ trials: 1200, seed: 8080 });
    expect(r.clusterCoverage, `cluster ${r.clusterCoverage}`).toBeGreaterThanOrEqual(0.92);
    expect(r.constantCoverage, `const ${r.constantCoverage}`).toBeLessThan(r.clusterCoverage);
  });
});

/* ------------------------------ delta inference ------------------------------ */

describe('A - B delta inference', () => {
  it('under a global null (random split), BH flags anything <= 9% of trials and each interval is ~95%', () => {
    const r = simulateGlobalNullInference({ trials: 400, seed: 1234 });
    expect(r.anyFlagRate, `P(any BH flag | null) = ${r.anyFlagRate}`).toBeLessThanOrEqual(0.09);
    // Nominal 5%; allow Monte-Carlo slack (sd ~1.1pp at 400 trials).
    expect(r.worstUnadjustedMissRate, JSON.stringify(r.missByMetric)).toBeLessThanOrEqual(0.095);
  });

  it('flags a real shooting effect as distinguishable and mutes the rest', () => {
    const rng = createSimRng(77);
    const base: SimSegment[] = [];
    const better: SimSegment[] = [];
    for (let g = 0; g < 30; g++) {
      for (let i = 0; i < 20; i++) base.push(simSegment(rng, g, 0));
      for (let i = 0; i < 20; i++) better.push(simSegment(rng, g, 0.08)); // +8pp make rate in cohort A
    }
    const A = cohortFromSegments('A', better);
    const B = cohortFromSegments('B', base);
    const { deltaHalos } = computeDeltaInference({ cohortA: A.metrics, cohortB: B.metrics, clustersA: A.clusters, clustersB: B.clusters, isOnOffSplit: false });
    expect(deltaHalos.offRtg.distinguishable).toBe(true);
    expect(deltaHalos.efgPct.distinguishable).toBe(true);
    expect(deltaHalos.efgPct.pAdj).toBeLessThan(0.05);
    expect(deltaHalos.pace.distinguishable).toBe(false);
    expect(deltaHalos.rimFreq.scope).toBe('subject');
  });

  it('falls back to constant sigma with < 8 games and says so in the warnings', () => {
    const rng = createSimRng(5);
    const segs: SimSegment[] = [];
    for (let g = 0; g < 5; g++) for (let i = 0; i < 40; i++) segs.push(simSegment(rng, g, 0));
    const A = cohortFromSegments('A', segs.filter((_, i) => i % 2 === 0));
    const B = cohortFromSegments('B', segs.filter((_, i) => i % 2 === 1));
    expect(clusteredRatingSE(A.clusters, 'off')).toBeNull();
    expect(clusteredDeltaSE(A.clusters, B.clusters, 'net')).toBeNull();
    const { deltaHalos, inference } = computeDeltaInference({ cohortA: A.metrics, cohortB: B.metrics, clustersA: A.clusters, clustersB: B.clusters, isOnOffSplit: true });
    expect(inference.ratingSeMethod).toBe('constant_sigma');
    const nA = Math.min(A.metrics.possessions, A.metrics.defPossessions);
    const nB = Math.min(B.metrics.possessions, B.metrics.defPossessions);
    expect(deltaHalos.netRtg.se).toBeCloseTo(158 * Math.sqrt(1 / nA + 1 / nB), 9);
    expect(deltaHalos.offRtg.se).toBeCloseTo(112 * Math.sqrt(1 / A.metrics.possessions + 1 / B.metrics.possessions), 9);
    const ast = QueryASTSchema.parse({ version: 1, subjectPlayerId: 'nikola_jokic' });
    const warnings = buildResultWarnings({ ast, inference, balance: computeBalanceDiagnostics(zeroBalance, zeroBalance) });
    expect(warnings.some((w) => w.includes('constant-sigma'))).toBe(true);
    // The multiplicity warning is tied to the data, not a constant (it used to fire on every query).
    expect(warnings.some((w) => w.includes('survive Benjamini-Hochberg'))).toBe(inference.uncorrectedFlagsLikely);
  });

  it('tiers reliability on the delta SE so the smaller cohort counts', () => {
    expect(classifyDeltaReliability(4)).toBe('high');
    expect(classifyDeltaReliability(9)).toBe('moderate');
    expect(classifyDeltaReliability(20)).toBe('noisy');
    expect(classifyDeltaReliability(null)).toBe('noisy');
    // Two 350-possession cohorts: SE = 158 * sqrt(2/350) ~ 11.9 -> moderate (legacy boundary kept) ...
    expect(classifyDeltaReliability(158 * Math.sqrt(2 / 350))).toBe('moderate');
    // ... but a huge A with a tiny B is noisy even though "cohort A possessions" alone would say high.
    expect(classifyDeltaReliability(158 * Math.sqrt(1 / 5000 + 1 / 60))).toBe('noisy');
  });
});

const zeroBalance = {
  possessions: 100, vsTop10Def: 0, garbageTime: 0, clutch: 0, playoffs: 0, b2b: 0, lateGame: 25, scoreDiffSum: 0, scoreDiffSqSum: 4000,
};

describe('balance diagnostics & warnings', () => {
  it('flags large standardised differences and ignores balanced contexts', () => {
    const a = { ...zeroBalance, vsTop10Def: 70, scoreDiffSum: 500 };
    const b = { ...zeroBalance, vsTop10Def: 20, scoreDiffSum: 0 };
    const bal = computeBalanceDiagnostics(a, b);
    expect(bal.imbalanced).toBe(true);
    expect(bal.flagged).toContain('vsTop10Def');
    expect(bal.covariates.find((c) => c.id === 'vsTop10Def')!.smd).toBeGreaterThan(1);
    expect(bal.covariates.find((c) => c.id === 'garbageTime')!.smd).toBe(0);
    expect(computeBalanceDiagnostics(zeroBalance, zeroBalance).imbalanced).toBe(false);
  });

  it('detects score-conditioning filter terms anywhere in the tree', () => {
    expect(scoreConditioningTerms(undefined)).toEqual([]);
    expect(scoreConditioningTerms({ type: 'context', flag: 'playoffs', value: true })).toEqual([]);
    expect(
      scoreConditioningTerms({
        type: 'group',
        op: 'OR',
        children: [
          { type: 'not', child: { type: 'context', flag: 'garbage_time', value: true } },
          { type: 'range', field: 'score_diff', min: -5 },
          { type: 'range', field: 'period', min: 4 },
        ],
      }),
    ).toEqual(['garbage_time', 'score_diff']);
  });
});

/* ------------------------------ fingerprint ------------------------------ */

function metricsAt(base: number, wobble = 0): Record<FingerprintMetricId, number> {
  const out = {} as Record<FingerprintMetricId, number>;
  for (const m of FINGERPRINT_METRICS) out[m.id] = base + wobble;
  return out;
}

describe('Outlier Fingerprint sampling-error awareness', () => {
  const baselines: PlayerLeagueBaseline[] = Array.from({ length: 24 }, (_, i) => ({
    playerId: `p${i}`,
    metrics: { ...metricsAt(0.3), offRtg: 108 + (i - 12) * 0.5, netRtg: (i - 12) * 0.4, rimFreq: 0.2 + i * 0.004 },
    teamShotDiet: { rimFreq: 0.3 + i * 0.001 },
    sample: { possessions: 4000, fga: 3000, shots: 600 },
  }));
  const A = { ...metricsAt(0.3), offRtg: 118, netRtg: 6, rimFreq: 0.34 };
  const B = { ...metricsAt(0.3), offRtg: 108, netRtg: 0, rimFreq: 0.25 };

  it('shrinks a small-sample outlier toward the middle but keeps a well-sampled one extreme', () => {
    const big = computeOutlierFingerprint(A, B, baselines, { sampleA: { possessions: 4000, fga: 3000, shots: 600 }, sampleB: { possessions: 4000, fga: 3000, shots: 600 } });
    const small = computeOutlierFingerprint(A, B, baselines, { sampleA: { possessions: 150, fga: 110, shots: 30 }, sampleB: { possessions: 150, fga: 110, shots: 30 } });
    const off = (d: typeof big) => d.items.find((i) => i.metricId === 'offRtg')!;
    expect(off(big).percentileA).toBe(off(small).percentileA); // raw rank never changes
    expect(off(big).shrunkPercentileA).toBeGreaterThan(off(small).shrunkPercentileA);
    expect(off(small).zSeA!).toBeLessThan(off(big).zSeA!);
    expect(off(big).tier).toBe('extreme_high');
  });

  it('suppresses extreme tiers below the possession floor', () => {
    const fp = computeOutlierFingerprint(A, B, baselines, { sampleA: { possessions: 200, fga: 150, shots: 40 }, minExtremePossessions: 250 });
    expect(fp.items.every((i) => i.tier !== 'extreme_high' && i.tier !== 'extreme_low')).toBe(true);
    expect(fp.items.some((i) => i.suppressed)).toBe(true);
    expect(fp.extremeHighCount).toBe(0);
  });

  it('leaves the subject out, drops low-possession baselines, and reports the league caveat', () => {
    const withLow = [...baselines, { playerId: 'low', metrics: metricsAt(9), sample: { possessions: 40, fga: 30, shots: 10 } }];
    const fp = computeOutlierFingerprint(A, B, withLow, { excludePlayerId: 'p3' });
    expect(fp.leagueSize).toBe(25);
    expect(fp.cohortSize).toBe(23);
    expect(fp.caveat).toContain('23-player');
  });

  it('uses the team on-court shot-diet baseline for team-scope metrics', () => {
    const subjectScope = computeOutlierFingerprint(A, B, baselines, { shotDietScope: 'subject' });
    const teamScope = computeOutlierFingerprint(A, B, baselines, { shotDietScope: 'team' });
    const rimSubject = subjectScope.items.find((i) => i.metricId === 'rimFreq')!;
    const rimTeam = teamScope.items.find((i) => i.metricId === 'rimFreq')!;
    expect(rimSubject.scope).toBe('subject');
    expect(rimTeam.scope).toBe('team');
    // 0.34 sits above every subject-level rim share (0.2..0.292) but inside the team distribution (0.30..0.323).
    expect(rimSubject.percentileA).toBe(99);
    expect(rimTeam.percentileA).toBe(99);
    expect(rimSubject.percentileB).toBeGreaterThan(rimTeam.percentileB);
  });
});

/* ------------------------------ statistical-review fixes (ADR-0019 amendment) ------------------------------ */

describe('inference primitives: non-finite statistics and Student t', () => {
  it('a non-finite z carries no evidence: p = 1, never 0, and never corrupts BH', () => {
    expect(twoSidedP(Number.NaN)).toBe(1);
    expect(twoSidedP(Number.POSITIVE_INFINITY)).toBe(1);
    const bh = benjaminiHochberg([Number.NaN, 0.001, 0.5, 0.8], 0.05);
    expect(bh.adjusted[0]).toBe(1);
    expect(bh.rejected).toEqual([false, true, false, false]);
    expect(bh.adjusted.every((v) => Number.isFinite(v))).toBe(true);
  });

  it('Student t critical values and p-values match tables', () => {
    expect(tCritical(1)).toBeCloseTo(12.7062, 3);
    expect(tCritical(7)).toBeCloseTo(2.3646, 3);
    expect(tCritical(23)).toBeCloseTo(2.0687, 3);
    expect(tCritical(120)).toBeCloseTo(1.9799, 3);
    expect(tCritical(1e6)).toBeCloseTo(1.95996, 4);
    expect(twoSidedPStudentT(2.3646, 7)).toBeCloseTo(0.05, 3);
    expect(twoSidedPStudentT(2.0687, 23)).toBeCloseTo(0.05, 3);
    expect(twoSidedPStudentT(0, 5)).toBeCloseTo(1, 10);
    // Heavier tails than the normal: a larger p at the same |t|.
    expect(twoSidedPStudentT(2, 4)).toBeGreaterThan(twoSidedP(2));
    expect(twoSidedPStudentT(Number.NaN, 4)).toBe(1);
  });
});

describe('empty / near-empty cohorts are never "distinguishable" (finding 1)', () => {
  const populated = () => {
    const rng = createSimRng(3);
    const segs: SimSegment[] = [];
    for (let g = 0; g < 20; g++) for (let i = 0; i < 12; i++) segs.push(simSegment(rng, g, 0));
    return cohortFromSegments('A', segs);
  };

  it('a cohort with zero possessions flags nothing, tests nothing and says so (was 7/8 distinguishable)', () => {
    const A = populated();
    const B = cohortFromSegments('B', []);
    expect(B.metrics.cohortEmpty).toBe(true);
    expect(A.metrics.cohortEmpty).toBe(false);
    expect(B.metrics.noData).toEqual({ offense: true, defense: true, shots: true, zoneShots: true });
    const { deltaHalos, inference, reliability } = computeDeltaInference({
      cohortA: A.metrics,
      cohortB: B.metrics,
      clustersA: A.clusters,
      clustersB: B.clusters,
      isOnOffSplit: true,
    });
    for (const d of Object.values(deltaHalos)) {
      expect(d.noData, d.metric).toBe(true);
      expect(d.distinguishable, d.metric).toBe(false);
      expect(d.p, d.metric).toBe(1);
      expect(d.pAdj, d.metric).toBe(1);
      expect(d.z, d.metric).toBe(0);
      expect(Number.isFinite(d.ciLow) && Number.isFinite(d.ciHigh), d.metric).toBe(true);
    }
    expect(inference.discoveries).toBe(0);
    expect(inference.looks).toBe(0);
    expect(inference.familySize).toBe(0);
    expect(inference.excludedNoData).toHaveLength(8);
    expect(inference.emptyCohorts).toEqual({ a: false, b: true });
    expect(reliability).toBe('noisy');
    const ast = QueryASTSchema.parse({ version: 1, subjectPlayerId: 'nikola_jokic' });
    const warnings = buildResultWarnings({ ast, inference, balance: computeBalanceDiagnostics(zeroBalance, zeroBalance) });
    expect(warnings.some((w) => w.includes('Cohort B has no possessions'))).toBe(true);
  });

  it('a cohort with no defensive possessions excludes only the metrics that need them from the BH family', () => {
    const A = populated();
    const rng = createSimRng(11);
    const segs: SimSegment[] = [];
    for (let g = 0; g < 20; g++) for (let i = 0; i < 12; i++) segs.push(simSegment(rng, g, 0));
    const offenseOnly = segs.map((s) => ({ ...s, def: { poss: 0, dur: 0, points: 0 } }));
    const B = cohortFromSegments('B', offenseOnly);
    expect(B.metrics.noData.defense).toBe(true);
    expect(B.metrics.noData.offense).toBe(false);
    expect(B.metrics.cohortEmpty).toBe(false);
    const { deltaHalos, inference } = computeDeltaInference({ cohortA: A.metrics, cohortB: B.metrics, clustersA: A.clusters, clustersB: B.clusters, isOnOffSplit: true });
    expect(deltaHalos.defRtg.noData).toBe(true);
    expect(deltaHalos.netRtg.noData).toBe(true);
    expect(deltaHalos.offRtg.noData).toBe(false);
    expect(deltaHalos.defRtg.distinguishable).toBe(false);
    expect(deltaHalos.netRtg.distinguishable).toBe(false);
    expect(inference.excludedNoData.sort()).toEqual(['defRtg', 'netRtg']);
    expect(inference.looks).toBe(6);
    expect(inference.familySize).toBe(6);
  });

  it('the fingerprint does not rank an empty cohort (percentile is a placeholder, tier muted)', () => {
    const baselines: PlayerLeagueBaseline[] = Array.from({ length: 24 }, (_, i) => ({
      playerId: `p${i}`,
      metrics: { ...metricsAt(0.3), offRtg: 108 + (i - 12) * 0.5, netRtg: (i - 12) * 0.4 },
      sample: { possessions: 4000, fga: 3000, shots: 600 },
    }));
    const zeroA = { ...metricsAt(0), offRtg: 0, defRtg: 0, netRtg: 0, pace: 0 };
    const B = { ...metricsAt(0.3), offRtg: 108, netRtg: 0 };
    const fp = computeOutlierFingerprint(zeroA, B, baselines, {
      sampleA: { possessions: 0, fga: 0, shots: 0 },
      sampleB: { possessions: 4000, fga: 3000, shots: 600 },
    });
    for (const it of fp.items) {
      expect(it.emptyA, it.metricId).toBe(true);
      expect(it.emptyB, it.metricId).toBe(false);
      expect(it.tier, it.metricId).toBe('muted');
      expect(it.shrunkPercentileA, it.metricId).toBe(50);
      expect(it.zSeA, it.metricId).toBeNull();
    }
    expect(fp.extremeHighCount + fp.extremeLowCount).toBe(0);
    expect(fp.caveat).toContain('Cohort A has no data');
  });
});

describe('game-clustered delta SE needs enough games in EACH cohort (finding 2)', () => {
  const segsIn = (games: number[], seed: number): SimSegment[] => {
    const rng = createSimRng(seed);
    return games.flatMap((g) => Array.from({ length: 12 }, () => simSegment(rng, g, 0)));
  };
  const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);

  it('falls back to the constant sigma when either cohort sits in fewer than 8 games', () => {
    const A = cohortFromSegments('A', segsIn([0, 1, 2], 1));
    const B = cohortFromSegments('B', segsIn(range(3, 27), 2));
    // 27 distinct games in the union (the old rule only looked at the union) but A has 3.
    expect(clusteredDelta(A.clusters, B.clusters, 'off')).toBeNull();
    const { deltaHalos, inference } = computeDeltaInference({ cohortA: A.metrics, cohortB: B.metrics, clustersA: A.clusters, clustersB: B.clusters, isOnOffSplit: true });
    expect(deltaHalos.offRtg.seMethod).toBe('constant_sigma');
    expect(deltaHalos.offRtg.df).toBeNull();
    expect(inference.ratingSeMethod).toBe('constant_sigma');
  });

  it('uses t with (smaller cohort games - 1) df and a per-cohort G/(G-1) when both have enough games', () => {
    const A = cohortFromSegments('A', segsIn(range(0, 8), 3));
    const B = cohortFromSegments('B', segsIn(range(8, 40), 4));
    const cd = clusteredDelta(A.clusters, B.clusters, 'net')!;
    expect(cd.gamesA).toBe(8);
    expect(cd.gamesB).toBe(32);
    expect(cd.df).toBe(7);
    // Disjoint games: the delta variance is exactly the sum of the two per-cohort cluster variances.
    const va = clusteredRatingSE(A.clusters, 'net')!;
    const vb = clusteredRatingSE(B.clusters, 'net')!;
    expect(cd.se).toBeCloseTo(Math.hypot(va, vb), 9);
    const { deltaHalos } = computeDeltaInference({ cohortA: A.metrics, cohortB: B.metrics, clustersA: A.clusters, clustersB: B.clusters, isOnOffSplit: true });
    const h = deltaHalos.netRtg;
    expect(h.seMethod).toBe('game_cluster');
    expect(h.df).toBe(7);
    expect(h.ciHigh - h.delta).toBeCloseTo(tCritical(7) * h.se, 9);
    expect(tCritical(7)).toBeGreaterThan(2.3);
    // p-value uses the same t distribution.
    expect(h.p).toBeCloseTo(twoSidedPStudentT(h.z, 7), 9);
  });

  it('a cohort in fewer than 3 games is confounded with those games: nothing is flagged, with a warning', () => {
    const rng = createSimRng(1);
    // A strongly better cohort that lives in ONE game: any "effect" is indistinguishable from that game.
    const A = cohortFromSegments('A', Array.from({ length: 40 }, () => simSegment(rng, 0, 0.15)));
    const B = cohortFromSegments('B', range(1, 25).flatMap((g) => Array.from({ length: 12 }, () => simSegment(rng, g, 0))));
    const { deltaHalos, inference } = computeDeltaInference({ cohortA: A.metrics, cohortB: B.metrics, clustersA: A.clusters, clustersB: B.clusters, isOnOffSplit: true });
    expect(inference.tooFewGames).toBe(true);
    expect(inference.gamesInCohort).toEqual({ a: 1, b: 24 });
    expect(inference.discoveries).toBe(0);
    expect(Object.values(deltaHalos).every((d) => !d.distinguishable)).toBe(true);
    expect(deltaHalos.offRtg.p).toBeLessThan(0.05); // the interval still reports the raw evidence ...
    const ast = QueryASTSchema.parse({ version: 1, subjectPlayerId: 'nikola_jokic' });
    const warnings = buildResultWarnings({ ast, inference, balance: computeBalanceDiagnostics(zeroBalance, zeroBalance) });
    expect(warnings.some((w) => w.includes('fewer than 3 games'))).toBe(true);
    expect(inference.uncorrectedFlagsLikely).toBe(false);
    const k2 = simulateConcentratedNull({ trials: 400, seed: 33, gamesInA: 2 });
    expect(k2.anyFlagRate).toBe(0);
  });

  it('a cohort concentrated in a few games stays near nominal under the null (was 40/22/16% any-flag at 1/2/3 games)', () => {
    const k3 = simulateConcentratedNull({ trials: 700, seed: 31, gamesInA: 3 });
    expect(k3.anyFlagRate, JSON.stringify(k3.zSdByMetric)).toBeLessThanOrEqual(0.1);
    const k12 = simulateConcentratedNull({ trials: 700, seed: 32, gamesInA: 12 });
    expect(k12.anyFlagRate).toBeLessThanOrEqual(0.08);
    expect(k12.worstUnadjustedMissRate).toBeLessThanOrEqual(0.08);
  });
});

describe('pace SE uses one cluster per paired window (finding 3)', () => {
  it('the simulated windows share possessions on ~91% of windows, like the generator', () => {
    const rng = createSimRng(2);
    let same = 0;
    const n = 4000;
    for (let i = 0; i < n; i++) {
      const s = simSegment(rng, 0, 0);
      if (s.off.poss === s.def.poss) same++;
      expect(s.off.dur).toBe(s.def.dur);
    }
    expect(same / n).toBeGreaterThan(0.9);
    expect(same / n).toBeLessThan(0.95);
  });

  it('paired-window clustering has z sd ~1.0 and ~5% miss; independent sides (legacy) are anti-conservative', () => {
    const r = simulatePaceSe({ trials: 1500, seed: 5 });
    expect(r.zSd).toBeGreaterThan(0.93);
    expect(r.zSd).toBeLessThan(1.07);
    expect(r.missRate).toBeLessThan(0.065);
    // The sim must be able to catch the old bug.
    expect(r.zSdLegacy).toBeGreaterThan(1.2);
    expect(r.missRateLegacy).toBeGreaterThan(0.1);
  });
});

describe('statistical gates, tightened (finding 6)', () => {
  it('global null: per-metric miss <= 6.5%, any-flag <= 7%, z sd ~1 (2000 trials)', () => {
    const r = simulateGlobalNullInference({ trials: 2000, seed: 1234 });
    expect(r.worstUnadjustedMissRate, JSON.stringify(r.missByMetric)).toBeLessThanOrEqual(0.065);
    expect(r.anyFlagRate).toBeLessThanOrEqual(0.07);
    for (const [m, sd] of Object.entries(r.zSdByMetric)) {
      expect(sd, m).toBeGreaterThan(0.9);
      expect(sd, m).toBeLessThan(1.12);
    }
  });

  it('correlated offense/defense windows (shared shock) stay calibrated', () => {
    const r = simulateCorrelatedSidesNull({ trials: 2000, seed: 77 });
    expect(r.worstUnadjustedMissRate, JSON.stringify(r.missByMetric)).toBeLessThanOrEqual(0.07);
    expect(r.anyFlagRate).toBeLessThanOrEqual(0.08);
  });

  it('non-null: the 95% delta interval covers the KNOWN true delta (off, def, net, eFG%)', () => {
    const r = simulateDeltaCoverage({ trials: 1500, seed: 9 });
    expect(r.truth.netRtg).toBeCloseTo((r.truth.offRtg ?? Number.NaN) - (r.truth.defRtg ?? Number.NaN), 9);
    for (const [m, c] of Object.entries(r.coverage)) expect(c, `${m} ${JSON.stringify(r.coverage)}`).toBeGreaterThanOrEqual(0.93);
    // A bigger true effect over a longer season is found (power), not just covered.
    const big = simulateDeltaCoverage({ trials: 600, seed: 10, shiftA: 0.06, defShiftA: -0.04, games: 48 });
    expect(big.truth.netRtg).toBeGreaterThan(18);
    expect(big.worstCoverage).toBeGreaterThanOrEqual(0.92);
    expect(big.meanFlagRate.netRtg).toBeGreaterThan(0.3);
  });
});

describe('BH power on a seeded known shift (a never-flag regression must fail)', () => {
  it('flags a real +8/-5 point make-probability shift at a minimum rate (Bonferroni in place of BH measures 41% off / 53% mean)', () => {
    const r = simulateKnownShiftDetection({ trials: 800 });
    expect(r.worstCoverage).toBeGreaterThanOrEqual(0.93);
    expect(r.detection['offRtg'], JSON.stringify(r.detection)).toBeGreaterThanOrEqual(0.5);
    expect(r.meanDetection, JSON.stringify(r.detection)).toBeGreaterThanOrEqual(0.6);
  });
});

describe('multiplicity warning is informative, not constant (finding 7)', () => {
  const ast = QueryASTSchema.parse({ version: 1, subjectPlayerId: 'nikola_jokic' });
  const balance = computeBalanceDiagnostics(zeroBalance, zeroBalance);

  it('fires on a minority of null queries (not on every query) and never when everything significant survives BH', () => {
    const rng0 = createSimRng(404);
    let fired = 0;
    const trials = 300;
    for (let t = 0; t < trials; t++) {
      const a: SimSegment[] = [];
      const b: SimSegment[] = [];
      for (let g = 0; g < 24; g++) for (let i = 0; i < 12; i++) (rng0() < 0.4 ? a : b).push(simSegment(rng0, g, 0));
      const A = cohortFromSegments('A', a);
      const B = cohortFromSegments('B', b);
      const { inference } = computeDeltaInference({ cohortA: A.metrics, cohortB: B.metrics, clustersA: A.clusters, clustersB: B.clusters, isOnOffSplit: true });
      if (inference.uncorrectedFlagsLikely) fired++;
    }
    expect(fired / trials).toBeLessThan(0.3);
    const rng = createSimRng(77);
    const base: SimSegment[] = [];
    const better: SimSegment[] = [];
    for (let g = 0; g < 30; g++) {
      for (let i = 0; i < 20; i++) base.push(simSegment(rng, g, 0));
      for (let i = 0; i < 20; i++) better.push(simSegment(rng, g, 0.08));
    }
    const A = cohortFromSegments('A', better);
    const B = cohortFromSegments('B', base);
    const { inference } = computeDeltaInference({ cohortA: A.metrics, cohortB: B.metrics, clustersA: A.clusters, clustersB: B.clusters, isOnOffSplit: false });
    expect(inference.discoveries).toBeGreaterThan(0);
    expect(inference.uncorrectedFlagsLikely).toBe(false);
    expect(buildResultWarnings({ ast, inference, balance }).some((w) => w.includes('Benjamini-Hochberg'))).toBe(false);
  });

  it('fires when BH removes an individually-significant delta', () => {
    // Hand-built: one strong delta and one that is p < 0.05 raw but does not survive BH across the family.
    const rng = createSimRng(6);
    let found = false;
    for (let attempt = 0; attempt < 400 && !found; attempt++) {
      const a: SimSegment[] = [];
      const b: SimSegment[] = [];
      for (let g = 0; g < 24; g++) for (let i = 0; i < 12; i++) (rng() < 0.4 ? a : b).push(simSegment(rng, g, 0));
      const A = cohortFromSegments('A', a);
      const B = cohortFromSegments('B', b);
      const { inference } = computeDeltaInference({ cohortA: A.metrics, cohortB: B.metrics, clustersA: A.clusters, clustersB: B.clusters, isOnOffSplit: true });
      if (inference.uncorrectedDiscoveries > inference.discoveries) {
        found = true;
        expect(inference.uncorrectedFlagsLikely).toBe(true);
        expect(buildResultWarnings({ ast, inference, balance }).some((w) => w.includes('survive Benjamini-Hochberg'))).toBe(true);
      }
    }
    expect(found).toBe(true);
  });

  it('warns that the fingerprint baseline is unfiltered whole-season when the query filters', () => {
    const { inference } = computeDeltaInference({ ...(() => { const s = [simSegment(createSimRng(1), 0, 0)]; const c = cohortFromSegments('A', s); return { cohortA: c.metrics, cohortB: c.metrics }; })(), isOnOffSplit: true });
    const filtered = QueryASTSchema.parse({ version: 1, subjectPlayerId: 'nikola_jokic', filter: { type: 'context', flag: 'clutch', value: true } });
    const emptyGroup = QueryASTSchema.parse({ version: 1, subjectPlayerId: 'nikola_jokic', filter: { type: 'group', op: 'AND', children: [] } });
    expect(buildResultWarnings({ ast: filtered, inference, balance }).some((w) => w.includes('unfiltered whole-season league baseline'))).toBe(true);
    expect(buildResultWarnings({ ast: emptyGroup, inference, balance }).some((w) => w.includes('unfiltered whole-season'))).toBe(false);
    expect(buildResultWarnings({ ast, inference, balance }).some((w) => w.includes('unfiltered whole-season'))).toBe(false);
  });

  it('labels a mixed pair of SE methods with the weaker one', () => {
    const rng = createSimRng(8);
    const segs = Array.from({ length: 40 }, (_, i) => simSegment(rng, i % 10, 0));
    const A = cohortFromSegments('A', segs);
    const B = cohortFromSegments('B', segs);
    // rimFreq: both cohorts use pure Wilson with `binomial`; force a mixed pair via a stint-ratio B.
    const mixed = { ...B.metrics, halos: { ...B.metrics.halos, rimFreq: { ...B.metrics.halos['rimFreq']!, seMethod: 'stint_ratio' as const } } };
    const { deltaHalos } = computeDeltaInference({ cohortA: A.metrics, cohortB: mixed, clustersA: A.clusters, clustersB: B.clusters, isOnOffSplit: true });
    expect(A.metrics.halos['rimFreq']!.seMethod).toBe('binomial');
    expect(deltaHalos.rimFreq.seMethod).toBe('binomial');
  });
});

describe('Outlier Fingerprint: expected metrics and unidentified spread (finding 5)', () => {
  const league = (xSpread: number): PlayerLeagueBaseline[] =>
    Array.from({ length: 24 }, (_, i) => ({
      playerId: `p${i}`,
      metrics: { ...metricsAt(0.3), xNetRtg: (i - 12) * xSpread, xOffRtg: 110 + (i - 12) * xSpread, xDefRtg: 110 - (i - 12) * xSpread },
      sample: { possessions: 4000, fga: 3000, shots: 600 },
    }));

  it('expected-rating SEs are small (46/65 per sqrt(poss)), not the full 112/158', () => {
    expect(fingerprintMetricSe('xOffRtg', 110, { possessions: 2500, fga: 0, shots: 0 })).toBeCloseTo(0.92, 9); // 46 / sqrt(2500)
    expect(fingerprintMetricSe('xNetRtg', 3, { possessions: 2500, fga: 0, shots: 0 })).toBeCloseTo(1.3, 9); // 65 / 50
    expect(fingerprintMetricSe('offRtg', 110, { possessions: 2500, fga: 0, shots: 0 })).toBeCloseTo(2.24, 9); // 112 / 50
    expect(fingerprintMetricSe('pace', 99, { possessions: 2500, fga: 0, shots: 0 })).toBeCloseTo(0.36, 9); // 18 / 50
  });

  it('SE constants are pinned to literal values (a changed constant must be a reviewed, calibrated change)', () => {
    // These were MEASURED on the generator's stints (see `simulateXRatingSeCalibration`, asserted in the engine tests and
    // `pnpm eval`). Editing one without re-measuring must fail here, not slip through a test that imports the constant.
    expect(RATING_SIGMA).toBe(112);
    expect(NET_RATING_SIGMA).toBe(158);
    expect(X_RATING_SIGMA).toBe(46);
    expect(X_NET_RATING_SIGMA).toBe(65);
    expect(PACE_SIGMA_PER_SQRT_POSS).toBe(18);
    // X_NET is sqrt(2) * X (independent off/def sides) rounded to an integer: 65.05 -> 65, 158.39 -> 158. Kept as literals
    // (not derived) so displayed SEs stay byte-stable; this guard keeps them consistent with the sqrt(2) relationship.
    expect(Math.abs(X_NET_RATING_SIGMA - Math.SQRT2 * X_RATING_SIGMA)).toBeLessThan(0.5);
    expect(Math.abs(NET_RATING_SIGMA - Math.SQRT2 * RATING_SIGMA)).toBeLessThan(0.5);
  });

  it('a real extreme in an expected rating is NOT flattened to P50 any more', () => {
    const A = { ...metricsAt(0.3), xNetRtg: 4.2, xOffRtg: 114.2, xDefRtg: 105.8 };
    const B = { ...metricsAt(0.3), xNetRtg: 0, xOffRtg: 110, xDefRtg: 110 };
    const fp = computeOutlierFingerprint(A, B, league(0.35), {
      sampleA: { possessions: 2500, fga: 1900, shots: 400 },
      sampleB: { possessions: 2500, fga: 1900, shots: 400 },
    });
    const x = fp.items.find((i) => i.metricId === 'xNetRtg')!;
    expect(x.shrinkage).toBe('eb');
    expect(x.shrunkPercentileA).toBeGreaterThanOrEqual(85);
    expect(x.tier).toBe('extreme_high');
    expect(x.shrunkPercentileA).toBeGreaterThan(x.shrunkPercentileB);
    const xDef = fp.items.find((i) => i.metricId === 'xDefRtg')!;
    expect(xDef.shrunkPercentileA).toBeGreaterThanOrEqual(85); // lower DefRtg is better
  });

  it('flags tau^2 as not identifiable and falls back to the raw rank (extremes capped), with a caveat', () => {
    // Observed league spread is purely sampling noise for a tiny-possession league -> tau^2 unidentified.
    const noisy: PlayerLeagueBaseline[] = Array.from({ length: 24 }, (_, i) => ({
      playerId: `p${i}`,
      metrics: { ...metricsAt(0.3), offRtg: 108 + (i - 12) * 0.01 },
      sample: { possessions: 500, fga: 400, shots: 100 },
    }));
    const A = { ...metricsAt(0.3), offRtg: 112 };
    const fp = computeOutlierFingerprint(A, A, noisy, {
      sampleA: { possessions: 2000, fga: 1500, shots: 300 },
      sampleB: { possessions: 2000, fga: 1500, shots: 300 },
    });
    const off = fp.items.find((i) => i.metricId === 'offRtg')!;
    expect(off.shrinkage).toBe('raw_tau_unidentified');
    expect(off.shrunkPercentileA).toBe(off.percentileA);
    expect(off.tier).not.toBe('extreme_high');
    expect(off.suppressed).toBe(true);
    expect(fp.caveat).toContain('not distinguishable from sampling noise');
  });

  it('uses the n - 1 sample variance for the league spread', () => {
    // With 2 players at 0 and 2 the n-1 variance is 2 (not 1): z = b * (value - mean) / sqrt(tau2) changes accordingly.
    const two: PlayerLeagueBaseline[] = [0, 2].map((v, i) => ({ playerId: `q${i}`, metrics: { ...metricsAt(0.3), pace: 98 + v }, sample: { possessions: 1e9, fga: 1e9, shots: 1e9 } }));
    const fp = computeOutlierFingerprint({ ...metricsAt(0.3), pace: 101 }, { ...metricsAt(0.3), pace: 99 }, two, { sampleA: { possessions: 1e9, fga: 1e9, shots: 1e9 } });
    const pace = fp.items.find((i) => i.metricId === 'pace')!;
    // mean 99, sample sd sqrt(2): z = 2 / 1.414 = 1.41 -> P92.
    expect(pace.shrunkPercentileA).toBe(Math.round(normalCdf(2 / Math.SQRT2) * 100));
  });
});

describe('Delta Court: EB toward the league zone PPS and a correctly-sized family (finding 9)', () => {
  const zone = (zoneId: string, attempts: number, makes: number, isThree = false): ZoneRawAggregate => ({
    zoneId,
    attempts,
    makes,
    points: makes * (isThree ? 3 : 2),
    expectedPoints: attempts * 0.5 * (isThree ? 3 : 2),
    isThree,
  });

  it('shrinks each cohort toward the LEAGUE zone PPS, not toward a mean that contains both cohorts', () => {
    const a = [zone('rim', 40, 36)]; // 1.8 PPS on 40 shots
    const b = [zone('rim', 400, 240)]; // 1.2 PPS on 400 shots
    const league = { rim: 1.3 };
    const withLeague = computeDeltaCourtData({ plugin: NBAPlugin, cohortAZones: a, cohortBZones: b, centroidA: null, centroidB: null, leagueZonePps: league });
    const pooled = computeDeltaCourtData({ plugin: NBAPlugin, cohortAZones: a, cohortBZones: b, centroidA: null, centroidB: null });
    const rim = withLeague.zones.find((z) => z.zoneId === 'rim')!;
    const K = withLeague.significance.ppsShrinkK;
    const expected = (72 + K * 1.3) / (40 + K) - (480 + K * 1.3) / (400 + K);
    expect(rim.ppsDeltaShrunk).toBeCloseTo(expected, 9);
    expect(withLeague.significance.ppsShrinkTarget).toBe('league');
    expect(pooled.significance.ppsShrinkTarget).toBe('pooled_cohorts');
    expect(pooled.zones.find((z) => z.zoneId === 'rim')!.ppsDeltaShrunk).not.toBeCloseTo(expected, 3);
    // The significance test is on the UNSHRUNK delta and is identical with or without a prior.
    expect(rim.ppsZ).toBe(pooled.zones.find((z) => z.zoneId === 'rim')!.ppsZ);
    expect(rim.ppsDelta).toBeCloseTo(0.6, 9);
  });

  it('sizes the Bonferroni family as share tests + PPS tests (2 x tested zones)', () => {
    const a = [zone('rim', 100, 60), zone('paint', 60, 25), zone('atb_3', 90, 30, true)];
    const b = [zone('rim', 120, 70), zone('paint', 70, 30), zone('atb_3', 100, 36, true)];
    const court = computeDeltaCourtData({ plugin: NBAPlugin, cohortAZones: a, cohortBZones: b, centroidA: null, centroidB: null });
    expect(court.significance.zonesTested).toBe(3);
    expect(court.significance.familySize).toBe(6);
    expect(court.significance.alphaPerZone).toBeCloseTo(0.05 / 6, 12);
    expect(court.significance.zCrit).toBeCloseTo(zCritical(0.05 / 6), 9);
  });
});

describe('chemistry edges: BH flag, exploratory label, no NaN (finding 8)', () => {
  it('flags the strongly positive pair, leaves noise and low-sample edges unflagged, labels everything exploratory', () => {
    const players = ['a', 'b', 'c', 'd'].map((id, i) => ({
      id, sport: 'nba' as const, name: id, shortName: id, teamId: 't', position: 'G', jersey: i, aliases: [], archetype: 'x',
    }));
    const ast = QueryASTSchema.parse({ version: 1, subjectPlayerId: 'a' });
    const g = computeChemistryGraphData({
      ast,
      team: { id: 't', sport: 'nba', abbr: 'T', name: 'T', city: 'T', primaryColor: '#000000', secondaryColor: '#ffffff' },
      teamPlayers: players,
      teamBaseline: { offPoss: 4000, offPts: 4400, defPoss: 4000, defPts: 4400 },
      nodeStats: [],
      edgeStats: [
        // 1500 shared poss, +15 off / -15 def: strongly positive.
        { playerA: 'a', playerB: 'b', offPoss: 1500, offPts: 1800, defPoss: 1500, defPts: 1350 },
        // ordinary
        { playerA: 'a', playerB: 'c', offPoss: 1500, offPts: 1655, defPoss: 1500, defPts: 1645 },
        // tiny sample, huge delta: must not be flagged
        { playerA: 'b', playerB: 'd', offPoss: 40, offPts: 60, defPoss: 40, defPts: 20 },
        // no defensive possessions: untestable
        { playerA: 'c', playerB: 'd', offPoss: 300, offPts: 330, defPoss: 0, defPts: 0 },
      ],
      queryTimeMs: 0,
      footnote: '',
    });
    const edge = (x: string, y: string) => g.edges.find((e) => e.source === x && e.target === y)!;
    expect(edge('a', 'b').distinguishable).toBe(true);
    expect(edge('a', 'c').distinguishable).toBe(false);
    expect(edge('b', 'd').lowSample).toBe(true);
    expect(edge('b', 'd').distinguishable).toBe(false);
    expect(edge('c', 'd').netRtgDelta).toBeNull();
    expect(edge('c', 'd').netRtgDeltaSE).toBeNull();
    expect(edge('c', 'd').distinguishable).toBe(false);
    for (const e of g.edges) {
      expect(e.exploratory).toBe(true);
      expect(e.seMethod).toBe('constant_sigma');
      if (e.netRtgDelta !== null) expect(Number.isFinite(e.netRtgDeltaSE!)).toBe(true);
    }
    expect(g.inference).toMatchObject({ method: 'benjamini-hochberg', familySize: 2, discoveries: 1, exploratory: true });
    // Existing fields are unchanged.
    expect(edge('a', 'b').netRtgDeltaSE).toBeCloseTo(112 * Math.sqrt(1 / 1500 + 1 / 1500 + 1 / 2500 + 1 / 2500), 9);
  });
});
