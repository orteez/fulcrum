import {
  clamp01,
  ratioVariance,
  tCritical,
  wilsonInterval,
  Z_95,
  type RatioSums,
} from '../stats/inference.js';
import { DEFAULT_SPORT_ID } from '../ast/query-ast.js';
import { getSportPlugin } from '../plugins/registry.js';
import type { RatingSigmas } from '../plugins/sport-plugin.js';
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
/**
 * Per-possession SD of EXPECTED points (shot selection only, no make/miss noise), pts/100 poss; measured on
 * the generator's stints (45-48 per player, 46 pooled). The old fingerprint used 112/158 for the expected
 * ratings, ~6x too much variance, which made every league spread look like noise.
 */
export const X_RATING_SIGMA = 46;
/** Expected net rating = xOff - xDef over independent sides: sqrt(2) * 46. */
export const X_NET_RATING_SIGMA = 65;
/** Pace SE ~ 18 / sqrt(possessions) (stint-level integer possession rounding dominates). */
export const PACE_SIGMA_PER_SQRT_POSS = 18;
/**
 * Fewer game clusters than this (in EITHER cohort for a delta) and the cluster-robust SE is too
 * unstable: use the constant sigma. A cohort that sits in 1-3 games gave 40%/22%/16% false flags.
 */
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

/**
 * Which inputs a cohort has no data for. A metric computed from an empty denominator is reported as
 * 0 (the number types stay `number`), so consumers must read this before treating that 0 as a value.
 */
export interface CohortNoData {
  /** No offensive possessions (offRtg / netRtg are placeholders). */
  offense: boolean;
  /** No defensive possessions (defRtg / netRtg are placeholders). */
  defense: boolean;
  /** No team field-goal attempts (TS%, eFG%, 3PAr are placeholders). */
  shots: boolean;
  /** No zone shots behind Rim% (placeholder). */
  zoneShots: boolean;
}

