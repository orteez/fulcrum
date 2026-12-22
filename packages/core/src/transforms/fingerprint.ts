import { DEFAULT_SPORT_ID } from '../ast/query-ast.js';
import { getSportPlugin } from '../plugins/registry.js';
import { regulationDurationSec, type RatingSigmas, type SportPlugin } from '../plugins/sport-plugin.js';
import { normalCdf } from '../stats/inference.js';
import type { DataSource } from '../types.js';
import { luckWording, type InferenceBasis } from '../stats/provenance.js';
import {
  NET_RATING_SIGMA,
  PACE_SIGMA_PER_SQRT_POSS,
  RATING_SIGMA,
  X_NET_RATING_SIGMA,
  X_RATING_SIGMA,
  type MetricScope,
} from './split-card.js';

export type FingerprintCategory = 'impact' | 'efficiency' | 'shot_diet';
export type FingerprintFormat = 'rating' | 'signed' | 'percent' | 'pace';
export type OutlierTier = 'extreme_high' | 'high' | 'muted' | 'low' | 'extreme_low';

export interface FingerprintMetricDef {
  id: FingerprintMetricId;
  label: string;
  shortLabel: string;
  category: FingerprintCategory;
  format: FingerprintFormat;
  /** True when a smaller numerical value is better (e.g., DefRtg) so 95th pct = elite defense */
  lowerIsBetter: boolean;
}

/** Metrics every sport has; each sport appends one shot-diet column per `SportPlugin.zoneGroups` entry. */
export const BASE_FINGERPRINT_METRICS = [
  { id: 'netRtg', label: 'Net Rating', shortLabel: 'NetRtg', category: 'impact', format: 'signed', lowerIsBetter: false },
  { id: 'offRtg', label: 'Offensive Rating', shortLabel: 'OffRtg', category: 'impact', format: 'rating', lowerIsBetter: false },
  { id: 'defRtg', label: 'Defensive Rating', shortLabel: 'DefRtg', category: 'impact', format: 'rating', lowerIsBetter: true },
  { id: 'xNetRtg', label: 'Expected Net Rating', shortLabel: 'xNet', category: 'impact', format: 'signed', lowerIsBetter: false },
  { id: 'xOffRtg', label: 'Expected Off Rating', shortLabel: 'xOff', category: 'impact', format: 'rating', lowerIsBetter: false },
  { id: 'xDefRtg', label: 'Expected Def Rating', shortLabel: 'xDef', category: 'impact', format: 'rating', lowerIsBetter: true },
  { id: 'pace', label: 'Pace', shortLabel: 'Pace', category: 'impact', format: 'pace', lowerIsBetter: false },
  { id: 'tsPct', label: 'True Shooting %', shortLabel: 'TS%', category: 'efficiency', format: 'percent', lowerIsBetter: false },
  { id: 'efgPct', label: 'Effective FG %', shortLabel: 'eFG%', category: 'efficiency', format: 'percent', lowerIsBetter: false },
  { id: 'luckOffDelta', label: 'Shooting Luck Δ', shortLabel: 'LuckΔ', category: 'efficiency', format: 'signed', lowerIsBetter: false },
  { id: 'shotShare', label: 'Team Shot Share', shortLabel: 'Shot%', category: 'efficiency', format: 'percent', lowerIsBetter: false },
] as const;

export type FingerprintMetricId = (typeof BASE_FINGERPRINT_METRICS)[number]['id'] | (string & {});

/** The full metric list of one sport. */
export function fingerprintMetricsFor(
  plugin: Pick<SportPlugin, 'zoneGroups' | 'periodDurationSec' | 'regulationPeriods'>,
): FingerprintMetricDef[] {
  const minutes = regulationDurationSec(plugin) / 60;
  return [
    ...BASE_FINGERPRINT_METRICS.map((m) => (m.id === 'pace' ? { ...m, label: `Pace (poss/${minutes}m)` } : { ...m })),
    ...plugin.zoneGroups.map(
      (g): FingerprintMetricDef => ({
        id: g.metricId,
        label: g.label,
        shortLabel: g.shortLabel,
        category: 'shot_diet',
        format: 'percent',
        lowerIsBetter: false,
      }),
    ),
  ];
}

/** Sampling denominators behind a metric value (possessions for ratings, attempts for shares). */
export interface FingerprintSample {
  possessions: number;
  /** Team field-goal attempts while on court (TS%, eFG%, shot share). */
  fga: number;
  /** Attempts behind the shot-diet shares (subject shots or team shots, per scope). */
  shots: number;
}

