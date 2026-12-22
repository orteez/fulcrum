/**
 * Deterministic Monte-Carlo self-checks for the inference layer (ADR-0019). Each function returns
 * rates; unit tests and `pnpm eval` assert thresholds on them. They exercise the real transforms
 * (`computeDeltaCourtData`, `buildCohortMetrics`, `computeDeltaInference`), not re-implementations.
 */
import { regulationDurationSec } from '../plugins/sport-plugin.js';
import { NBAPlugin } from './plugin.js';
import { computeDeltaCourtData, computeShiftVectors, type ZoneRawAggregate } from '../transforms/delta-court.js';
import { computeDeltaInference } from '../transforms/delta-inference.js';
import {
  buildCohortMetrics,
  clusteredRatingSE,
  computeConfidenceHalo,
  type GameClusterRow,
  type RawTeamTotals,
} from '../transforms/split-card.js';
import { X_NET_RATING_SIGMA, X_RATING_SIGMA } from '../transforms/split-card.js';
import { ratioSumsFromPairs, ratioVariance, Z_95 } from '../stats/inference.js';
import { estimateSigmas, type CalibrationStint } from '../stats/calibration.js';

export function createSimRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}

/* ------------------------------ Delta Court ------------------------------ */

const ZONE_IDS = ['rim', 'paint', 'mid_left', 'mid_right', 'corner_3_left', 'corner_3_right', 'atb_3'] as const;
export const SIM_ZONE_P = [0.28, 0.12, 0.07, 0.07, 0.06, 0.06, 0.34] as const;
const ZONE_MAKE = [0.66, 0.45, 0.42, 0.42, 0.38, 0.38, 0.36] as const;

function sampleZone(probs: readonly number[], rng: () => number): number {
  let r = rng();
  for (let i = 0; i < probs.length; i++) {
    r -= probs[i]!;
    if (r <= 0) return i;
  }
  return probs.length - 1;
}

function simZoneAggregates(n: number, probs: readonly number[], rng: () => number): ZoneRawAggregate[] {
  const att = new Array<number>(ZONE_IDS.length).fill(0);
  const mk = new Array<number>(ZONE_IDS.length).fill(0);
  for (let i = 0; i < n; i++) {
    const z = sampleZone(probs, rng);
    att[z]!++;
    if (rng() < ZONE_MAKE[z]!) mk[z]!++;
  }
  return ZONE_IDS.map((zoneId, zi) => {
    const isThree = NBAPlugin.getZoneById(zoneId)?.isThree ?? false;
    return {
      zoneId,
      attempts: att[zi]!,
      makes: mk[zi]!,
      points: mk[zi]! * (isThree ? 3 : 2),
      expectedPoints: att[zi]! * ZONE_MAKE[zi]! * (isThree ? 3 : 2),
      isThree,
    };
  }).filter((z) => z.attempts > 0);
}

function courtTrial(rng: () => number, nA: number, nB: number, probsB: readonly number[] = SIM_ZONE_P) {
  return computeDeltaCourtData({
    plugin: NBAPlugin,
    cohortAZones: simZoneAggregates(nA, SIM_ZONE_P, rng),
    cohortBZones: simZoneAggregates(nB, probsB, rng),
    centroidA: null,
    centroidB: null,
  });
}

/** Both cohorts drawn from ONE shot-diet distribution: any vector / emphasised zone is a false alarm. */
export function simulateDeltaCourtNull(opts: { trials: number; seed: number; nA?: number; nB?: number }) {
  const rng = createSimRng(opts.seed);
  let gated = 0;
  let legacy = 0;
  let emphasis = 0;
  for (let i = 0; i < opts.trials; i++) {
    const data = courtTrial(rng, opts.nA ?? 200, opts.nB ?? 300);
    if (data.shiftVectors.length > 0) gated++;
    // The pre-ADR-0019 rule: fixed 0.018 cutoff, every zone treated as significant.
    if (computeShiftVectors(data.zones.map((z) => ({ ...z, freqSignificant: true }))).length > 0) legacy++;
    if (data.zones.some((z) => z.freqSignificant)) emphasis++;
  }
  return { trials: opts.trials, gatedRate: gated / opts.trials, legacyRate: legacy / opts.trials, emphasisRate: emphasis / opts.trials };
}

