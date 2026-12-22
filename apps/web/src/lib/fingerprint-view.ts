import type { FingerprintMetricItem } from '@fulcrum/core';

/** Plain-language population for a fingerprint metric (`scope`): never left to a tooltip. */
export function scopeWords(scope: FingerprintMetricItem['scope']): string {
  return scope === 'team' ? 'on-court team population' : "the subject's own events";
}

/**
 * Visible (not hover-only) explanation of one fingerprint cell: population, sampling-error z, and why an
 * extreme tier was suppressed. The same strings feed the selected-metric footer and the cell's
 * accessible description (AGENTS rule 19).
 */
export function fingerprintDetailLines(item: FingerprintMetricItem): string[] {
  const lines = [`Population: ${scopeWords(item.scope)}.`];
  if (item.unranked) return [...lines, 'Not ranked: no other players to compare with.'];
  lines.push(`Shown rank P${item.shrunkPercentileA} is shrunk for sampling error (raw rank P${item.percentileA}).`);
  if (item.zSeA !== null && Number.isFinite(item.zSeA)) {
    lines.push(`${item.zSeA >= 0 ? '+' : '−'}${Math.abs(item.zSeA).toFixed(1)} standard errors from the league average.`);
  }
  if (item.uncalibrated) {
    lines.push('Raw rank with no outlier tier: the sampling error of this metric is not calibrated for this dataset.');
  }
  if (item.suppressed) {
    lines.push('Extreme tier suppressed: too few possessions to call this value an outlier.');
  }
  return lines;
}

/** `n/a` for a cohort with no possessions behind the metric; never a rank or value for an empty group. */
export function fingerprintCellText(valueText: string, empty: boolean): string {
  return empty ? 'n/a' : valueText;
}
