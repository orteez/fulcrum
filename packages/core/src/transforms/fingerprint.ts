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

export interface PlayerLeagueBaseline {
  playerId: string;
  metrics: Record<FingerprintMetricId, number>;
}

export interface FingerprintMetricItem {
  metricId: FingerprintMetricId;
  label: string;
  shortLabel: string;
  category: FingerprintCategory;
  format: FingerprintFormat;
  valueA: number;
  valueB: number;
  percentileA: number;
  percentileB: number;
  tier: OutlierTier;
}

export interface OutlierFingerprintData {
  items: FingerprintMetricItem[];
  extremeHighCount: number;
  extremeLowCount: number;
  cohortSize: number;
}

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

/**
 * Builds the 16-metric Outlier Fingerprint Strip comparing Cohort A and Cohort B
 * against pre-computed league player baselines.
 */
export function computeOutlierFingerprint(
  cohortAValues: Record<FingerprintMetricId, number>,
  cohortBValues: Record<FingerprintMetricId, number>,
  leagueBaselines: readonly PlayerLeagueBaseline[],
): OutlierFingerprintData {
  let extremeHighCount = 0;
  let extremeLowCount = 0;

  const items: FingerprintMetricItem[] = FINGERPRINT_METRICS.map((def) => {
    const dist = leagueBaselines.map((b) => b.metrics[def.id]);
    const valueA = cohortAValues[def.id];
    const valueB = cohortBValues[def.id];
    const percentileA = computeEmpiricalPercentile(valueA, dist, def.lowerIsBetter);
    const percentileB = computeEmpiricalPercentile(valueB, dist, def.lowerIsBetter);
    const tier = classifyOutlierTier(percentileA);
    if (tier === 'extreme_high') extremeHighCount++;
    if (tier === 'extreme_low') extremeLowCount++;

    return {
      metricId: def.id,
      label: def.label,
      shortLabel: def.shortLabel,
      category: def.category,
      format: def.format,
      valueA,
      valueB,
      percentileA,
      percentileB,
      tier,
    };
  });

  return {
    items,
    extremeHighCount,
    extremeLowCount,
    cohortSize: leagueBaselines.length,
  };
}
