import type { FingerprintMetricItem } from '@fulcrum/core';

/**
 * Whether a bigger number is good, bad, or simply different. Style metrics (pace, shot diet, usage,
 * luck) are NEUTRAL: a higher 3PAr or lower pace is a description, not a verdict, so they must never be
 * painted with the good/bad diverging colours.
 */
export type Valence = 'good_high' | 'good_low' | 'neutral';

export const METRIC_VALENCE: Readonly<Record<string, Valence>> = {
  netRtg: 'good_high',
  xNetRtg: 'good_high',
  offRtg: 'good_high',
  xOffRtg: 'good_high',
  defRtg: 'good_low',
  xDefRtg: 'good_low',
  tsPct: 'good_high',
  efgPct: 'good_high',
  pace: 'neutral',
  threeFreq: 'neutral',
  rimFreq: 'neutral',
  paintFreq: 'neutral',
  midFreq: 'neutral',
  corner3Freq: 'neutral',
  atb3Freq: 'neutral',
  shotShare: 'neutral',
  luckOffDelta: 'neutral',
};

export function valenceOf(metricId: string): Valence {
  return METRIC_VALENCE[metricId] ?? 'neutral';
}

export type DeltaTone = 'pos' | 'neg' | 'neutral';

/** Colour tone for a signed A-minus-B delta of `metricId`. Neutral metrics never get pos/neg. */
export function deltaTone(metricId: string, delta: number, epsilon = 1e-9): DeltaTone {
  const v = valenceOf(metricId);
  if (v === 'neutral' || Math.abs(delta) <= epsilon) return 'neutral';
  const good = v === 'good_high' ? delta > 0 : delta < 0;
  return good ? 'pos' : 'neg';
}

/** Direction glyph that works without colour. */
export function directionGlyph(delta: number | null, epsilon = 1e-9): '▲' | '▼' | '–' {
  if (delta === null) return '–';
  if (Math.abs(delta) <= epsilon) return '–';
  return delta > 0 ? '▲' : '▼';
}

export type FingerprintTone = 'pos' | 'neg' | 'neutral-high' | 'neutral-low' | 'muted' | 'mild-pos' | 'mild-neg' | 'mild-neutral';

/** Tier styling for a fingerprint cell; neutral metrics get hue-free "unusually high/low" emphasis. */
export function fingerprintTone(item: Pick<FingerprintMetricItem, 'metricId' | 'tier'>): FingerprintTone {
  const neutral = valenceOf(item.metricId) === 'neutral';
  switch (item.tier) {
    case 'extreme_high':
      return neutral ? 'neutral-high' : 'pos';
    case 'extreme_low':
      return neutral ? 'neutral-low' : 'neg';
    case 'high':
      return neutral ? 'mild-neutral' : 'mild-pos';
    case 'low':
      return neutral ? 'mild-neutral' : 'mild-neg';
    default:
      return 'muted';
  }
}

export interface FingerprintSummary {
  elite: number;
  weak: number;
  unusualHigh: number;
  unusualLow: number;
}

/** Elite/weak counts only count valenced metrics; neutral extremes are reported as "unusual" style. */
export function summarizeFingerprint(
  items: ReadonlyArray<Pick<FingerprintMetricItem, 'metricId' | 'tier'>>,
): FingerprintSummary {
  const s: FingerprintSummary = { elite: 0, weak: 0, unusualHigh: 0, unusualLow: 0 };
  for (const it of items) {
    const neutral = valenceOf(it.metricId) === 'neutral';
    if (it.tier === 'extreme_high') {
      if (neutral) s.unusualHigh++;
      else s.elite++;
    }
    if (it.tier === 'extreme_low') {
      if (neutral) s.unusualLow++;
      else s.weak++;
    }
  }
  return s;
}