export interface CohortMetrics {
  label: string;
  /**
   * True when the cohort has no possessions on either side: every rate below is a placeholder 0 and no
   * delta against it is inferable (`deltaHalos[x].noData`, never `distinguishable`).
   */
  cohortEmpty: boolean;
  /** Finer-grained "this input is empty" flags behind `cohortEmpty`. */
  noData: CohortNoData;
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
  /** Share of shots from the sport's key zone (legacy name; equals `keyZoneShare`). */
  rimFreq: number;
  /** Share of shots from `SportPlugin.keyZone` (basketball: the rim). */
  keyZoneShare: number;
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
export function classifyDeltaReliability(seNetRtgDelta: number | null, scale = 1): ReliabilityTier {
  if (seNetRtgDelta === null || !Number.isFinite(seNetRtgDelta)) return 'noisy';
  if (seNetRtgDelta <= 6 * scale) return 'high';
  if (seNetRtgDelta <= 12 * scale) return 'moderate';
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

/**
 * A cohort that sits in fewer games than this is confounded with those games: no delta against it may be
 * flagged `distinguishable` (a cohort in 1-2 games gave 12%/8% null any-flag even after the constant-sigma
 * fallback). Intervals are still shown, muted, with a warning.
 */
export const MIN_GAMES_TO_FLAG = 3;

/** Games in which the cohort has any possessions (either side). */
export function cohortGameCount(rows: readonly GameClusterRow[]): number {
  return rows.filter((r) => r.offPoss > 0 || r.defPoss > 0).length;
}

/** Games in which the cohort actually has the possessions the rating needs. */
function usableGames(rows: readonly GameClusterRow[], kind: RatingKind): number {
  return rows.filter((r) => (kind === 'off' ? r.offPoss > 0 : kind === 'def' ? r.defPoss > 0 : r.offPoss > 0 || r.defPoss > 0)).length;
}

/** Cluster-robust (by game) SE of a cohort rating; null when there are too few games. */
export function clusteredRatingSE(rows: readonly GameClusterRow[], kind: RatingKind): number | null {
  const g = usableGames(rows, kind);
  if (g < MIN_CLUSTER_GAMES) return null;
  let ss = 0;
  for (const e of clusterResiduals(rows, kind).values()) ss += e * e;
  return Math.sqrt((g / (g - 1)) * ss);
}

export interface ClusteredDelta {
  se: number;
  /** Student-t degrees of freedom: (smaller cohort's games) - 1. */
  df: number;
  gamesA: number;
  gamesB: number;
}

/**
 * Cluster-robust SE of the A - B rating delta. Residuals are paired by game, so a shared game-level
 * shock (opponent, score state) cancels instead of being double counted. Each cohort carries its own
 * G/(G-1) small-sample factor and the cross term uses their geometric mean, so a cohort in few games
 * is no longer judged by the pooled game count. EACH cohort needs `MIN_CLUSTER_GAMES` games (else
 * `null` -> constant-sigma fallback) and the interval must use `t` with `df = min(gamesA, gamesB) - 1`.
 */
export function clusteredDelta(
  rowsA: readonly GameClusterRow[],
  rowsB: readonly GameClusterRow[],
  kind: RatingKind,
): ClusteredDelta | null {
  const gA = usableGames(rowsA, kind);
  const gB = usableGames(rowsB, kind);
  if (gA < MIN_CLUSTER_GAMES || gB < MIN_CLUSTER_GAMES) return null;
  const ea = clusterResiduals(rowsA, kind);
  const eb = clusterResiduals(rowsB, kind);
  const fA = gA / (gA - 1);
  const fB = gB / (gB - 1);
  let ssA = 0;
  let ssB = 0;
  let cross = 0;
  for (const [id, a] of ea) {
    ssA += a * a;
    const b = eb.get(id);
    if (b !== undefined) cross += a * b;
  }
  for (const b of eb.values()) ssB += b * b;
  const variance = fA * ssA + fB * ssB - 2 * Math.sqrt(fA * fB) * cross;
  return { se: Math.sqrt(Math.max(variance, 0)), df: Math.min(gA, gB) - 1, gamesA: gA, gamesB: gB };
}

/** SE-only view of `clusteredDelta` (null when either cohort has too few games). */
export function clusteredDeltaSE(
  rowsA: readonly GameClusterRow[],
  rowsB: readonly GameClusterRow[],
  kind: RatingKind,
): number | null {
  return clusteredDelta(rowsA, rowsB, kind)?.se ?? null;
}

export interface HaloOptions {
  /** Empirical / cluster standard error in the metric's units (overrides the parametric constant). */
  se?: number;
  seMethod?: SeMethod;
  /** Constant-sigma fallback SDs of the sport (default: the module constants). */
  sigmas?: RatingSigmas;
  /** Cluster count - 1: ratings use a Student-t critical value instead of 1.96 when supplied. */
  df?: number;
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
      const sigma =
        kind === 'net_rating'
          ? (options.sigmas?.netRating ?? NET_RATING_SIGMA)
          : kind === 'rating'
            ? (options.sigmas?.rating ?? RATING_SIGMA)
            : (options.sigmas?.pace ?? PACE_SIGMA_PER_SQRT_POSS);
      se = sigma / Math.sqrt(n);
      seMethod = 'constant_sigma';
    }
    const crit = seMethod === 'game_cluster' && options.df !== undefined ? tCritical(options.df) : Z_95;
    ciLow = actual - crit * se;
    ciHigh = actual + crit * se;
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
  /** `SportPlugin.scoringUnit`: points of an ordinary score (default: basketball's). */
  scoringUnit?: number;
  sigmas?: RatingSigmas;
}): CohortMetrics {
  const { label, regulationSec, off, def, subjectRimAttempts, subjectTotalAttempts, variance } = params;
  const ftPrior = params.leagueFtPct ?? DEFAULT_LEAGUE_FT_PCT;
  const unit = params.scoringUnit ?? getSportPlugin(DEFAULT_SPORT_ID).scoringUnit;
  const sigmas = params.sigmas;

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
  const tsPct = tsa > 0 ? off.points / (unit * tsa) : 0;
  const xTsPct = tsa > 0 ? off.expectedPoints / (unit * tsa) : 0;

  // A 3-point make is worth (unit + 1) / unit ordinary makes (1.5 in basketball).
  const efgPct = off.fga > 0 ? (off.fgm + off.fg3m / unit) / off.fga : 0;
  // Expected points = sum(shot expected_value) + fta * league FT prior, so the field-goal part is exact.
  const xFgPts = Math.max(0, off.expectedPoints - off.fta * ftPrior);
  const xEfgPct = off.fga > 0 ? xFgPts / (unit * off.fga) : 0;

  const threeFreq = off.fga > 0 ? off.fg3a / off.fga : 0;
  const rimFreq = subjectTotalAttempts > 0 ? subjectRimAttempts / subjectTotalAttempts : 0;

  const luckOffDelta = offRtg - xOffRtg;
  const luckNetDelta = netRtg - xNetRtg;

  const clusters = variance?.gameClusters;
  const seOff = clusters ? clusteredRatingSE(clusters, 'off') : null;
  const seDef = clusters ? clusteredRatingSE(clusters, 'def') : null;
  const seNet = clusters ? clusteredRatingSE(clusters, 'net') : null;
  const clustered = (se: number | null, kind: RatingKind): HaloOptions =>
    se !== null && se > 0 && clusters
      ? { se, seMethod: 'game_cluster', df: usableGames(clusters, kind) - 1 }
      : { sigmas };
  const stint = (sums: RatioSums | undefined, scale = 1): HaloOptions => {
    const se = empiricalSe(sums, scale);
    return se !== undefined ? { se, seMethod: 'stint_ratio' } : { sigmas };
  };

  const halos: Record<string, ConfidenceHalo> = {
    netRtg: computeConfidenceHalo(netRtg, xNetRtg, Math.min(offPoss, defPoss || offPoss), 'net_rating', clustered(seNet, 'net')),
    offRtg: computeConfidenceHalo(offRtg, xOffRtg, offPoss, 'rating', clustered(seOff, 'off')),
    defRtg: computeConfidenceHalo(defRtg, xDefRtg, defPoss, 'rating', clustered(seDef, 'def')),
    tsPct: computeConfidenceHalo(tsPct, xTsPct, tsa, 'percent', stint(variance?.ts)),
    efgPct: computeConfidenceHalo(efgPct, xEfgPct, off.fga, 'percent', stint(variance?.efg)),
    // Pace = (sum poss / sum seconds) x regulation seconds: the ratio SE is scaled by the same game length.
    pace: computeConfidenceHalo(pace, null, (offPoss + defPoss) / 2, 'pace', stint(variance?.pace, regulationSec)),
    threeFreq: computeConfidenceHalo(threeFreq, null, off.fga, 'percent', stint(variance?.three)),
    rimFreq: computeConfidenceHalo(rimFreq, null, subjectTotalAttempts, 'percent'),
  };

  const noData: CohortNoData = {
    offense: !(offPoss > 0),
    defense: !(defPoss > 0),
    shots: !(off.fga > 0),
    zoneShots: !(subjectTotalAttempts > 0),
  };

  return {
    label,
    cohortEmpty: noData.offense && noData.defense,
    noData,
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
    keyZoneShare: rimFreq,
    luckOffDelta,
    luckNetDelta,
    reliability: classifyReliability(offPoss),
    halos,
    customMetrics: {},
  };
}
