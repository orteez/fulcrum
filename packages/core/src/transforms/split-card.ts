export type ReliabilityTier = 'high' | 'moderate' | 'noisy';

export interface ConfidenceHalo {
  actual: number;
  expected: number | null;
  luckDelta: number | null;
  /** 95% confidence interval half-width */
  ciHalfWidth: number;
  ciLow: number;
  ciHigh: number;
  reliability: ReliabilityTier;
}

export interface RawTeamTotals {
  possessions: number;
  durationSec: number;
  points: number;
  expectedPoints: number;
  fga: number;
  fgm: number;
  fg3a: number;
  fg3m: number;
  fta: number;
  ftm: number;
  tov: number;
  oreb: number;
}

export interface CohortMetrics {
  label: string;
  possessions: number;
  defPossessions: number;
  durationSec: number;
  offRtg: number;
  defRtg: number;
  netRtg: number;
  xOffRtg: number;
  xDefRtg: number;
  xNetRtg: number;
  pace: number;
  tsPct: number;
  xTsPct: number;
  efgPct: number;
  xEfgPct: number;
  threeFreq: number;
  rimFreq: number;
  luckOffDelta: number;
  luckNetDelta: number;
  reliability: ReliabilityTier;
  halos: Record<string, ConfidenceHalo>;
  customMetrics: Record<string, number>;
}

export function classifyReliability(possessions: number): ReliabilityTier {
  if (possessions >= 350) return 'high';
  if (possessions >= 120) return 'moderate';
  return 'noisy';
}

/**
 * Computes a 95% confidence interval halo around a basketball metric.
 * Variance constants are calibrated to empirical NBA possession-level variance:
 * - Rating (pts/100 poss): σ ≈ 112 pts/100 per possession (√N decay)
 * - Net Rating (off - def): σ ≈ √2 * 112 ≈ 158
 * - Proportion (TS%, eFG%, 3PAr, Rim%): Binomial Wilson-style 1.96 * √(p(1-p)/n)
 * - Pace (poss/48m): σ ≈ 18 / √(minutes / 48)
 */
export function computeConfidenceHalo(
  actual: number,
  expected: number | null,
  sampleSize: number,
  kind: 'rating' | 'net_rating' | 'percent' | 'pace',
): ConfidenceHalo {
  const n = Math.max(sampleSize, 1);
  let ciHalfWidth = 0;

  if (kind === 'rating') {
    ciHalfWidth = 1.96 * (112 / Math.sqrt(n));
  } else if (kind === 'net_rating') {
    ciHalfWidth = 1.96 * (158 / Math.sqrt(n));
  } else if (kind === 'percent') {
    const p = Math.min(0.95, Math.max(0.05, actual));
    ciHalfWidth = 1.96 * Math.sqrt((p * (1 - p)) / n);
  } else if (kind === 'pace') {
    // sampleSize interpreted as possessions; roughly 2 poss per min
    const gamesEquiv = Math.max(n / 100, 0.25);
    ciHalfWidth = 1.96 * (4.5 / Math.sqrt(gamesEquiv));
  }

  return {
    actual,
    expected,
    luckDelta: expected === null ? null : actual - expected,
    ciHalfWidth,
    ciLow: actual - ciHalfWidth,
    ciHigh: actual + ciHalfWidth,
    reliability: classifyReliability(sampleSize),
  };
}

export function buildCohortMetrics(params: {
  label: string;
  off: RawTeamTotals;
  def: RawTeamTotals;
  subjectRimAttempts: number;
  subjectTotalAttempts: number;
}): CohortMetrics {
  const { label, off, def, subjectRimAttempts, subjectTotalAttempts } = params;

  const offPoss = off.possessions;
  const defPoss = def.possessions;

  const offRtg = offPoss > 0 ? (off.points / offPoss) * 100 : 0;
  const xOffRtg = offPoss > 0 ? (off.expectedPoints / offPoss) * 100 : 0;
  const defRtg = defPoss > 0 ? (def.points / defPoss) * 100 : 0;
  const xDefRtg = defPoss > 0 ? (def.expectedPoints / defPoss) * 100 : 0;

  const netRtg = offRtg - defRtg;
  const xNetRtg = xOffRtg - xDefRtg;

  const totalDur = off.durationSec + def.durationSec;
  const pace = totalDur > 0 ? ((offPoss + defPoss) / 2) * (2880 / (totalDur / 2)) : 0;

  const tsa = off.fga + 0.44 * off.fta;
  const tsPct = tsa > 0 ? off.points / (2 * tsa) : 0;
  const xTsPct = tsa > 0 ? off.expectedPoints / (2 * tsa) : 0;

  const efgPct = off.fga > 0 ? (off.fgm + 0.5 * off.fg3m) / off.fga : 0;
  // Expected eFG approximates xPts excluding free throws relative to 2*FGA
  const xNonFtPts = Math.max(0, off.expectedPoints - off.fta * 0.78);
  const xEfgPct = off.fga > 0 ? xNonFtPts / (2 * off.fga) : 0;

  const threeFreq = off.fga > 0 ? off.fg3a / off.fga : 0;
  const rimFreq = subjectTotalAttempts > 0 ? subjectRimAttempts / subjectTotalAttempts : 0;

  const luckOffDelta = offRtg - xOffRtg;
  const luckNetDelta = netRtg - xNetRtg;

  const halos: Record<string, ConfidenceHalo> = {
    netRtg: computeConfidenceHalo(netRtg, xNetRtg, Math.min(offPoss, defPoss || offPoss), 'net_rating'),
    offRtg: computeConfidenceHalo(offRtg, xOffRtg, offPoss, 'rating'),
    defRtg: computeConfidenceHalo(defRtg, xDefRtg, defPoss, 'rating'),
    tsPct: computeConfidenceHalo(tsPct, xTsPct, tsa, 'percent'),
    efgPct: computeConfidenceHalo(efgPct, xEfgPct, off.fga, 'percent'),
    pace: computeConfidenceHalo(pace, null, (offPoss + defPoss) / 2, 'pace'),
    threeFreq: computeConfidenceHalo(threeFreq, null, off.fga, 'percent'),
    rimFreq: computeConfidenceHalo(rimFreq, null, subjectTotalAttempts, 'percent'),
  };

  return {
    label,
    possessions: Math.round(offPoss),
    defPossessions: Math.round(defPoss),
    durationSec: Math.round(totalDur / 2),
    offRtg,
    defRtg,
    netRtg,
    xOffRtg,
    xDefRtg,
    xNetRtg,
    pace,
    tsPct,
    xTsPct,
    efgPct,
    xEfgPct,
    threeFreq,
    rimFreq,
    luckOffDelta,
    luckNetDelta,
    reliability: classifyReliability(offPoss),
    halos,
    customMetrics: {},
  };
}
