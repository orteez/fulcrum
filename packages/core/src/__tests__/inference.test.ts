import { describe, expect, it } from 'vitest';
import {
  benjaminiHochberg,
  buildResultWarnings,
  classifyDeltaReliability,
  clusteredDeltaSE,
  clusteredRatingSE,
  cohortFromSegments,
  computeBalanceDiagnostics,
  computeDeltaCourtData,
  computeDeltaInference,
  computeOutlierFingerprint,
  createSimRng,
  FINGERPRINT_METRICS,
  NBAPlugin,
  normalCdf,
  normalQuantile,
  QueryASTSchema,
  ratioSumsFromPairs,
  ratioVariance,
  scoreConditioningTerms,
  simSegment,
  simulateClusterCoverage,
  simulateDeltaCourtNull,
  simulateDeltaCourtPower,
  simulateGlobalNullInference,
  simulateTsCoverage,
  simulateWilsonCoverage,
  twoSidedP,
  wilsonInterval,
  type FingerprintMetricId,
  type PlayerLeagueBaseline,
  type SimSegment,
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
    expect(warnings.some((w) => w.includes('8 deltas shown at once'))).toBe(true);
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
