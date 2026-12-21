import { normalCdf } from '../stats/inference.js';
import { NET_RATING_SIGMA, PACE_SIGMA_PER_SQRT_POSS, RATING_SIGMA, type MetricScope } from './split-card.js';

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

export const FINGERPRINT_METRICS = [
  { id: 'netRtg', label: 'Net Rating', shortLabel: 'NetRtg', category: 'impact', format: 'signed', lowerIsBetter: false },
  { id: 'offRtg', label: 'Offensive Rating', shortLabel: 'OffRtg', category: 'impact', format: 'rating', lowerIsBetter: false },
  { id: 'defRtg', label: 'Defensive Rating', shortLabel: 'DefRtg', category: 'impact', format: 'rating', lowerIsBetter: true },
  { id: 'xNetRtg', label: 'Expected Net Rating', shortLabel: 'xNet', category: 'impact', format: 'signed', lowerIsBetter: false },
  { id: 'xOffRtg', label: 'Expected Off Rating', shortLabel: 'xOff', category: 'impact', format: 'rating', lowerIsBetter: false },
  { id: 'xDefRtg', label: 'Expected Def Rating', shortLabel: 'xDef', category: 'impact', format: 'rating', lowerIsBetter: true },
  { id: 'pace', label: 'Pace (poss/48m)', shortLabel: 'Pace', category: 'impact', format: 'pace', lowerIsBetter: false },
  { id: 'tsPct', label: 'True Shooting %', shortLabel: 'TS%', category: 'efficiency', format: 'percent', lowerIsBetter: false },
  { id: 'efgPct', label: 'Effective FG %', shortLabel: 'eFG%', category: 'efficiency', format: 'percent', lowerIsBetter: false },
  { id: 'luckOffDelta', label: 'Shooting Luck Δ', shortLabel: 'LuckΔ', category: 'efficiency', format: 'signed', lowerIsBetter: false },
  { id: 'shotShare', label: 'Team Shot Share', shortLabel: 'Shot%', category: 'efficiency', format: 'percent', lowerIsBetter: false },
  { id: 'rimFreq', label: 'Restricted Area %', shortLabel: 'Rim%', category: 'shot_diet', format: 'percent', lowerIsBetter: false },
  { id: 'paintFreq', label: 'Paint (Non-RA) %', shortLabel: 'Paint%', category: 'shot_diet', format: 'percent', lowerIsBetter: false },
  { id: 'midFreq', label: 'Mid-Range %', shortLabel: 'Mid%', category: 'shot_diet', format: 'percent', lowerIsBetter: false },
  { id: 'corner3Freq', label: 'Corner 3 %', shortLabel: 'C3%', category: 'shot_diet', format: 'percent', lowerIsBetter: false },
  { id: 'atb3Freq', label: 'Above-the-Break 3 %', shortLabel: 'ATB3%', category: 'shot_diet', format: 'percent', lowerIsBetter: false },
] as const;

export type FingerprintMetricId = (typeof FINGERPRINT_METRICS)[number]['id'];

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
  /** True when an extreme tier was downgraded for lack of possessions. */
  suppressed: boolean;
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
}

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

const SHOT_DIET_IDS: ReadonlySet<FingerprintMetricId> = new Set([
  'rimFreq',
  'paintFreq',
  'midFreq',
  'corner3Freq',
  'atb3Freq',
]);

/** Approximate sampling SE of a fingerprint metric given its sample (null if the sample is unknown). */
export function fingerprintMetricSe(
  id: FingerprintMetricId,
  value: number,
  sample: FingerprintSample | undefined,
): number | null {
  if (!sample) return null;
  const binom = (p: number, n: number) => (n > 0 ? Math.sqrt((Math.min(0.99, Math.max(0.01, p)) * (1 - Math.min(0.99, Math.max(0.01, p)))) / n) : null);
  const poss = Math.max(sample.possessions, 0);
  switch (id) {
    case 'netRtg':
    case 'xNetRtg':
      return poss > 0 ? NET_RATING_SIGMA / Math.sqrt(poss) : null;
    case 'offRtg':
    case 'defRtg':
    case 'xOffRtg':
    case 'xDefRtg':
    case 'luckOffDelta':
      return poss > 0 ? RATING_SIGMA / Math.sqrt(poss) : null;
    case 'pace':
      return poss > 0 ? PACE_SIGMA_PER_SQRT_POSS / Math.sqrt(poss) : null;
    case 'tsPct':
    case 'efgPct':
    case 'shotShare':
      return binom(value, sample.fga);
    default:
      return SHOT_DIET_IDS.has(id) ? binom(value, sample.shots) : null;
  }
}

