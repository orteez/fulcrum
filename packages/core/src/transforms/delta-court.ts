import type { SportPlugin } from '../plugins/sport-plugin.js';
import { zCritical } from '../stats/inference.js';

export interface ZoneRawAggregate {
  zoneId: string;
  attempts: number;
  makes: number;
  points: number;
  expectedPoints: number;
  isThree: boolean;
}

export interface ZoneSplitStat {
  zoneId: string;
  label: string;
  shortLabel: string;
  cx: number;
  cy: number;
  isThree: boolean;
  path: string;
  withAttempts: number;
  withoutAttempts: number;
  withFreq: number;
  withoutFreq: number;
  /** Share delta: withFreq - withoutFreq (e.g. +0.06 means +6% of shot diet) */
  freqDelta: number;
  /**
   * Per-shot scoring. `null` means NO DATA (zero attempts in that cohort), never 0:
   * a zero-attempt zone must not be painted as "scored nothing".
   */
  withPps: number | null;
  withoutPps: number | null;
  /** Raw difference of PPS; null when either cohort has no attempts. */
  ppsDelta: number | null;
  /**
   * PPS difference after empirical-Bayes shrinking each cohort toward the LEAGUE zone PPS (prior strength
   * `ppsShrinkK`), so a thin cohort is pulled to what the league does from that zone, not toward a mean
   * that contains both cohorts (which only attenuated the delta). Display value only: the significance
   * test (`ppsZ`) is on the unshrunk difference.
   */
  ppsDeltaShrunk: number | null;
  withXPps: number | null;
  withoutXPps: number | null;
  withEfg: number | null;
  withoutEfg: number | null;
  withXEfg: number | null;
  withoutXEfg: number | null;
  /** Actual PPS minus Expected PPS in Cohort A ("shooting-luck ghost" gap); null with no attempts */
  luckDeltaWith: number | null;
  /** Actual PPS minus Expected PPS in Cohort B; null with no attempts */
  luckDeltaWithout: number | null;
  lowSample: boolean;
  /** Either cohort took zero shots here: nothing to compare. */
  noData: boolean;
  /** Two-proportion z of the shot-share change (pooled null). 0 when untested. */
  freqZ: number;
  /** Shot-share change survives the family-wise (Bonferroni over tested zones) z-test. */
  freqSignificant: boolean;
  /** z of the PPS difference (binomial make variance x shot value^2). 0 when untested. */
  ppsZ: number;
  ppsSignificant: boolean;
}

export interface ShiftVector {
  fromZoneId: string;
  toZoneId: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  /** Share of total shot diet transferred (0..1) */
  magnitude: number;
  label: string;
}

export interface CentroidShift {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  distanceFt: number;
}

export interface ShotDot {
  x: number;
  y: number;
  made: boolean;
  value: number;
  expectedValue: number;
  cohort: 'a' | 'b';
  zoneId: string;
}

export interface DeltaCourtData {
  zones: ZoneSplitStat[];
  shiftVectors: ShiftVector[];
  centroidShift: CentroidShift | null;
  totalWithShots: number;
  totalWithoutShots: number;
  shotDots: ShotDot[];
  /** How zone emphasis / vectors were gated (ADR-0019). */
  significance: {
    zonesTested: number;
    /** Per-zone two-sided level after Bonferroni over `zonesTested`. */
    alphaPerZone: number;
    zCrit: number;
    minZoneAttempts: number;
    ppsShrinkK: number;
    /**
     * Number of simultaneous z-tests the Bonferroni correction covers: a share test AND a PPS test per
     * tested zone (`2 x zonesTested`). Both critical values use it (they used to be sized for one test).
     */
    familySize: number;
    /** What per-zone PPS is shrunk toward: the league zone PPS, or the pooled cohorts if none was supplied. */
    ppsShrinkTarget: 'league' | 'pooled_cohorts';
  };
}

/**
 * Computes greedy proportional-flow shot-diet shift vectors from zones losing share to zones
 * gaining share. A vector is drawn only when at least one endpoint's share change is statistically
 * distinguishable from noise (`freqSignificant`, family-wise controlled over the tested zones), so
 * a random split of one cohort almost never draws arrows (ADR-0019). A significant gain is usually
 * funded by many individually-noisy losses, hence one significant endpoint is enough.
 */
