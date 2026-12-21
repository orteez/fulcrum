import type { SportPlugin } from '../plugins/sport-plugin.js';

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
  withPps: number;
  withoutPps: number;
  ppsDelta: number;
  withXPps: number;
  withoutXPps: number;
  withEfg: number;
  withoutEfg: number;
  withXEfg: number;
  withoutXEfg: number;
  /** Actual PPS minus Expected PPS in Cohort A ("shooting-luck ghost" gap) */
  luckDeltaWith: number;
  /** Actual PPS minus Expected PPS in Cohort B */
  luckDeltaWithout: number;
  lowSample: boolean;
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
}

/**
 * Computes greedy proportional-flow shot-diet shift vectors from zones losing share
 * (freqDelta < 0) to zones gaining share (freqDelta > 0).
 */
export function computeShiftVectors(
  zones: readonly ZoneSplitStat[],
  minMagnitude = 0.018,
  maxVectors = 4,
): ShiftVector[] {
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
    if (flow >= minMagnitude) {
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
}): DeltaCourtData {
  const {
    plugin,
    cohortAZones,
    cohortBZones,
    centroidA,
    centroidB,
    shotDots = [],
    minZoneAttempts = 12,
  } = params;

  const mapA = new Map(cohortAZones.map((z) => [z.zoneId, z]));
  const mapB = new Map(cohortBZones.map((z) => [z.zoneId, z]));

  const totalWithShots = cohortAZones.reduce((acc, z) => acc + z.attempts, 0);
  const totalWithoutShots = cohortBZones.reduce((acc, z) => acc + z.attempts, 0);

  const zones: ZoneSplitStat[] = plugin.zones.map((def) => {
    const a = mapA.get(def.id);
    const b = mapB.get(def.id);
    const wAtt = a?.attempts ?? 0;
    const woAtt = b?.attempts ?? 0;

    const withFreq = totalWithShots > 0 ? wAtt / totalWithShots : 0;
    const withoutFreq = totalWithoutShots > 0 ? woAtt / totalWithoutShots : 0;

    const withPps = wAtt > 0 ? (a?.points ?? 0) / wAtt : 0;
    const withoutPps = woAtt > 0 ? (b?.points ?? 0) / woAtt : 0;

    const withXPps = wAtt > 0 ? (a?.expectedPoints ?? 0) / wAtt : 0;
    const withoutXPps = woAtt > 0 ? (b?.expectedPoints ?? 0) / woAtt : 0;

    // For shot-level scoring: eFG% == PPS / 2
    const withEfg = withPps / 2;
    const withoutEfg = withoutPps / 2;
    const withXEfg = withXPps / 2;
    const withoutXEfg = withoutXPps / 2;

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
      ppsDelta: withPps - withoutPps,
      withXPps,
      withoutXPps,
      withEfg,
      withoutEfg,
      withXEfg,
      withoutXEfg,
      luckDeltaWith: withPps - withXPps,
      luckDeltaWithout: withoutPps - withoutXPps,
      lowSample: wAtt < minZoneAttempts || woAtt < minZoneAttempts,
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
  };
}