/** Cohort B has +10pp rim share: the gate must still fire (power). */
export function simulateDeltaCourtPower(opts: { trials: number; seed: number; n?: number }) {
  const rng = createSimRng(opts.seed);
  const shifted = [0.38, 0.1, 0.05, 0.05, 0.05, 0.05, 0.32];
  let hits = 0;
  for (let i = 0; i < opts.trials; i++) {
    const data = courtTrial(rng, opts.n ?? 800, opts.n ?? 800, shifted);
    if (data.shiftVectors.some((v) => v.fromZoneId === 'rim' || v.toZoneId === 'rim')) hits++;
  }
  return { trials: opts.trials, powerRate: hits / opts.trials };
}

/* ------------------------------ interval coverage ------------------------------ */

/** TS%-style non-binomial outcomes (3-pointers weigh 1.5): empirical-variance Wilson vs legacy binomial Wald. */
export function simulateTsCoverage(opts: { trials: number; seed: number; nStints?: number }) {
  const rng = createSimRng(opts.seed);
  const truth = (0.38 * 3 * 0.36 + 0.62 * 2 * 0.52) / 2;
  const nStints = opts.nStints ?? 60;
  let covNew = 0;
  let covOld = 0;
  let inBounds = true;
  for (let t = 0; t < opts.trials; t++) {
    const pairs: Array<{ y: number; x: number }> = [];
    let pts = 0;
    let fga = 0;
    for (let s = 0; s < nStints; s++) {
      const k = 3 + Math.floor(rng() * 7);
      let y = 0;
      for (let j = 0; j < k; j++) {
        const three = rng() < 0.38;
        if (rng() < (three ? 0.36 : 0.52)) y += three ? 3 : 2;
      }
      pairs.push({ y, x: 2 * k });
      pts += y;
      fga += k;
    }
    const se = Math.sqrt(ratioVariance(ratioSumsFromPairs(pairs))!);
    const est = pts / (2 * fga);
    const h = computeConfidenceHalo(est, null, fga, 'percent', { se, seMethod: 'stint_ratio' });
    if (h.ciLow <= truth && truth <= h.ciHigh) covNew++;
    if (h.ciLow < 0 || h.ciHigh > 1) inBounds = false;
    const half = 1.96 * Math.sqrt((est * (1 - est)) / fga);
    if (est - half <= truth && truth <= est + half) covOld++;
  }
  return { trials: opts.trials, coverageNew: covNew / opts.trials, coverageLegacy: covOld / opts.trials, inBounds };
}

/** Pure-binomial Wilson coverage at awkward (p, n); returns the worst case. */
export function simulateWilsonCoverage(opts: { trials: number; seed: number }) {
  const rng = createSimRng(opts.seed);
  let worst = 1;
  for (const [p, n] of [[0.05, 60], [0.5, 25], [0.9, 40]] as const) {
    let covered = 0;
    for (let t = 0; t < opts.trials; t++) {
      let x = 0;
      for (let i = 0; i < n; i++) if (rng() < p) x++;
      const h = computeConfidenceHalo(x / n, null, n, 'percent');
      if (h.ciLow <= p && p <= h.ciHigh) covered++;
    }
    worst = Math.min(worst, covered / opts.trials);
  }
  return { trials: opts.trials, worstCoverage: worst };
}