export function computeShiftVectors(
  zones: readonly ZoneSplitStat[],
  minMagnitude = 0.018,
  maxVectors = 4,
): ShiftVector[] {
  if (!zones.some((z) => z.freqSignificant)) return [];
  const sources = zones
    .filter((z) => z.freqDelta < -0.005)
    .map((z) => ({ zone: z, remaining: -z.freqDelta }))
    .sort((a, b) => b.remaining - a.remaining);

  const sinks = zones
    .filter((z) => z.freqDelta > 0.005)
    .map((z) => ({ zone: z, remaining: z.freqDelta }))
    .sort((a, b) => b.remaining - a.remaining);

  const vectors: ShiftVector[] = [];
  let si = 0;
  let ti = 0;

  while (si < sources.length && ti < sinks.length && vectors.length < maxVectors * 2) {
    const src = sources[si];
    const snk = sinks[ti];
    if (!src || !snk) break;

    const flow = Math.min(src.remaining, snk.remaining);
    if (flow >= minMagnitude && (src.zone.freqSignificant || snk.zone.freqSignificant)) {
      vectors.push({
        fromZoneId: src.zone.zoneId,
        toZoneId: snk.zone.zoneId,
        fromX: src.zone.cx,
        fromY: src.zone.cy,
        toX: snk.zone.cx,
        toY: snk.zone.cy,
        magnitude: Number(flow.toFixed(4)),
        label: `+${(flow * 100).toFixed(1)} pp`,
      });
    }

    src.remaining -= flow;
    snk.remaining -= flow;
    if (src.remaining < 0.002) si++;
    if (snk.remaining < 0.002) ti++;
  }

  return vectors.sort((a, b) => b.magnitude - a.magnitude).slice(0, maxVectors);
}

/** Prior strength (in attempts) for shrinking per-zone PPS toward the league zone PPS. */
export const PPS_SHRINK_K = 20;
/** Zones with fewer attempts than this in either cohort are `lowSample` and never tested. */
export const DEFAULT_MIN_ZONE_ATTEMPTS = 30;
const FAMILY_ALPHA = 0.05;

/**
 * Pure transform combining raw zone aggregates from Cohort A and Cohort B into
 * complete WOWY Delta Court geometry, deltas, shift vectors, and luck gaps.
 */
