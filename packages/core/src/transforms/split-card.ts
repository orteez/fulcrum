import {
  clamp01,
  ratioVariance,
  wilsonInterval,
  Z_95,
  type RatioSums,
} from '../stats/inference.js';
import { paceFromTotals, ratingPer100 } from '../stats/rates.js';

export type ReliabilityTier = 'high' | 'moderate' | 'noisy';

/** How a standard error was obtained (ADR-0019): empirical > clustered > parametric constant. */
export type SeMethod = 'game_cluster' | 'stint_ratio' | 'binomial' | 'constant_sigma';

/** Which population a metric describes: the subject's own events or the whole on-court team. */
export type MetricScope = 'subject' | 'team';

/** Per-possession scoring SD, in pts/100 poss, calibrated to the synthetic generator (ADR-0019). */
export const RATING_SIGMA = 112;
/** Net rating = off - def over independent sides: sqrt(2) * 112. */
export const NET_RATING_SIGMA = 158;
/** Pace SE ~ 18 / sqrt(possessions) (stint-level integer possession rounding dominates). */
export const PACE_SIGMA_PER_SQRT_POSS = 18;
/** Fewer game clusters than this and the cluster-robust SE is too unstable: use the constant sigma. */
export const MIN_CLUSTER_GAMES = 8;
/** League free-throw prior: expected FT points are `fta * leagueFtPct` (generator + xEfg agree on it). */
export const DEFAULT_LEAGUE_FT_PCT = 0.8;

export interface ConfidenceHalo {
  actual: number;
  expected: number | null;
  luckDelta: number | null;
  /** 95% confidence interval half-width ((high - low) / 2; asymmetric Wilson intervals report the mean) */
  ciHalfWidth: number;
  ciLow: number;
  ciHigh: number;
  /** Standard error used (Wald-equivalent, in the metric's own units). */
  se: number;
  seMethod: SeMethod;
  reliability: ReliabilityTier;
}

export interface RawTeamTotals {
  possessions: number;
  durationSec: number;
  points: number;
  expectedPoints: number;
  fga: number;
  fgm: number;
  fg3a: number;
  fg3m: number;
  fta: number;
  ftm: number;
  tov: number;
  oreb: number;
}

export interface CohortMetrics {
  label: string;
  possessions: number;
  defPossessions: number;
  durationSec: number;
  offRtg: number;
  defRtg: number;
  netRtg: number;
  xOffRtg: number;
  xDefRtg: number;
  xNetRtg: number;
  pace: number;
  tsPct: number;
  xTsPct: number;
  efgPct: number;
  xEfgPct: number;
  threeFreq: number;
  rimFreq: number;
  luckOffDelta: number;
  luckNetDelta: number;
  reliability: ReliabilityTier;
  halos: Record<string, ConfidenceHalo>;
  customMetrics: Record<string, number>;
}

export function classifyReliability(possessions: number): ReliabilityTier {
  if (possessions >= 350) return 'high';
  if (possessions >= 120) return 'moderate';
  return 'noisy';
}

/**
 * Reliability of an A-vs-B *comparison*, tiered on the standard error of the NetRtg delta
 * (so the smaller cohort and the clustering both count; ADR-0019). Thresholds keep the legacy
 * boundary: two equal cohorts of ~350 possessions give SE ~ 11.9 -> `moderate`.
 */
export function classifyDeltaReliability(seNetRtgDelta: number | null): ReliabilityTier {
  if (seNetRtgDelta === null || !Number.isFinite(seNetRtgDelta)) return 'noisy';
  if (seNetRtgDelta <= 6) return 'high';
  if (seNetRtgDelta <= 12) return 'moderate';
  return 'noisy';
}

/** Per-game raw scoring totals for one cohort (offense + defense sides) used for clustered SEs. */
export interface GameClusterRow {
  gameId: string;
  offPts: number;
  offPoss: number;
  defPts: number;
  defPoss: number;
}

/** Optional empirical-variance inputs carried alongside `RawTeamTotals` (stint-level sufficient statistics). */
export interface CohortVarianceInputs {
  /** y = points, x = 2 * (fga + 0.44 fta) per stint -> TS% */
  ts?: RatioSums;
  /** y = fgm + 0.5 fg3m, x = fga -> eFG% */
  efg?: RatioSums;
  /** y = fg3a, x = fga -> 3PAr */
  three?: RatioSums;
  /** y = possessions, x = duration over the off + def stint union -> pace */
  pace?: RatioSums;
  gameClusters?: readonly GameClusterRow[];
}

export type RatingKind = 'off' | 'def' | 'net';