/** Games share a random effect: game-clustered SE vs the constant-sigma SE (design effect > 1). */
export function simulateClusterCoverage(opts: { trials: number; seed: number; games?: number }) {
  const rng = createSimRng(opts.seed);
  const games = opts.games ?? 30;
  const possPerGame = 70;
  const ests: number[] = [];
  const ses: Array<[number, number]> = [];
  for (let t = 0; t < opts.trials; t++) {
    const rows: GameClusterRow[] = [];
    let pts = 0;
    let poss = 0;
    for (let g = 0; g < games; g++) {
      const effect = 0.15 * gaussian(rng);
      let gp = 0;
      for (let i = 0; i < possPerGame; i++) {
        const r = rng();
        const p = Math.max(0.05, 0.45 + effect * 0.5);
        gp += r < 0.125 ? 0 : r < 0.125 + p * 0.6 ? 2 : r < 0.125 + p * 0.6 + 0.07 ? 3 : 0;
      }
      rows.push({ gameId: `g${g}`, offPts: gp, offPoss: possPerGame, defPts: gp, defPoss: possPerGame });
      pts += gp;
      poss += possPerGame;
    }
    ests.push((100 * pts) / poss);
    ses.push([clusteredRatingSE(rows, 'off')!, 112 / Math.sqrt(poss)]);
  }
  const truth = ests.reduce((a, b) => a + b, 0) / ests.length;
  let cCluster = 0;
  let cConst = 0;
  for (let t = 0; t < ests.length; t++) {
    if (Math.abs(ests[t]! - truth) <= 1.96 * ses[t]![0]) cCluster++;
    if (Math.abs(ests[t]! - truth) <= 1.96 * ses[t]![1]) cConst++;
  }
  return { trials: opts.trials, clusterCoverage: cCluster / opts.trials, constantCoverage: cConst / opts.trials };
}

/* ------------------------------ A - B deltas ------------------------------ */

export interface SimSegment {
  game: number;
  off: { poss: number; dur: number; fga: number; fgm: number; fg3a: number; fg3m: number; fta: number; ftm: number; points: number; rim: number };
  def: { poss: number; dur: number; points: number };
}

/** Probability that the defensive stint of a window has the SAME possession count as the offensive one (the generator: ~91%). */
export const SIM_SAME_POSSESSIONS_P = 0.91;

export interface SimSegmentOptions {
  /** Make-probability shift on the defensive side (default: same as `shift`). */
  defShift?: number;
  /** SD of a window-level shooting shock shared by BOTH sides of the window (correlated offense/defense). */
  windowShock?: number;
}

/**
 * One paired offense/defense window. The defensive stint shares the window's duration and (like the real
 * generator, 91% of the time) its possession count, so the two sides are NOT independent clusters.
 */
export function simSegment(rng: () => number, game: number, shift: number, options: SimSegmentOptions = {}): SimSegment {
  const offPoss = 2 + Math.floor(rng() * 3);
  const defPoss = rng() < SIM_SAME_POSSESSIONS_P ? offPoss : 2 + Math.floor(rng() * 3);
  const dur = 70 + rng() * 25;
  const shock = options.windowShock ? options.windowShock * gaussian(rng) : 0;
  const side = (poss: number, sideShift: number) => {
    let fga = 0, fgm = 0, fg3a = 0, fg3m = 0, fta = 0, ftm = 0, points = 0, rim = 0;
    for (let i = 0; i < poss; i++) {
      const r = rng();
      if (r < 0.125) continue;
      if (r < 0.24) {
        fta += 2;
        for (let k = 0; k < 2; k++) if (rng() < 0.8) { ftm++; points++; }
        continue;
      }
      const three = rng() < 0.38;
      const made = rng() < (three ? 0.36 : 0.52) + sideShift + shock;
      fga++;
      if (three) fg3a++;
      else if (rng() < 0.4) rim++;
      if (made) {
        fgm++;
        if (three) fg3m++;
        points += three ? 3 : 2;
      }
    }
    return { fga, fgm, fg3a, fg3m, fta, ftm, points, rim };
  };
  const o = side(offPoss, shift);
  const d = side(defPoss, options.defShift ?? shift);
  return { game, off: { poss: offPoss, dur, ...o }, def: { poss: defPoss, dur, points: d.points } };
}