export function computeDeltaCourtData(params: {
  plugin: SportPlugin;
  cohortAZones: readonly ZoneRawAggregate[];
  cohortBZones: readonly ZoneRawAggregate[];
  centroidA: { x: number; y: number; count: number } | null;
  centroidB: { x: number; y: number; count: number } | null;
  shotDots?: readonly ShotDot[];
  minZoneAttempts?: number;
  /** League points-per-shot by zone id (the EB prior for `ppsDeltaShrunk`). */
  leagueZonePps?: Readonly<Record<string, number>>;
}): DeltaCourtData {
  const {
    plugin,
    cohortAZones,
    cohortBZones,
    centroidA,
    centroidB,
    shotDots = [],
    minZoneAttempts = DEFAULT_MIN_ZONE_ATTEMPTS,
    leagueZonePps,
  } = params;

  const mapA = new Map(cohortAZones.map((z) => [z.zoneId, z]));
  const mapB = new Map(cohortBZones.map((z) => [z.zoneId, z]));

  const totalWithShots = cohortAZones.reduce((acc, z) => acc + z.attempts, 0);
  const totalWithoutShots = cohortBZones.reduce((acc, z) => acc + z.attempts, 0);

  // Zones eligible for inference: enough shots in BOTH cohorts. Bonferroni over that family.
  const testable = plugin.zones.filter((def) => {
    return (mapA.get(def.id)?.attempts ?? 0) >= minZoneAttempts && (mapB.get(def.id)?.attempts ?? 0) >= minZoneAttempts;
  }).length;
  // Each tested zone gets a share z-test AND a PPS z-test: the family is 2 x testable.
  const familySize = 2 * testable;
  const alphaPerZone = FAMILY_ALPHA / Math.max(1, familySize);
  const zCrit = zCritical(alphaPerZone);

  const zones: ZoneSplitStat[] = plugin.zones.map((def) => {
    const a = mapA.get(def.id);
    const b = mapB.get(def.id);
    const wAtt = a?.attempts ?? 0;
    const woAtt = b?.attempts ?? 0;

    const withFreq = totalWithShots > 0 ? wAtt / totalWithShots : 0;
    const withoutFreq = totalWithoutShots > 0 ? woAtt / totalWithoutShots : 0;

    const hasA = wAtt > 0;
    const hasB = woAtt > 0;
    const withPps = hasA ? (a?.points ?? 0) / wAtt : null;
    const withoutPps = hasB ? (b?.points ?? 0) / woAtt : null;
    const withXPps = hasA ? (a?.expectedPoints ?? 0) / wAtt : null;
    const withoutXPps = hasB ? (b?.expectedPoints ?? 0) / woAtt : null;

    // For shot-level scoring: eFG% == PPS / scoring unit (2 in basketball).
    const half = (v: number | null) => (v === null ? null : v / plugin.scoringUnit);
    const diff = (x: number | null, y: number | null) => (x === null || y === null ? null : x - y);

    // Empirical-Bayes shrinkage of each cohort's PPS toward the league zone PPS (pooled cohorts only
    // when no league prior is available).
    const pooledAtt = wAtt + woAtt;
    const pooledPps = pooledAtt > 0 ? ((a?.points ?? 0) + (b?.points ?? 0)) / pooledAtt : 0;
    const prior = leagueZonePps?.[def.id];
    const priorPps = prior !== undefined && Number.isFinite(prior) ? prior : pooledPps;
    const shrunk = (pts: number, att: number) => (pts + PPS_SHRINK_K * priorPps) / (att + PPS_SHRINK_K);
    const ppsDeltaShrunk =
      hasA && hasB ? shrunk(a?.points ?? 0, wAtt) - shrunk(b?.points ?? 0, woAtt) : null;

    const isTestable = wAtt >= minZoneAttempts && woAtt >= minZoneAttempts;
    let freqZ = 0;
    let ppsZ = 0;
    if (isTestable && totalWithShots > 0 && totalWithoutShots > 0) {
      const pPool = (wAtt + woAtt) / (totalWithShots + totalWithoutShots);
      const se0 = Math.sqrt(pPool * (1 - pPool) * (1 / totalWithShots + 1 / totalWithoutShots));
      freqZ = se0 > 0 ? (withFreq - withoutFreq) / se0 : 0;

      const shotValue = def.isThree ? plugin.scoringUnit + 1 : plugin.scoringUnit;
      const makeP = Math.min(0.99, Math.max(0.01, pooledAtt > 0 ? pooledPps / shotValue : 0.5));
      const sePps = shotValue * Math.sqrt(makeP * (1 - makeP) * (1 / wAtt + 1 / woAtt));
      ppsZ = sePps > 0 && withPps !== null && withoutPps !== null ? (withPps - withoutPps) / sePps : 0;
    }

    return {
      zoneId: def.id,
      label: def.label,
      shortLabel: def.shortLabel,
      cx: def.cx,
      cy: def.cy,
      isThree: def.isThree,
      path: def.path,
      withAttempts: wAtt,
      withoutAttempts: woAtt,
      withFreq,
      withoutFreq,
      freqDelta: withFreq - withoutFreq,
      withPps,
      withoutPps,
      ppsDelta: diff(withPps, withoutPps),
      ppsDeltaShrunk,
      withXPps,
      withoutXPps,
      withEfg: half(withPps),
      withoutEfg: half(withoutPps),
      withXEfg: half(withXPps),
      withoutXEfg: half(withoutXPps),
      luckDeltaWith: diff(withPps, withXPps),
      luckDeltaWithout: diff(withoutPps, withoutXPps),
      lowSample: wAtt < minZoneAttempts || woAtt < minZoneAttempts,
      noData: !hasA || !hasB,
      freqZ,
      freqSignificant: isTestable && Math.abs(freqZ) >= zCrit,
      ppsZ,
      ppsSignificant: isTestable && Math.abs(ppsZ) >= zCrit,
    };
  });

  const shiftVectors = computeShiftVectors(zones);

  let centroidShift: CentroidShift | null = null;
  if (centroidA && centroidB && centroidA.count > 0 && centroidB.count > 0) {
    centroidShift = {
      fromX: centroidB.x,
      fromY: centroidB.y,
      toX: centroidA.x,
      toY: centroidA.y,
      distanceFt: Math.hypot(centroidA.x - centroidB.x, centroidA.y - centroidB.y),
    };
  }

  return {
    zones,
    shiftVectors,
    centroidShift,
    totalWithShots,
    totalWithoutShots,
    shotDots: [...shotDots],
    significance: {
      zonesTested: testable,
      alphaPerZone,
      zCrit,
      minZoneAttempts,
      ppsShrinkK: PPS_SHRINK_K,
      familySize,
      ppsShrinkTarget: leagueZonePps ? 'league' : 'pooled_cohorts',
    },
  };
}