export interface PlayerLeagueBaseline {
  playerId: string;
  /** Subject-scope metrics (shot-diet = this player's own shot mix). */
  metrics: Record<FingerprintMetricId, number>;
  /** Team on-court shot-diet shares; the comparable baseline for ON/OFF splits. */
  teamShotDiet?: Partial<Record<FingerprintMetricId, number>>;
  /** Sample sizes for the eligibility floor and sampling-error model; absent = always eligible. */
  sample?: FingerprintSample;
}

export interface FingerprintMetricItem {
  metricId: FingerprintMetricId;
  label: string;
  shortLabel: string;
  category: FingerprintCategory;
  format: FingerprintFormat;
  /** Population this metric describes; baseline, card and strip all use it (ADR-0019). */
  scope: MetricScope;
  valueA: number;
  valueB: number;
  /** Raw empirical rank among eligible league players (no sampling-error correction). */
  percentileA: number;
  percentileB: number;
  /** Rank after empirical-Bayes shrinkage of the cohort value toward the league mean. */
  shrunkPercentileA: number;
  shrunkPercentileB: number;
  /** Approximate standard error of each cohort value (null when the sample is unknown). */
  seA: number | null;
  seB: number | null;
  /** (value - league mean) / own standard error: how many SEs from average the cohort sits. */
  zSeA: number | null;
  zSeB: number | null;
  /** Tier from the shrunk percentile; extremes are suppressed below the possession floor. */
  tier: OutlierTier;
  /** True when an extreme tier was downgraded for lack of possessions (or an unidentified league spread). */
  suppressed: boolean;
  /** Cohort A / B has no data behind this metric: it is NOT ranked (percentile 50 is a placeholder, tier `muted`). */
  emptyA: boolean;
  emptyB: boolean;
  /** No eligible peer to compare against: percentiles are placeholders (50, tier `muted`), never shown. */
  unranked: boolean;
  /**
   * `eb`: percentile shrunk by an identified league spread (tau^2). `raw_tau_unidentified`: the league's
   * observed spread is no larger than its sampling noise (tau^2 not identifiable from this few players), so
   * the percentile is the raw rank, extreme tiers are capped, and the caveat says so.
   */
  shrinkage: 'eb' | 'raw_tau_unidentified' | 'raw_uncalibrated';
  /**
   * The sampling-error model is a constant not measured on this dataset (ADR-0019 Amendment B): the
   * percentile is the raw rank and the tier is `muted`.
   */
  uncalibrated: boolean;
}

export interface OutlierFingerprintData {
  items: FingerprintMetricItem[];
  extremeHighCount: number;
  extremeLowCount: number;
  /** Eligible league players in the baseline (subject and low-possession players excluded). */
  cohortSize: number;
  /** All players supplied before eligibility filtering. */
  leagueSize: number;
  shotDietScope: MetricScope;
  caveat: string;
}

export interface FingerprintOptions {
  /** Leave-one-out: drop the subject from the baseline (they would otherwise rank against themselves). */
  excludePlayerId?: string;
  shotDietScope?: MetricScope;
  /** On-court possessions a baseline player needs to count. */
  minBaselinePossessions?: number;
  /** Cohort A/B samples (possessions, fga, shots) for sampling error and tier suppression. */
  sampleA?: FingerprintSample;
  sampleB?: FingerprintSample;
  /** Cohort A possessions below this cannot show an extreme tier. */
  minExtremePossessions?: number;
  /** The sport (metric list, shot-diet columns, sigmas); default: the default sport module. */
  plugin?: SportPlugin;
  /** Names the league in the caveat; omitted = no claim about where the data came from. */
  dataSource?: DataSource;
  /** Constant sigmas (measured on this dataset, else the plugin's). */
  sigmas?: RatingSigmas;
  /** The sigmas were not measured on this dataset: rating / pace metrics get no shrinkage and no tier. */
  uncalibrated?: boolean;
  /** What "actual minus expected" may be called (default: luck). */
  shotModel?: InferenceBasis['shotModel'];
}

/** Metrics whose sampling error comes from a constant sigma rather than from their own counts. */
const CONSTANT_SIGMA_METRICS: ReadonlySet<string> = new Set([
  'netRtg', 'offRtg', 'defRtg', 'xNetRtg', 'xOffRtg', 'xDefRtg', 'pace', 'luckOffDelta',
]);

/** Below this many eligible peers the caveat says the percentiles mean little. */
export const MIN_MEANINGFUL_PEERS = 5;

