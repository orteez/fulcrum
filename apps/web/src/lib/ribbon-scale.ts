import type { SportPlugin } from '@fulcrum/core';

export interface PeriodSpan {
  label: string;
  startSec: number;
  endSec: number;
  overtime: boolean;
}

type PeriodConfig = Pick<SportPlugin, 'periodDurationSec' | 'regulationPeriods' | 'overtimePeriodDurationSec' | 'periodLabel'>;

export function regulationSec(plugin: PeriodConfig): number {
  return plugin.periodDurationSec * plugin.regulationPeriods;
}

/** Period boundaries covering `maxEndSec`, including overtime periods when the data runs past regulation. */
export function periodSpans(maxEndSec: number, plugin: PeriodConfig): PeriodSpan[] {
  const spans: PeriodSpan[] = [];
  for (let i = 0; i < plugin.regulationPeriods; i++) {
    spans.push({
      label: `${plugin.periodLabel}${i + 1}`,
      startSec: i * plugin.periodDurationSec,
      endSec: (i + 1) * plugin.periodDurationSec,
      overtime: false,
    });
  }
  let end = regulationSec(plugin);
  let ot = 1;
  while (end < maxEndSec - 1e-6) {
    spans.push({ label: `OT${ot}`, startSec: end, endSec: end + plugin.overtimePeriodDurationSec, overtime: true });
    end += plugin.overtimePeriodDurationSec;
    ot++;
  }
  return spans;
}

/** Axis length: regulation, extended to the end of the last overtime period that contains data. */
export function gameAxisLengthSec(maxEndSec: number, plugin: PeriodConfig): number {
  const spans = periodSpans(maxEndSec, plugin);
  return spans[spans.length - 1]?.endSec ?? regulationSec(plugin);
}

/** `Q2 7:42` (time remaining in the period) or `OT1 3:10`; handles overtime without hardcoded 720s. */
export function formatClock(absSec: number, plugin: PeriodConfig): string {
  const reg = regulationSec(plugin);
  const clamped = Math.max(0, absSec);
  let label: string;
  let remaining: number;
  if (clamped < reg) {
    const idx = Math.floor(clamped / plugin.periodDurationSec);
    label = `${plugin.periodLabel}${idx + 1}`;
    remaining = plugin.periodDurationSec - (clamped - idx * plugin.periodDurationSec);
  } else {
    const idx = Math.floor((clamped - reg) / plugin.overtimePeriodDurationSec);
    label = `OT${idx + 1}`;
    remaining = plugin.overtimePeriodDurationSec - (clamped - reg - idx * plugin.overtimePeriodDurationSec);
  }
  const rem = Math.max(0, remaining);
  const m = Math.floor(rem / 60);
  const s = Math.floor(rem % 60);
  return `${label} ${m}:${String(s).padStart(2, '0')}`;
}

/** One pace domain shared by the game timeline and the season view (poss per 48 minutes). */
export const PACE_DOMAIN: readonly [number, number] = [70, 130];
export const PACE_TICKS: readonly number[] = [70, 90, 110, 130];

export interface PaceBar {
  height: number;
  /** Set when the true value lies outside PACE_DOMAIN and the bar was clamped. */
  clipped: 'low' | 'high' | null;
}

/** Linear pace -> bar height with a zero baseline at the domain minimum, so heights are comparable. */
export function paceToBar(pace: number, maxHeight: number): PaceBar {
  const [lo, hi] = PACE_DOMAIN;
  const t = (pace - lo) / (hi - lo);
  const clamped = Math.max(0, Math.min(1, t));
  return {
    height: Math.max(1, clamped * maxHeight),
    clipped: t < 0 ? 'low' : t > 1 ? 'high' : null,
  };
}

/**
 * Small samples (a 15-second stint) are marked with a hatch overlay, large samples (a whole game) are
 * drawn plain. The state is a pattern, never an opacity fade (AGENTS rule 18, ADR-0021 amendment).
 * Same function for both views; only `fullAt` (possessions needed for a plain bar) differs.
 */
export function isLowPossessionSample(possessions: number, fullAt: number): boolean {
  return fullAt > 0 && possessions < fullAt;
}