/** Per-game linearised residuals of a rating (pts/100 poss) for a cohort: sum_g r_g^2 ~ Var(rating). */
function clusterResiduals(rows: readonly GameClusterRow[], kind: RatingKind): Map<string, number> {
  let po = 0;
  let qo = 0;
  let pd = 0;
  let qd = 0;
  for (const r of rows) {
    po += r.offPts;
    qo += r.offPoss;
    pd += r.defPts;
    qd += r.defPoss;
  }
  const ro = qo > 0 ? po / qo : 0;
  const rd = qd > 0 ? pd / qd : 0;
  const out = new Map<string, number>();
  for (const r of rows) {
    const eo = qo > 0 ? (100 * (r.offPts - ro * r.offPoss)) / qo : 0;
    const ed = qd > 0 ? (100 * (r.defPts - rd * r.defPoss)) / qd : 0;
    out.set(r.gameId, kind === 'off' ? eo : kind === 'def' ? ed : eo - ed);
  }
  return out;
}

/** Cluster-robust (by game) SE of a cohort rating; null when there are too few games. */
export function clusteredRatingSE(rows: readonly GameClusterRow[], kind: RatingKind): number | null {
  const g = rows.length;
  if (g < MIN_CLUSTER_GAMES) return null;
  let ss = 0;
  for (const e of clusterResiduals(rows, kind).values()) ss += e * e;
  return Math.sqrt((g / (g - 1)) * ss);
}

/**
 * Cluster-robust SE of the A - B rating delta. Residuals are paired by game, so a shared
 * game-level shock (opponent, score state) cancels instead of being double counted.
 */
export function clusteredDeltaSE(
  rowsA: readonly GameClusterRow[],
  rowsB: readonly GameClusterRow[],
  kind: RatingKind,
): number | null {
  const ea = clusterResiduals(rowsA, kind);
  const eb = clusterResiduals(rowsB, kind);
  const games = new Set<string>([...ea.keys(), ...eb.keys()]);
  const g = games.size;
  if (g < MIN_CLUSTER_GAMES) return null;
  let ss = 0;
  for (const id of games) {
    const d = (ea.get(id) ?? 0) - (eb.get(id) ?? 0);
    ss += d * d;
  }
  return Math.sqrt((g / (g - 1)) * ss);
}

export interface HaloOptions {
  /** Empirical / cluster standard error in the metric's units (overrides the parametric constant). */
  se?: number;
  seMethod?: SeMethod;
}

/**
 * Computes a 95% confidence interval halo around a metric (ADR-0019).
 * - Ratings (pts/100): SE = 112/sqrt(n) (net: 158/sqrt(n)) unless a game-clustered `se` is supplied.
 * - Proportions / efficiency (TS%, eFG%, 3PAr, Rim%): Wilson score interval, clamped to [0, 1]. With an
 *   empirical stint-level `se` the Wilson interval uses the effective sample size p(1-p)/se^2, so
 *   non-binomial outcomes (TS%, 3-point weighting) and stint clustering widen it honestly.
 * - Pace: SE = 18/sqrt(possessions) unless an empirical stint-ratio `se` is supplied.
 */
export function computeConfidenceHalo(
  actual: number,
  expected: number | null,
  sampleSize: number,
  kind: 'rating' | 'net_rating' | 'percent' | 'pace',
  options: HaloOptions = {},
): ConfidenceHalo {
  const n = Math.max(sampleSize, 1);
  let se: number;
  let seMethod: SeMethod = options.seMethod ?? 'constant_sigma';
  let ciLow: number;
  let ciHigh: number;

  if (kind === 'percent') {
    const p = clamp01(actual);
    const pv = Math.min(0.995, Math.max(0.005, p));
    const binomSe = Math.sqrt((pv * (1 - pv)) / n);
    if (options.se !== undefined && Number.isFinite(options.se) && options.se > 0) {
      se = options.se;
      seMethod = options.seMethod ?? 'stint_ratio';
    } else {
      se = binomSe;
      seMethod = 'binomial';
    }
    const nEff = Math.max(1, (pv * (1 - pv)) / (se * se));
    const w = wilsonInterval(p, nEff);
    ciLow = w.low;
    ciHigh = w.high;
  } else {
    if (options.se !== undefined && Number.isFinite(options.se) && options.se > 0) {
      se = options.se;
      seMethod = options.seMethod ?? 'game_cluster';
    } else {
      const sigma = kind === 'net_rating' ? NET_RATING_SIGMA : kind === 'rating' ? RATING_SIGMA : PACE_SIGMA_PER_SQRT_POSS;
      se = sigma / Math.sqrt(n);
      seMethod = 'constant_sigma';
    }
    ciLow = actual - Z_95 * se;
    ciHigh = actual + Z_95 * se;
  }

  return {
    actual,
    expected,
    luckDelta: expected === null ? null : actual - expected,
    ciHalfWidth: (ciHigh - ciLow) / 2,
    ciLow,
    ciHigh,
    se,
    seMethod,
    reliability: classifyReliability(sampleSize),
  };
}

