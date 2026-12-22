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

/**
 * Two-sided p-value for a standard-normal test statistic. A non-finite statistic (NaN from an empty
 * cohort, +/-Infinity from a degenerate SE) carries no evidence, so it maps to `p = 1`, never to 0.
 */
export function twoSidedP(z: number): number {
  if (!Number.isFinite(z)) return 1;
  return Math.min(1, Math.max(0, 2 * (1 - normalCdf(Math.abs(z)))));
}

/* ----------------------------- Student t ----------------------------- */

function logGamma(x: number): number {
  // Lanczos approximation (g = 7, n = 9): |rel err| < 1e-13 for x > 0.
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  const xx = x - 1;
  let a = c[0]!;
  const t = xx + 7.5;
  for (let i = 1; i < 9; i++) a += c[i]! / (xx + i);
  return 0.5 * Math.log(2 * Math.PI) + (xx + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Continued fraction for the regularised incomplete beta function (Numerical Recipes `betacf`). */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const tiny = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-14) break;
  }
  return h;
}

/** Regularised incomplete beta I_x(a, b). */
function regularizedBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lbeta = logGamma(a + b) - logGamma(a) - logGamma(b);
  const front = Math.exp(lbeta + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2)
    ? (front * betaContinuedFraction(a, b, x)) / a
    : 1 - (front * betaContinuedFraction(b, a, 1 - x)) / b;
}

/**
 * Two-sided p-value of a Student-t statistic with `df` degrees of freedom. Falls back to the normal
 * tail for very large `df`; non-finite statistics map to `p = 1` like `twoSidedP`.
 */
export function twoSidedPStudentT(t: number, df: number): number {
  if (!Number.isFinite(t)) return 1;
  if (!Number.isFinite(df) || df > 1e4) return twoSidedP(t);
  if (df < 1) return 1;
  const x = df / (df + t * t);
  return Math.min(1, Math.max(0, regularizedBeta(x, df / 2, 0.5)));
}

/**
 * Two-sided critical value of the Student t distribution (`alpha = 0.05` -> 12.71 at df 1, 2.365 at
 * df 7, 2.069 at df 23, -> 1.96 as df -> infinity). Used for clustered intervals with G - 1 df.
 */
export function tCritical(df: number, alpha = 0.05): number {
  if (!Number.isFinite(df) || df > 1e4) return zCritical(alpha);
  const d = Math.max(1, df);
  let lo = 0;
  let hi = 1e4;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    // The two-sided p falls as |t| grows: keep the side that still brackets `alpha`.
    if (twoSidedPStudentT(mid, d) > alpha) lo = mid;
    else hi = mid;
    if (hi - lo < 1e-12) break;
  }
  return (lo + hi) / 2;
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

/**
 * Benjamini-Hochberg step-up procedure controlling the false discovery rate at `q`. A non-finite
 * p-value (no data) is treated as `p = 1`, so it can never be rejected and never corrupts the sort.
 */
export function benjaminiHochberg(pValues: readonly number[], q = 0.05): BhResult {
  const m = pValues.length;
  const order = pValues.map((p, i) => ({ p: Number.isFinite(p) ? p : 1, i })).sort((a, b) => a.p - b.p);
  const adjusted = new Array<number>(m).fill(1);
  let running = 1;
  for (let k = m - 1; k >= 0; k--) {
    const entry = order[k]!;
    running = Math.min(running, (entry.p * m) / (k + 1));
    adjusted[entry.i] = Math.min(1, running);
  }
  return { adjusted, rejected: adjusted.map((a) => a <= q) };
}