/**
 * Builds the 16-metric Outlier Fingerprint Strip comparing Cohort A and Cohort B against league
 * baselines, with sampling-error-aware scoring (ADR-0019):
 * - the subject is left out of the baseline and low-possession players are dropped;
 * - each cohort value is shrunk toward the league mean by tau^2 / (tau^2 + se^2), where tau^2 is the
 *   league's true-talent variance (observed variance minus mean sampling variance);
 * - the tier comes from the shrunk percentile, and extreme tiers are suppressed below a possession floor.
 * A league of ~24 players is a coarse yardstick: percentiles describe rank within this synthetic
 * league, not a population norm.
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

  const items: FingerprintMetricItem[] = FINGERPRINT_METRICS.map((def) => {
    const useTeamDiet = SHOT_DIET_IDS.has(def.id) && shotDietScope === 'team';
    const baseVals = eligible.map((b) => (useTeamDiet ? b.teamShotDiet?.[def.id] ?? b.metrics[def.id] : b.metrics[def.id]));
    const dist = baseVals;
    const valueA = cohortAValues[def.id];
    const valueB = cohortBValues[def.id];
    const percentileA = computeEmpiricalPercentile(valueA, dist, def.lowerIsBetter);
    const percentileB = computeEmpiricalPercentile(valueB, dist, def.lowerIsBetter);

    const n = dist.length;
    const mean = n > 0 ? dist.reduce((a, v) => a + v, 0) / n : 0;
    const obsVar = n > 1 ? dist.reduce((a, v) => a + (v - mean) ** 2, 0) / n : 0;
    const sampVars = eligible
      .map((b, i) => {
        const se = fingerprintMetricSe(def.id, baseVals[i] ?? 0, b.sample);
        return se === null ? null : se * se;
      })
      .filter((v): v is number => v !== null);
    const meanSampVar = sampVars.length > 0 ? sampVars.reduce((a, v) => a + v, 0) / sampVars.length : 0;
    const tau2 = Math.max(obsVar - meanSampVar, 0);

    const sampleFor = (which: 'a' | 'b') => (which === 'a' ? options.sampleA : options.sampleB);
    const score = (value: number, which: 'a' | 'b') => {
      const se = fingerprintMetricSe(def.id, value, sampleFor(which));
      const zSe = se !== null && se > 0 ? (value - mean) / se : null;
      if (obsVar <= 1e-18) {
        // Degenerate (flat) league distribution: fall back to the empirical rank.
        return { se, zSe, shrunkPct: computeEmpiricalPercentile(value, dist, def.lowerIsBetter) };
      }
      const s2 = se !== null ? se * se : 0;
      const b = tau2 > 0 ? tau2 / (tau2 + s2) : 0;
      const z = tau2 > 0 ? (b * (value - mean)) / Math.sqrt(tau2) : 0;
      const oriented = def.lowerIsBetter ? -z : z;
      const pct = Math.max(1, Math.min(99, Math.round(normalCdf(oriented) * 100)));
      return { se, zSe, shrunkPct: pct };
    };

    const sa = score(valueA, 'a');
    const sb = score(valueB, 'b');

    let tier = classifyOutlierTier(sa.shrunkPct);
    let suppressed = false;
    const possA = options.sampleA?.possessions;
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
      label: def.label,
      shortLabel: def.shortLabel,
      category: def.category,
      format: def.format,
      scope: SHOT_DIET_IDS.has(def.id) ? shotDietScope : def.id === 'shotShare' ? 'subject' : 'team',
      valueA,
      valueB,
      percentileA,
      percentileB,
      shrunkPercentileA: sa.shrunkPct,
      shrunkPercentileB: sb.shrunkPct,
      seA: sa.se,
      seB: sb.se,
      zSeA: sa.zSe,
      zSeB: sb.zSe,
      tier,
      suppressed,
    };
  });

  return {
    items,
    extremeHighCount,
    extremeLowCount,
    cohortSize: eligible.length,
    leagueSize: leagueBaselines.length,
    shotDietScope,
    caveat: `Ranks are within a ${eligible.length}-player synthetic league (subject excluded), shrunk for sampling error; coarse, not a population norm.`,
  };
}