function empiricalSe(sums: RatioSums | undefined, scale = 1): number | undefined {
  if (!sums) return undefined;
  const v = ratioVariance(sums);
  return v !== null && v > 0 ? Math.sqrt(v) * scale : undefined;
}

export function buildCohortMetrics(params: {
  label: string;
  /** Regulation game length in seconds (`regulationDurationSec(plugin)`); scales pace. */
  regulationSec: number;
  off: RawTeamTotals;
  def: RawTeamTotals;
  subjectRimAttempts: number;
  subjectTotalAttempts: number;
  variance?: CohortVarianceInputs;
  /** League FT prior used to split expected points into field-goal and free-throw parts. */
  leagueFtPct?: number;
}): CohortMetrics {
  const { label, regulationSec, off, def, subjectRimAttempts, subjectTotalAttempts, variance } = params;
  const ftPrior = params.leagueFtPct ?? DEFAULT_LEAGUE_FT_PCT;

  const offPoss = off.possessions;
  const defPoss = def.possessions;

  const offRtg = ratingPer100(off.points, offPoss);
  const xOffRtg = ratingPer100(off.expectedPoints, offPoss);
  const defRtg = ratingPer100(def.points, defPoss);
  const xDefRtg = ratingPer100(def.expectedPoints, defPoss);

  const netRtg = offRtg - defRtg;
  const xNetRtg = xOffRtg - xDefRtg;

  const totalDur = off.durationSec + def.durationSec;
  const pace = paceFromTotals(offPoss, defPoss, totalDur, regulationSec);

  const tsa = off.fga + 0.44 * off.fta;
  const tsPct = tsa > 0 ? off.points / (2 * tsa) : 0;
  const xTsPct = tsa > 0 ? off.expectedPoints / (2 * tsa) : 0;

  const efgPct = off.fga > 0 ? (off.fgm + 0.5 * off.fg3m) / off.fga : 0;
  // Expected points = sum(shot expected_value) + fta * league FT prior, so the field-goal part is exact.
  const xFgPts = Math.max(0, off.expectedPoints - off.fta * ftPrior);
  const xEfgPct = off.fga > 0 ? xFgPts / (2 * off.fga) : 0;

  const threeFreq = off.fga > 0 ? off.fg3a / off.fga : 0;
  const rimFreq = subjectTotalAttempts > 0 ? subjectRimAttempts / subjectTotalAttempts : 0;

  const luckOffDelta = offRtg - xOffRtg;
  const luckNetDelta = netRtg - xNetRtg;

  const clusters = variance?.gameClusters;
  const seOff = clusters ? clusteredRatingSE(clusters, 'off') : null;
  const seDef = clusters ? clusteredRatingSE(clusters, 'def') : null;
  const seNet = clusters ? clusteredRatingSE(clusters, 'net') : null;
  const clustered = (se: number | null): HaloOptions =>
    se !== null && se > 0 ? { se, seMethod: 'game_cluster' } : {};
  const stint = (sums: RatioSums | undefined, scale = 1): HaloOptions => {
    const se = empiricalSe(sums, scale);
    return se !== undefined ? { se, seMethod: 'stint_ratio' } : {};
  };

  const halos: Record<string, ConfidenceHalo> = {
    netRtg: computeConfidenceHalo(netRtg, xNetRtg, Math.min(offPoss, defPoss || offPoss), 'net_rating', clustered(seNet)),
    offRtg: computeConfidenceHalo(offRtg, xOffRtg, offPoss, 'rating', clustered(seOff)),
    defRtg: computeConfidenceHalo(defRtg, xDefRtg, defPoss, 'rating', clustered(seDef)),
    tsPct: computeConfidenceHalo(tsPct, xTsPct, tsa, 'percent', stint(variance?.ts)),
    efgPct: computeConfidenceHalo(efgPct, xEfgPct, off.fga, 'percent', stint(variance?.efg)),
    // Pace = (sum poss / sum seconds) x regulation seconds: the ratio SE is scaled by the same game length.
    pace: computeConfidenceHalo(pace, null, (offPoss + defPoss) / 2, 'pace', stint(variance?.pace, regulationSec)),
    threeFreq: computeConfidenceHalo(threeFreq, null, off.fga, 'percent', stint(variance?.three)),
    rimFreq: computeConfidenceHalo(rimFreq, null, subjectTotalAttempts, 'percent'),
  };

  return {
    label,
    possessions: Math.round(offPoss),
    defPossessions: Math.round(defPoss),
    durationSec: Math.round(totalDur / 2),
    offRtg,
    defRtg,
    netRtg,
    xOffRtg,
    xDefRtg,
    xNetRtg,
    pace,
    tsPct,
    xTsPct,
    efgPct,
    xEfgPct,
    threeFreq,
    rimFreq,
    luckOffDelta,
    luckNetDelta,
    reliability: classifyReliability(offPoss),
    halos,
    customMetrics: {},
  };
}