export function cohortFromSegments(label: string, segs: readonly SimSegment[]) {
  const sum = (f: (s: SimSegment) => number) => segs.reduce((a, s) => a + f(s), 0);
  const off: RawTeamTotals = {
    possessions: sum((s) => s.off.poss), durationSec: sum((s) => s.off.dur), points: sum((s) => s.off.points),
    expectedPoints: sum((s) => s.off.points), fga: sum((s) => s.off.fga), fgm: sum((s) => s.off.fgm),
    fg3a: sum((s) => s.off.fg3a), fg3m: sum((s) => s.off.fg3m), fta: sum((s) => s.off.fta), ftm: sum((s) => s.off.ftm), tov: 0, oreb: 0,
  };
  const def: RawTeamTotals = { ...off, possessions: sum((s) => s.def.poss), durationSec: sum((s) => s.def.dur), points: sum((s) => s.def.points), expectedPoints: sum((s) => s.def.points), fga: 0, fgm: 0, fg3a: 0, fg3m: 0, fta: 0, ftm: 0 };
  const byGame = new Map<number, GameClusterRow>();
  for (const s of segs) {
    const r = byGame.get(s.game) ?? { gameId: `g${s.game}`, offPts: 0, offPoss: 0, defPts: 0, defPoss: 0 };
    r.offPts += s.off.points; r.offPoss += s.off.poss; r.defPts += s.def.points; r.defPoss += s.def.poss;
    byGame.set(s.game, r);
  }
  const clusters = [...byGame.values()];
  const metrics = buildCohortMetrics({
    label,
    regulationSec: regulationDurationSec(NBAPlugin),
    off,
    def,
    subjectRimAttempts: sum((s) => s.off.rim),
    subjectTotalAttempts: sum((s) => s.off.fga),
    variance: {
      ts: ratioSumsFromPairs(segs.map((s) => ({ y: s.off.points, x: 2 * (s.off.fga + 0.44 * s.off.fta) }))),
      efg: ratioSumsFromPairs(segs.map((s) => ({ y: s.off.fgm + 0.5 * s.off.fg3m, x: s.off.fga }))),
      three: ratioSumsFromPairs(segs.map((s) => ({ y: s.off.fg3a, x: s.off.fga }))),
      // ONE cluster per paired window (off + def possessions over off + def seconds): the two sides of a
      // window share duration and usually possessions, so they are not independent clusters.
      pace: ratioSumsFromPairs(segs.map((s) => ({ y: s.off.poss + s.def.poss, x: s.off.dur + s.def.dur }))),
      gameClusters: clusters,
    },
  });
  return { metrics, clusters };
}

/** The legacy pace aggregation (offense and defense stints as separate, independent clusters), kept to prove the sim catches it. */
export function paceVarianceIndependentSides(segs: readonly SimSegment[]) {
  return ratioSumsFromPairs([
    ...segs.map((s) => ({ y: s.off.poss, x: s.off.dur })),
    ...segs.map((s) => ({ y: s.def.poss, x: s.def.dur })),
  ]);
}

export interface SimPopulationOptions {
  games?: number;
  segmentsPerGame?: number;
  /** SD of the game-level shooting shock shared by every segment of a game. */
  gameShock?: number;
  windowShock?: number;
  /** Cohort-A make-probability shift relative to B (offense). */
  shiftA?: number;
  shiftB?: number;
  defShiftA?: number;
  defShiftB?: number;
}

/**
 * Segments for one trial. `assign(game, rng)` returns 'a' | 'b' per segment; the default is an iid 40/60 split.
 */
function simPopulation(
  rng: () => number,
  o: SimPopulationOptions,
  assign: (game: number, rng: () => number) => 'a' | 'b',
): { a: SimSegment[]; b: SimSegment[] } {
  const games = o.games ?? 24;
  const per = o.segmentsPerGame ?? 12;
  const a: SimSegment[] = [];
  const b: SimSegment[] = [];
  for (let g = 0; g < games; g++) {
    const gameShift = (o.gameShock ?? 0.02) * gaussian(rng);
    for (let i = 0; i < per; i++) {
      const cohort = assign(g, rng);
      const shift = gameShift + (cohort === 'a' ? o.shiftA ?? 0 : o.shiftB ?? 0);
      const defShift = gameShift + (cohort === 'a' ? o.defShiftA ?? o.shiftA ?? 0 : o.defShiftB ?? o.shiftB ?? 0);
      (cohort === 'a' ? a : b).push(simSegment(rng, g, shift, { defShift, windowShock: o.windowShock }));
    }
  }
  return { a, b };
}

function inferenceFor(a: SimSegment[], b: SimSegment[]) {
  const A = cohortFromSegments('A', a);
  const B = cohortFromSegments('B', b);
  return computeDeltaInference({
    cohortA: A.metrics,
    cohortB: B.metrics,
    clustersA: A.clusters,
    clustersB: B.clusters,
    isOnOffSplit: true,
  });
}

