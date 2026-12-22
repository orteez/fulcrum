import type { RatingSigmas } from '../plugins/sport-plugin.js';

/**
 * Measures the constant-sigma fallbacks of ADR-0019 from a dataset's own stints (Amendment B). Pure: the
 * engine reads the rows, this file only does arithmetic.
 *
 *  - rating / xRating: per-possession SD of (expected) points in pts/100 poss, from stint residuals around the
 *    pooled rate: E[(pts - r * poss)^2] = sigma^2 * poss;
 *  - net = sqrt(2) * rating (offense and defense are independent sides);
 *  - pace: the ratio-estimator SE of pace over paired (game, period, start) windows, times sqrt(possessions
 *    per side), so that SE = pace / sqrt(possessions) as `computeConfidenceHalo` assumes.
 */
export interface CalibrationStint {
  gameId: string;
  period: number;
  startSec: number;
  durationSec: number;
  possessions: number;
  points: number;
  expectedPoints: number;
}

/** Below these an SD estimate is too unstable to replace a documented constant. */
export const MIN_CALIBRATION_GAMES = 30;
export const MIN_CALIBRATION_STINTS = 1000;

export type MeasuredSigmas = Required<RatingSigmas>;

export interface SigmaEstimate {
  sigmas: MeasuredSigmas;
  games: number;
  stints: number;
  possessions: number;
}

export class CalibrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CalibrationError';
  }
}

function perPossessionSd(stints: readonly CalibrationStint[], value: (s: CalibrationStint) => number): number {
  let points = 0;
  let poss = 0;
  for (const s of stints) {
    points += value(s);
    poss += s.possessions;
  }
  const rate = points / poss;
  let ss = 0;
  for (const s of stints) ss += (value(s) - rate * s.possessions) ** 2;
  return 100 * Math.sqrt(ss / poss);
}

function paceSigma(stints: readonly CalibrationStint[], regulationSec: number): number {
  const windows = new Map<string, { y: number; x: number }>();
  for (const s of stints) {
    const key = `${s.gameId}|${s.period}|${s.startSec}`;
    const w = windows.get(key) ?? { y: 0, x: 0 };
    w.y += s.possessions;
    w.x += s.durationSec;
    windows.set(key, w);
  }
  let sumY = 0;
  let sumX = 0;
  for (const w of windows.values()) {
    sumY += w.y;
    sumX += w.x;
  }
  const ratio = sumY / sumX;
  let ss = 0;
  for (const w of windows.values()) ss += (w.y - ratio * w.x) ** 2;
  return (regulationSec * Math.sqrt(ss * (sumY / 2))) / sumX;
}

export function estimateSigmas(stints: readonly CalibrationStint[], opts: { regulationSec: number }): SigmaEstimate {
  const games = new Set(stints.map((s) => s.gameId)).size;
  let possessions = 0;
  let durationSec = 0;
  for (const s of stints) {
    possessions += s.possessions;
    durationSec += s.durationSec;
  }
  if (games < MIN_CALIBRATION_GAMES || stints.length < MIN_CALIBRATION_STINTS) {
    throw new CalibrationError(
      `Too little data to calibrate: ${games} games and ${stints.length} stints (need at least ${MIN_CALIBRATION_GAMES} games and ${MIN_CALIBRATION_STINTS} stints)`,
    );
  }
  const rating = perPossessionSd(stints, (s) => s.points);
  const xRating = perPossessionSd(stints, (s) => s.expectedPoints);
  const sigmas: MeasuredSigmas = {
    rating,
    netRating: Math.SQRT2 * rating,
    xRating,
    xNetRating: Math.SQRT2 * xRating,
    pace: paceSigma(stints, opts.regulationSec),
  };
  if (!(possessions > 0) || !(durationSec > 0) || Object.values(sigmas).some((v) => !Number.isFinite(v) || v <= 0)) {
    throw new CalibrationError('Cannot calibrate: possessions, durations, points or expected points are missing or constant');
  }
  return { sigmas, games, stints: stints.length, possessions };
}
