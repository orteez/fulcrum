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
import { ratioSumsFromPairs, ratioVariance } from '../stats/inference.js';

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

export function simSegment(rng: () => number, game: number, shift: number): SimSegment {
  const offPoss = 2 + Math.floor(rng() * 3);
  const defPoss = 2 + Math.floor(rng() * 3);
  const dur = 70 + rng() * 25;
  const side = (poss: number) => {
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
      const made = rng() < (three ? 0.36 : 0.52) + shift;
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
  const o = side(offPoss);
  const d = side(defPoss);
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
      pace: ratioSumsFromPairs([
        ...segs.map((s) => ({ y: s.off.poss, x: s.off.dur })),
        ...segs.map((s) => ({ y: s.def.poss, x: s.def.dur })),
      ]),
      gameClusters: clusters,
    },
  });
  return { metrics, clusters };
}

/**
 * Global null: one population randomly split 40/60 into A/B (with shared game-level shooting shocks).
 * Returns P(any BH flag) and, per metric, how often the unadjusted 95% delta interval excludes 0.
 */
export function simulateGlobalNullInference(opts: { trials: number; seed: number }) {
  const rng = createSimRng(opts.seed);
  let anyFlag = 0;
  const miss: Record<string, number> = {};
  for (let t = 0; t < opts.trials; t++) {
    const segs: SimSegment[] = [];
    for (let g = 0; g < 24; g++) {
      const shift = 0.02 * gaussian(rng);
      for (let i = 0; i < 12; i++) segs.push(simSegment(rng, g, shift));
    }
    const a: SimSegment[] = [];
    const b: SimSegment[] = [];
    for (const s of segs) (rng() < 0.4 ? a : b).push(s);
    const A = cohortFromSegments('A', a);
    const B = cohortFromSegments('B', b);
    const { deltaHalos } = computeDeltaInference({
      cohortA: A.metrics,
      cohortB: B.metrics,
      clustersA: A.clusters,
      clustersB: B.clusters,
      isOnOffSplit: true,
    });
    if (Object.values(deltaHalos).some((d) => d.distinguishable)) anyFlag++;
    for (const d of Object.values(deltaHalos)) {
      if (d.ciLow > 0 || d.ciHigh < 0) miss[d.metric] = (miss[d.metric] ?? 0) + 1;
    }
  }
  const worstMiss = Math.max(0, ...Object.values(miss)) / opts.trials;
  return { trials: opts.trials, anyFlagRate: anyFlag / opts.trials, worstUnadjustedMissRate: worstMiss, missByMetric: miss };
}
