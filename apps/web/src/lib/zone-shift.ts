import type { ZoneSplitStat } from '@fulcrum/core';

export type CourtMode = 'freq' | 'pps';

export interface ZoneNet {
  zoneId: string;
  label: string;
  shortLabel: string;
  /** Signed A-minus-B value for the active mode (share fraction or PPS). */
  /** `null` = no defined value (no attempts in one cohort). */
  value: number | null;
  kind: 'gain' | 'loss' | 'flat';
  hasData: boolean;
}

const FLAT_FREQ = 0.005;
const FLAT_PPS = 0.02;

export function zoneHasData(
  z: Pick<ZoneSplitStat, 'withAttempts' | 'withoutAttempts'> & { noData?: boolean },
): boolean {
  return !z.noData && (z.withAttempts > 0 || z.withoutAttempts > 0);
}

/**
 * Net gain/loss per zone. Replaces from->to flow arrows, which implied a pairing between zones that
 * the shot-share data does not contain (shares only tell us each zone's net change).
 */
export function zoneNetShifts(zones: readonly ZoneSplitStat[], mode: CourtMode): ZoneNet[] {
  return zones.map((z) => {
    const value = mode === 'freq' ? z.freqDelta : z.ppsDelta;
    const flat = mode === 'freq' ? FLAT_FREQ : FLAT_PPS;
    const hasData = zoneHasData(z) && value !== null;
    return {
      zoneId: z.zoneId,
      label: z.label,
      shortLabel: z.shortLabel,
      value,
      kind: !hasData || value === null || Math.abs(value) < flat ? 'flat' : value > 0 ? 'gain' : 'loss',
      hasData,
    };
  });
}

/** The zones that get a numeric label: the largest |net change| with data, capped to avoid clutter. */
export function pickLabelledZones(nets: readonly ZoneNet[], max = 6): Set<string> {
  return new Set(
    [...nets]
      .filter((n) => n.hasData)
      .sort((a, b) => Math.abs(b.value ?? 0) - Math.abs(a.value ?? 0) || a.zoneId.localeCompare(b.zoneId))
      .slice(0, max)
      .map((n) => n.zoneId),
  );
}

/** Zone with the biggest shot-share change; prefers well-sampled zones, falls back to any with data. */
export function topChangedZone(zones: readonly ZoneSplitStat[]): ZoneSplitStat | undefined {
  const byShift = (a: ZoneSplitStat, b: ZoneSplitStat) =>
    Math.abs(b.freqDelta) - Math.abs(a.freqDelta) || a.zoneId.localeCompare(b.zoneId);
  const withData = zones.filter(zoneHasData);
  const sampled = withData.filter((z) => !z.lowSample);
  return [...(sampled.length > 0 ? sampled : withData)].sort(byShift)[0];
}

/** Share-of-shots delta in percentage points, e.g. `+9.0 pp` (never `%`). */
export function formatPp(fractionDelta: number, digits = 1): string {
  const v = fractionDelta * 100;
  return `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(digits)} pp`;
}

export function formatSignedNumber(v: number | null, digits = 2): string {
  if (v === null) return 'n/a';
  return `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(digits)}`;
}
