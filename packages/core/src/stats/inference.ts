/**
 * Pure, dependency-free inference primitives shared by every transform (ADR-0019).
 * Nothing here knows about basketball: ratio-estimator variances, normal tails,
 * Wilson intervals and Benjamini-Hochberg false-discovery-rate control.
 */

export const Z_95 = 1.959963984540054;

/** Standard normal CDF via the Abramowitz-Stegun 7.1.26 erf approximation (|err| < 1.5e-7). */
export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = 1 - poly * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** Two-sided p-value for a standard-normal test statistic. */
export function twoSidedP(z: number): number {
  if (!Number.isFinite(z)) return z === 0 ? 1 : 0;
  return Math.min(1, Math.max(0, 2 * (1 - normalCdf(Math.abs(z)))));
}

/** Inverse standard normal CDF (Acklam's rational approximation, |rel err| < 1.2e-9). */
export function normalQuantile(p: number): number {
  if (p <= 0) return Number.NEGATIVE_INFINITY;
  if (p >= 1) return Number.POSITIVE_INFINITY;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pLow = 0.02425;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - pLow) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

/** Two-sided critical |z| for a family-wise/per-test level `alpha` (alpha=0.05 -> 1.96). */
export function zCritical(alpha: number): number {
  return normalQuantile(1 - alpha / 2);
}

export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/**
 * Wilson score interval for a proportion `p` observed on `n` (effective) trials.
 * Always inside [0, 1]; well behaved at p near 0/1 and for small n (unlike Wald).
 */
export function wilsonInterval(p: number, n: number, z = Z_95): { low: number; high: number } {
  const nn = Math.max(n, 1);
  const pp = clamp01(p);
  const z2 = z * z;
  const denom = 1 + z2 / nn;
  const centre = (pp + z2 / (2 * nn)) / denom;
  const half = (z * Math.sqrt((pp * (1 - pp)) / nn + z2 / (4 * nn * nn))) / denom;
  return { low: clamp01(centre - half), high: clamp01(centre + half) };
}

/** SE of the difference of two independent proportions (unpooled). */
export function twoProportionSE(pA: number, nA: number, pB: number, nB: number): number {
  if (nA <= 0 || nB <= 0) return Number.POSITIVE_INFINITY;
  return Math.sqrt((pA * (1 - pA)) / nA + (pB * (1 - pB)) / nB);
}

/**
 * Sufficient statistics for the linearised variance of a ratio estimator R = sum(y)/sum(x)
 * over `n` independent clusters (stints). Carrying raw sums of squares keeps the SQL side to
 * a single conditional aggregation: sum((y - R x)^2) = sumYY - 2 R sumXY + R^2 sumXX.
 */
export interface RatioSums {
  n: number;
  sumY: number;
  sumX: number;
  sumYY: number;
  sumXY: number;
  sumXX: number;
}

export function emptyRatioSums(): RatioSums {
  return { n: 0, sumY: 0, sumX: 0, sumYY: 0, sumXY: 0, sumXX: 0 };
}

export function addRatioSums(a: RatioSums, b: RatioSums): RatioSums {
  return {
    n: a.n + b.n,
    sumY: a.sumY + b.sumY,
    sumX: a.sumX + b.sumX,
    sumYY: a.sumYY + b.sumYY,
    sumXY: a.sumXY + b.sumXY,
    sumXX: a.sumXX + b.sumXX,
  };
}

/** Estimate R = sumY/sumX, or null when the denominator is empty. */
export function ratioOf(s: RatioSums): number | null {
  return s.sumX > 0 ? s.sumY / s.sumX : null;
}

/**
 * Variance of R = sumY/sumX with the small-sample n/(n-1) correction (Taylor linearisation).
 * Returns null when fewer than two clusters or an empty denominator make it undefined.
 */
export function ratioVariance(s: RatioSums): number | null {
  if (s.n < 2 || s.sumX <= 0) return null;
  const r = s.sumY / s.sumX;
  const resid = s.sumYY - 2 * r * s.sumXY + r * r * s.sumXX;
  const ss = Math.max(0, resid);
  return ((s.n / (s.n - 1)) * ss) / (s.sumX * s.sumX);
}

/** Build RatioSums from explicit cluster totals (tests / game-level clustering). */
export function ratioSumsFromPairs(pairs: ReadonlyArray<{ y: number; x: number }>): RatioSums {
  const s = emptyRatioSums();
  for (const p of pairs) {
    s.n += 1;
    s.sumY += p.y;
    s.sumX += p.x;
    s.sumYY += p.y * p.y;
    s.sumXY += p.x * p.y;
    s.sumXX += p.x * p.x;
  }
  return s;
}

export interface BhResult {
  /** BH-adjusted p-values (q-values), same order as input. */
  adjusted: number[];
  /** True where the hypothesis is rejected at FDR level `q`. */
  rejected: boolean[];
}

/** Benjamini-Hochberg step-up procedure controlling the false discovery rate at `q`. */
export function benjaminiHochberg(pValues: readonly number[], q = 0.05): BhResult {
  const m = pValues.length;
  const order = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const adjusted = new Array<number>(m).fill(1);
  let running = 1;
  for (let k = m - 1; k >= 0; k--) {
    const entry = order[k]!;
    running = Math.min(running, (entry.p * m) / (k + 1));
    adjusted[entry.i] = Math.min(1, running);
  }
  return { adjusted, rejected: adjusted.map((a) => a <= q) };
}