const LEAGUE_NOUN: Record<DataSource, string> = {
  synthetic: 'synthetic league',
  external: 'external dataset',
  ingested: 'ingested dataset',
};

export const DEFAULT_MIN_BASELINE_POSSESSIONS = 500;
export const DEFAULT_MIN_EXTREME_POSSESSIONS = 250;

/**
 * Computes empirical percentile rank (0..100) relative to league baselines.
 * For `lowerIsBetter` metrics (e.g., DefRtg), ranks are inverted so 95th always means elite.
 */
export function computeEmpiricalPercentile(
  value: number,
  distribution: readonly number[],
  lowerIsBetter: boolean,
): number {
  if (distribution.length === 0) return 50;
  let countBetterOrEqual = 0;
  for (const d of distribution) {
    if (lowerIsBetter ? value <= d : value >= d) {
      countBetterOrEqual++;
    }
  }
  const pct = (countBetterOrEqual / distribution.length) * 100;
  return Math.max(1, Math.min(99, Math.round(pct)));
}

export function classifyOutlierTier(percentile: number): OutlierTier {
  if (percentile >= 85) return 'extreme_high';
  if (percentile >= 75) return 'high';
  if (percentile <= 15) return 'extreme_low';
  if (percentile <= 24) return 'low';
  return 'muted';
}

const BASE_IDS: ReadonlySet<string> = new Set(BASE_FINGERPRINT_METRICS.map((m) => m.id));
/** Every metric a sport adds on top of the base list is a shot-diet share. */
const isShotDiet = (id: FingerprintMetricId): boolean => !BASE_IDS.has(id);

/** Approximate sampling SE of a fingerprint metric given its sample (null if the sample is unknown). */
export function fingerprintMetricSe(
  id: FingerprintMetricId,
  value: number,
  sample: FingerprintSample | undefined,
  sigmas?: RatingSigmas,
): number | null {
  if (!sample) return null;
  const binom = (p: number, n: number) => (n > 0 ? Math.sqrt((Math.min(0.99, Math.max(0.01, p)) * (1 - Math.min(0.99, Math.max(0.01, p)))) / n) : null);
  const poss = Math.max(sample.possessions, 0);
  switch (id) {
    case 'netRtg':
      return poss > 0 ? (sigmas?.netRating ?? NET_RATING_SIGMA) / Math.sqrt(poss) : null;
    case 'xNetRtg':
      return poss > 0 ? (sigmas?.xNetRating ?? X_NET_RATING_SIGMA) / Math.sqrt(poss) : null;
    case 'offRtg':
    case 'defRtg':
    case 'luckOffDelta':
      return poss > 0 ? (sigmas?.rating ?? RATING_SIGMA) / Math.sqrt(poss) : null;
    case 'xOffRtg':
    case 'xDefRtg':
      return poss > 0 ? (sigmas?.xRating ?? X_RATING_SIGMA) / Math.sqrt(poss) : null;
    case 'pace':
      return poss > 0 ? (sigmas?.pace ?? PACE_SIGMA_PER_SQRT_POSS) / Math.sqrt(poss) : null;
    case 'tsPct':
    case 'efgPct':
    case 'shotShare':
      return binom(value, sample.fga);
    default:
      return isShotDiet(id) ? binom(value, sample.shots) : null;
  }
}

/** True when the sample has something behind this metric (no sample = unknown = assume data). */
export function fingerprintHasData(id: FingerprintMetricId, sample: FingerprintSample | undefined): boolean {
  if (!sample) return true;
  switch (id) {
    case 'tsPct':
    case 'efgPct':
    case 'shotShare':
      return sample.fga > 0;
    default:
      return isShotDiet(id) ? sample.shots > 0 : sample.possessions > 0;
  }
}

/** League spread below this fraction of the observed variance is indistinguishable from sampling noise. */
export const TAU2_IDENTIFIABLE_FRACTION = 0.05;

/**
 * Builds the 16-metric Outlier Fingerprint Strip comparing Cohort A and Cohort B against league
 * baselines, with sampling-error-aware scoring (ADR-0019):
 * - the subject is left out of the baseline and low-possession players are dropped;
 * - each cohort value is shrunk toward the league mean by tau^2 / (tau^2 + se^2), where tau^2 is the
 *   league's true-talent variance (sample variance, n - 1, minus mean sampling variance). When tau^2 is
 *   not identifiable (observed spread <= 5% above sampling noise) the percentile stays the raw rank,
 *   extreme tiers are capped and `shrinkage` says so, instead of silently mapping everything to P50;
 * - a cohort with no data behind a metric is never ranked (`emptyA` / `emptyB`);
 * - the tier comes from the shrunk percentile, and extreme tiers are suppressed below a possession floor.
 * A small league is a coarse yardstick: percentiles describe rank within the loaded dataset, not a
 * population norm.
 */