export interface NullSimResult {
  trials: number;
  anyFlagRate: number;
  /** Worst per-metric rate at which the unadjusted 95% interval excludes 0 (nominal 5%). */
  worstUnadjustedMissRate: number;
  missByMetric: Record<string, number>;
  /** SD of the z statistic per metric (1.0 when SEs are right). */
  zSdByMetric: Record<string, number>;
}

function runNull(
  opts: { trials: number; seed: number },
  population: SimPopulationOptions,
  assign: (game: number, rng: () => number) => 'a' | 'b',
): NullSimResult {
  const rng = createSimRng(opts.seed);
  let anyFlag = 0;
  const miss: Record<string, number> = {};
  const zz: Record<string, number> = {};
  for (let t = 0; t < opts.trials; t++) {
    const { a, b } = simPopulation(rng, population, assign);
    const { deltaHalos } = inferenceFor(a, b);
    if (Object.values(deltaHalos).some((d) => d.distinguishable)) anyFlag++;
    for (const d of Object.values(deltaHalos)) {
      if (d.ciLow > 0 || d.ciHigh < 0) miss[d.metric] = (miss[d.metric] ?? 0) + 1;
      zz[d.metric] = (zz[d.metric] ?? 0) + d.z * d.z;
    }
  }
  const zSdByMetric: Record<string, number> = {};
  for (const [k, v] of Object.entries(zz)) zSdByMetric[k] = Math.sqrt(v / opts.trials);
  const worstMiss = Math.max(0, ...Object.values(miss)) / opts.trials;
  return { trials: opts.trials, anyFlagRate: anyFlag / opts.trials, worstUnadjustedMissRate: worstMiss, missByMetric: miss, zSdByMetric };
}

const iidSplit = (_g: number, rng: () => number): 'a' | 'b' => (rng() < 0.4 ? 'a' : 'b');

/**
 * Global null: one population randomly split 40/60 into A/B (with shared game-level shooting shocks, and
 * paired offense/defense windows that share possessions). Returns P(any BH flag) and, per metric, how often
 * the unadjusted 95% delta interval excludes 0 and the SD of its z statistic.
 */
export function simulateGlobalNullInference(opts: { trials: number; seed: number }): NullSimResult {
  return runNull(opts, {}, iidSplit);
}

/**
 * Concentrated cohort: cohort A plays in only `gamesInA` games (B in all the others), the way "with X" can
 * sit in a handful of games. Under the null there is no cohort effect at all. With fewer than
 * `MIN_CLUSTER_GAMES` games in a cohort the SE must fall back to the (wider-than-clustered) constant sigma.
 */
export function simulateConcentratedNull(opts: { trials: number; seed: number; gamesInA: number; games?: number }): NullSimResult {
  return runNull(opts, { games: opts.games ?? 24 }, (g) => (g < opts.gamesInA ? 'a' : 'b'));
}

/** Offense and defense of each window share a window-level shock (positively correlated sides) on top of game shocks. */
export function simulateCorrelatedSidesNull(opts: { trials: number; seed: number }): NullSimResult {
  return runNull(opts, { windowShock: 0.05 }, iidSplit);
}

/**
 * Truth for the generator-free simulation: expected points per possession is linear in the make-probability
 * shift (`d/ds = 0.76 * (3*0.38 + 2*0.62)`), and eFG% in `0.38*1.5 + 0.62`.
 */
export const SIM_RATING_SLOPE = 100 * 0.76 * (3 * 0.38 + 2 * 0.62);
export const SIM_EFG_SLOPE = 0.38 * 1.5 + 0.62;

/**
 * Non-null coverage: cohort A truly shoots `shiftA` better on offense and `defShiftA` worse allowed on
 * defense than B. The 95% delta interval must cover the KNOWN true delta (offRtg, defRtg, netRtg, eFG%).
 */