export function computeOutlierFingerprint(
  cohortAValues: Record<FingerprintMetricId, number>,
  cohortBValues: Record<FingerprintMetricId, number>,
  leagueBaselines: readonly PlayerLeagueBaseline[],
  options: FingerprintOptions = {},
): OutlierFingerprintData {
  const shotDietScope: MetricScope = options.shotDietScope ?? 'subject';
  const minBase = options.minBaselinePossessions ?? DEFAULT_MIN_BASELINE_POSSESSIONS;
  const minExtreme = options.minExtremePossessions ?? DEFAULT_MIN_EXTREME_POSSESSIONS;

  const eligible = leagueBaselines.filter(
    (b) =>
      b.playerId !== options.excludePlayerId && (b.sample === undefined || b.sample.possessions >= minBase),
  );

  let extremeHighCount = 0;
  let extremeLowCount = 0;
  const unidentifiedMetrics: string[] = [];
  const plugin = options.plugin ?? getSportPlugin(DEFAULT_SPORT_ID);
  const sigmas = options.sigmas ?? plugin.ratingSigmas;
  const luck = options.shotModel ? luckWording(options.shotModel) : null;

  const items: FingerprintMetricItem[] = fingerprintMetricsFor(plugin).map((def) => {
    const useTeamDiet = isShotDiet(def.id) && shotDietScope === 'team';
    // A player who never shoots (e.g. a goalie) has no own shot mix or shot share to be ranked against.
    const ownShots = def.id === 'shotShare' || (isShotDiet(def.id) && !useTeamDiet);
    const peers = ownShots ? eligible.filter((b) => b.sample === undefined || b.sample.shots > 0) : eligible;
    const baseVals = peers.map(
      (b) => (useTeamDiet ? (b.teamShotDiet?.[def.id] ?? b.metrics[def.id]) : b.metrics[def.id]) ?? 0,
    );
    const dist = baseVals;
    const valueA = cohortAValues[def.id] ?? 0;
    const valueB = cohortBValues[def.id] ?? 0;
    const percentileA = computeEmpiricalPercentile(valueA, dist, def.lowerIsBetter);
    const percentileB = computeEmpiricalPercentile(valueB, dist, def.lowerIsBetter);

    const n = dist.length;
    const mean = n > 0 ? dist.reduce((a, v) => a + v, 0) / n : 0;
    // Sample variance (n - 1): after leave-one-out the league is a small sample of true talents.
    const obsVar = n > 1 ? dist.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1) : 0;
    const sampVars = peers
      .map((b, i) => {
        const se = fingerprintMetricSe(def.id, baseVals[i] ?? 0, b.sample, sigmas);
        return se === null ? null : se * se;
      })
      .filter((v): v is number => v !== null);
    const meanSampVar = sampVars.length > 0 ? sampVars.reduce((a, v) => a + v, 0) / sampVars.length : 0;
    const rawTau2 = obsVar - meanSampVar;
    const tau2 = Math.max(rawTau2, 0);
    // tau^2 is "not identifiable" when the league spread is no larger than its own sampling noise.
    const tauIdentifiable = obsVar > 1e-18 && rawTau2 > TAU2_IDENTIFIABLE_FRACTION * obsVar;
    if (obsVar > 1e-18 && !tauIdentifiable && !(options.uncalibrated && CONSTANT_SIGMA_METRICS.has(def.id))) {
      unidentifiedMetrics.push(def.shortLabel);
    }

    const uncalibrated = options.uncalibrated === true && CONSTANT_SIGMA_METRICS.has(def.id);
    const sampleFor = (which: 'a' | 'b') => (which === 'a' ? options.sampleA : options.sampleB);
    const score = (value: number, which: 'a' | 'b') => {
      if (!fingerprintHasData(def.id, sampleFor(which))) {
        // No data is not a value: do not rank the placeholder 0 against the league.
        return { se: null, zSe: null, shrunkPct: 50, empty: true };
      }
      const se = fingerprintMetricSe(def.id, value, sampleFor(which), sigmas);
      const zSe = se !== null && se > 0 ? (value - mean) / se : null;
      if (uncalibrated || obsVar <= 1e-18 || !tauIdentifiable) {
        // Flat league, or a spread we cannot tell from noise: the raw empirical rank (flagged in the caveat).
        return { se, zSe, shrunkPct: computeEmpiricalPercentile(value, dist, def.lowerIsBetter), empty: false };
      }
      const s2 = se !== null ? se * se : 0;
      const b = tau2 / (tau2 + s2);
      const z = (b * (value - mean)) / Math.sqrt(tau2);
      const oriented = def.lowerIsBetter ? -z : z;
      const pct = Math.max(1, Math.min(99, Math.round(normalCdf(oriented) * 100)));
      return { se, zSe, shrunkPct: pct, empty: false };
    };

    const sa = score(valueA, 'a');
    const sb = score(valueB, 'b');
    const rawA = sa.empty ? 50 : percentileA;
    const rawB = sb.empty ? 50 : percentileB;

    const unranked = n === 0;
    let tier: OutlierTier = sa.empty || unranked || uncalibrated ? 'muted' : classifyOutlierTier(sa.shrunkPct);
    let suppressed = false;
    const possA = options.sampleA?.possessions;
    if (obsVar > 1e-18 && !tauIdentifiable && !sa.empty) {
      // A raw rank on an unidentified spread must not manufacture an extreme tier.
      if (tier === 'extreme_high') {
        tier = 'high';
        suppressed = true;
      } else if (tier === 'extreme_low') {
        tier = 'low';
        suppressed = true;
      }
    }
    if (possA !== undefined && possA < minExtreme) {
      if (tier === 'extreme_high') {
        tier = 'high';
        suppressed = true;
      } else if (tier === 'extreme_low') {
        tier = 'low';
        suppressed = true;
      }
    }
    if (tier === 'extreme_high') extremeHighCount++;
    if (tier === 'extreme_low') extremeLowCount++;

    return {
      metricId: def.id,
      label: def.id === 'luckOffDelta' && luck ? luck.metric : def.label,
      shortLabel: def.id === 'luckOffDelta' && luck ? luck.metricShort : def.shortLabel,
      category: def.category,
      format: def.format,
      scope: isShotDiet(def.id) ? shotDietScope : def.id === 'shotShare' ? 'subject' : 'team',
      valueA,
      valueB,
      percentileA: rawA,
      percentileB: rawB,
      shrunkPercentileA: sa.shrunkPct,
      shrunkPercentileB: sb.shrunkPct,
      seA: sa.se,
      seB: sb.se,
      zSeA: sa.zSe,
      zSeB: sb.zSe,
      tier,
      suppressed,
      emptyA: sa.empty,
      emptyB: sb.empty,
      unranked,
      shrinkage: uncalibrated ? 'raw_uncalibrated' : obsVar > 1e-18 && !tauIdentifiable ? 'raw_tau_unidentified' : 'eb',
      uncalibrated,
    };
  });

  const emptyCohorts = [
    ...(items.some((i) => i.emptyA) ? ['Cohort A'] : []),
    ...(items.some((i) => i.emptyB) ? ['Cohort B'] : []),
  ];

  const n = eligible.length;
  const league = options.dataSource ? LEAGUE_NOUN[options.dataSource] : 'loaded dataset';
  const floor = `at least ${minBase} possessions`;
  const rankNote =
    n === 0
      ? `Not ranked: no other player in this ${league} has ${floor} to compare against.`
      : n < MIN_MEANINGFUL_PEERS
        ? `Only ${n} other player${n === 1 ? '' : 's'} in this ${league} ${n === 1 ? 'has' : 'have'} ${floor}: too few for these percentiles to mean much.`
        : `Ranks are within a ${n}-player ${league} (subject excluded), shrunk for sampling error; coarse, not a population norm.`;

  return {
    items,
    extremeHighCount,
    extremeLowCount,
    cohortSize: eligible.length,
    leagueSize: leagueBaselines.length,
    shotDietScope,
    caveat:
      rankNote +
      (unidentifiedMetrics.length > 0
        ? ` For ${unidentifiedMetrics.join(', ')} the league spread is not distinguishable from sampling noise, so the raw rank is shown and extreme tiers are capped.`
        : '') +
      (items.some((i) => i.uncalibrated)
        ? ' Rating and pace ranks are raw and carry no outlier tier: their sampling error is not calibrated for this dataset.'
        : '') +
      (emptyCohorts.length > 0 ? ` ${emptyCohorts.join(' and ')} has no data for some metrics: those are not ranked.` : ''),
  };
}