export function simulateDeltaCoverage(opts: {
  trials: number;
  seed: number;
  shiftA?: number;
  defShiftA?: number;
  games?: number;
}): { trials: number; coverage: Record<string, number>; truth: Record<string, number>; worstCoverage: number; meanFlagRate: Record<string, number> } {
  const shiftA = opts.shiftA ?? 0.03;
  const defShiftA = opts.defShiftA ?? -0.02;
  const truth: Record<string, number> = {
    offRtg: SIM_RATING_SLOPE * shiftA,
    defRtg: SIM_RATING_SLOPE * defShiftA,
    netRtg: SIM_RATING_SLOPE * (shiftA - defShiftA),
    efgPct: SIM_EFG_SLOPE * shiftA,
  };
  const rng = createSimRng(opts.seed);
  const covered: Record<string, number> = {};
  const flagged: Record<string, number> = {};
  for (let t = 0; t < opts.trials; t++) {
    const { a, b } = simPopulation(rng, { games: opts.games, shiftA, defShiftA, shiftB: 0, defShiftB: 0 }, iidSplit);
    const { deltaHalos } = inferenceFor(a, b);
    for (const [metric, tv] of Object.entries(truth)) {
      const h = deltaHalos[metric as keyof typeof deltaHalos];
      if (h.ciLow <= tv && tv <= h.ciHigh) covered[metric] = (covered[metric] ?? 0) + 1;
      if (h.distinguishable) flagged[metric] = (flagged[metric] ?? 0) + 1;
    }
  }
  const coverage: Record<string, number> = {};
  const meanFlagRate: Record<string, number> = {};
  for (const metric of Object.keys(truth)) {
    coverage[metric] = (covered[metric] ?? 0) / opts.trials;
    meanFlagRate[metric] = (flagged[metric] ?? 0) / opts.trials;
  }
  return { trials: opts.trials, coverage, truth, worstCoverage: Math.min(...Object.values(coverage)), meanFlagRate };
}

/**
 * BH detection power on a seeded KNOWN shift (the complement of the null gates: a gate that only bounds false
 * flags passes a "never flag anything" regression, e.g. Bonferroni in place of Benjamini-Hochberg). Cohort A
 * truly shoots +8 pts of make probability better on offense and 5 worse allowed on defense over a 48-game
 * season; the rating/eFG% deltas must be flagged `distinguishable` at a minimum rate. Measured over 800 trials
 * (seed 3): BH offRtg 62% / netRtg 72% / eFG% 68%; Bonferroni over the same family 41% / 61% / 56%.
 */
export const KNOWN_SHIFT_SCENARIO = { shiftA: 0.08, defShiftA: -0.05, games: 48, seed: 3 } as const;

export function simulateKnownShiftDetection(opts: { trials: number }) {
  const r = simulateDeltaCoverage({ trials: opts.trials, ...KNOWN_SHIFT_SCENARIO });
  const f = r.meanFlagRate;
  const meanDetection = ((f['offRtg'] ?? 0) + (f['netRtg'] ?? 0) + (f['efgPct'] ?? 0)) / 3;
  return { trials: opts.trials, detection: f, meanDetection, worstCoverage: r.worstCoverage };
}

/**
 * Calibration of the EXPECTED-rating standard errors (`X_RATING_SIGMA`, `X_NET_RATING_SIGMA`, pts/100 poss)
 * against data. Input is any list of one-sided stints (possessions + expected points); the generator's stints
 * are the reference population the constants were measured on. Two checks:
 *  - `pooledSigma`: the possession-weighted SD of per-possession expected points (x100), vs `X_RATING_SIGMA`;
 *  - `zSd`: draw many disjoint cohort PAIRS of ~`possPerCohort` possessions from a random shuffle; the empirical
 *    SD of (xRtg_A - xRtg_B) divided by the claimed SE `X_NET_RATING_SIGMA / sqrt(poss)` must be ~1.
 * Changing either constant (or the generator's shot-selection variance) moves these away from 1 and fails the gate.
 */
export function simulateXRatingSeCalibration(
  stints: ReadonlyArray<{ possessions: number; expected_points: number }>,
  opts: { seed: number; pairs?: number; possPerCohort?: number },
) {
  const rows = stints.filter((s) => s.possessions > 0);
  const totalPoss = rows.reduce((a, s) => a + s.possessions, 0);
  const rate = rows.reduce((a, s) => a + s.expected_points, 0) / totalPoss;
  const varPerPoss = rows.reduce((a, s) => a + (s.expected_points - rate * s.possessions) ** 2, 0) / totalPoss;
  const pooledSigma = 100 * Math.sqrt(varPerPoss);

  const target = opts.possPerCohort ?? 1500;
  const wantPairs = opts.pairs ?? 2000;
  const rng = createSimRng(opts.seed);
  const idx = rows.map((_, i) => i);
  const deltas: number[] = [];
  let sePossSum = 0;
  while (deltas.length < wantPairs) {
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [idx[i], idx[j]] = [idx[j]!, idx[i]!];
    }
    let pos = 0;
    while (deltas.length < wantPairs) {
      const cohorts: Array<{ poss: number; x: number }> = [];
      for (let c = 0; c < 2; c++) {
        let poss = 0;
        let x = 0;
        while (poss < target && pos < idx.length) {
          const s = rows[idx[pos++]!]!;
          poss += s.possessions;
          x += s.expected_points;
        }
        if (poss < target) break;
        cohorts.push({ poss, x });
      }
      if (cohorts.length < 2) break;
      const [a, b] = cohorts as [{ poss: number; x: number }, { poss: number; x: number }];
      deltas.push(100 * (a.x / a.poss - b.x / b.poss));
      sePossSum += 1 / a.poss + 1 / b.poss;
    }
  }
  const mean = deltas.reduce((a, d) => a + d, 0) / deltas.length;
  const empiricalSd = Math.sqrt(deltas.reduce((a, d) => a + (d - mean) ** 2, 0) / (deltas.length - 1));
  // Claimed SE of a delta between cohorts with poss pA, pB: sigma * sqrt(1/pA + 1/pB) (== X_NET_RATING_SIGMA/sqrt(P) for equal P).
  const claimedSe = X_RATING_SIGMA * Math.sqrt(sePossSum / deltas.length);
  const claimedSeNet = X_NET_RATING_SIGMA / Math.sqrt(target);
  return {
    pooledSigma,
    pairs: deltas.length,
    empiricalSd,
    claimedSe: claimedSeNet,
    claimedSeFromRating: claimedSe,
    /** empirical / claimed, using the `X_NET_RATING_SIGMA` the app actually uses for expected net rating. */
    zSd: empiricalSd / claimedSeNet,
  };
}

/**
 * Pace delta z under the null, computed two ways from the same simulated windows: one cluster per paired
 * window (correct) and offense/defense stints as independent clusters (legacy). The legacy z has SD > 1.
 */
export function simulatePaceSe(opts: { trials: number; seed: number }) {
  const rng = createSimRng(opts.seed);
  let zz = 0;
  let zzLegacy = 0;
  let miss = 0;
  let missLegacy = 0;
  const reg = regulationDurationSec(NBAPlugin);
  const se = (sums: ReturnType<typeof ratioSumsFromPairs>) => Math.sqrt(ratioVariance(sums)!) * reg;
  const paceOf = (segs: SimSegment[]) => {
    const poss = segs.reduce((x, s) => x + s.off.poss + s.def.poss, 0);
    const dur = segs.reduce((x, s) => x + s.off.dur + s.def.dur, 0);
    return (poss / dur) * reg;
  };
  for (let t = 0; t < opts.trials; t++) {
    const { a, b } = simPopulation(rng, {}, iidSplit);
    const pairs = (segs: SimSegment[]) => ratioSumsFromPairs(segs.map((s) => ({ y: s.off.poss + s.def.poss, x: s.off.dur + s.def.dur })));
    const d = paceOf(a) - paceOf(b);
    const z = d / Math.hypot(se(pairs(a)), se(pairs(b)));
    const zl = d / Math.hypot(se(paceVarianceIndependentSides(a)), se(paceVarianceIndependentSides(b)));
    zz += z * z;
    zzLegacy += zl * zl;
    if (Math.abs(z) > 1.96) miss++;
    if (Math.abs(zl) > 1.96) missLegacy++;
  }
  return { trials: opts.trials, zSd: Math.sqrt(zz / opts.trials), zSdLegacy: Math.sqrt(zzLegacy / opts.trials), missRate: miss / opts.trials, missRateLegacy: missLegacy / opts.trials };
}

/** True per-possession parameters of `simulateSigmaRecovery`, in the app's units (pts/100, poss/48m). */
export interface SigmaTruth {
  rating: number;
  xRating: number;
  pace: number;
}

/**
 * Calibration against a KNOWN truth (ADR-0019 Amendment B). Every possession scores 0 / 2 / 3 and carries
 * an expected value of 0.8 / 1.3; window possessions vary around a fixed duration. The truth is therefore
 * analytic, and `estimateSigmas` must recover it. Then null cohort pairs (disjoint random splits) are
 * judged with the measured rating sigma and with the built-in one: only the measured one may hold ~5%.
 * `scale` widens point values so the truth differs from the built-ins.
 */
export function simulateSigmaRecovery(opts: { seed: number; windows?: number; scale?: number; pairs?: number }) {
  const rng = createSimRng(opts.seed);
  const scale = opts.scale ?? 1.4;
  const windows = opts.windows ?? 6000;
  const outcomes = [0, 2 * scale, 3 * scale];
  const probs = [0.52, 0.3, 0.18];
  const xValues = [0.8 * scale, 1.3 * scale];
  const moment = (v: number[], p: number[]) => {
    const mean = v.reduce((a, x, i) => a + x * p[i]!, 0);
    return Math.sqrt(v.reduce((a, x, i) => a + (x - mean) ** 2 * p[i]!, 0));
  };
  // Possessions of one side of a window: 1..4 uniform, independent of its 40 s duration.
  const durationSec = 20;
  const possVar = (4 * 4 - 1) / 12;
  const meanPoss = 2.5;
  const reg = regulationDurationSec(NBAPlugin);
  const truth: SigmaTruth = {
    rating: 100 * moment(outcomes, probs),
    xRating: 100 * moment(xValues, [0.5, 0.5]),
    // pace = reg * sum(poss) / sum(sec) over both sides; SE * sqrt(possessions per side).
    pace: (reg * Math.sqrt(2 * possVar * meanPoss)) / (2 * durationSec),
  };

  const stints: CalibrationStint[] = [];
  for (let w = 0; w < windows; w++) {
    for (let side = 0; side < 2; side++) {
      const possessions = 1 + Math.floor(rng() * 4);
      let points = 0;
      let expectedPoints = 0;
      for (let k = 0; k < possessions; k++) {
        const u = rng();
        points += u < probs[0]! ? outcomes[0]! : u < probs[0]! + probs[1]! ? outcomes[1]! : outcomes[2]!;
        expectedPoints += xValues[rng() < 0.5 ? 0 : 1]!;
      }
      stints.push({ gameId: `g${w % 120}`, period: 1, startSec: w, durationSec, possessions, points, expectedPoints });
    }
  }
  const estimate = estimateSigmas(stints, { regulationSec: reg });

  const pairs = opts.pairs ?? 1500;
  const builtIn = NBAPlugin.ratingSigmas.rating;
  let flaggedMeasured = 0;
  let flaggedBuiltIn = 0;
  for (let t = 0; t < pairs; t++) {
    const cohorts = [0, 1].map(() => {
      let poss = 0;
      let pts = 0;
      while (poss < 500) {
        const s = stints[Math.floor(rng() * stints.length)]!;
        poss += s.possessions;
        pts += s.points;
      }
      return { poss, pts };
    });
    const [a, b] = cohorts as [{ poss: number; pts: number }, { poss: number; pts: number }];
    const delta = 100 * (a.pts / a.poss - b.pts / b.poss);
    const unit = Math.sqrt(1 / a.poss + 1 / b.poss);
    if (Math.abs(delta) > Z_95 * estimate.sigmas.rating * unit) flaggedMeasured++;
    if (Math.abs(delta) > Z_95 * builtIn * unit) flaggedBuiltIn++;
  }
  return {
    truth,
    estimate,
    errors: {
      rating: estimate.sigmas.rating / truth.rating - 1,
      xRating: estimate.sigmas.xRating / truth.xRating - 1,
      pace: estimate.sigmas.pace / truth.pace - 1,
    },
    falseFlagRateMeasured: flaggedMeasured / pairs,
    falseFlagRateBuiltIn: flaggedBuiltIn / pairs,
  };
}
