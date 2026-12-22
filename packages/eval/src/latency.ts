/**
 * Latency-gate policy shared by every `pnpm eval` latency check (replaces single-sample `max < 100ms` asserts,
 * which flake under load and so get ignored or loosened).
 *
 *  - `warmup` samples are discarded (JIT, planner and page-cache warm-up);
 *  - the gate statistic is the p95 over `samples` measured runs (never one sample);
 *  - one bounded retry: a failing attempt is re-measured ONCE from scratch (`retries = 1`) and the gate passes only
 *    if an attempt passes. A genuinely slow path fails every attempt, so the gate stays meaningful: a regression
 *    that costs even ~2x the budget cannot hide behind a noisy neighbour.
 */
export interface LatencyOptions {
  gateMs: number;
  warmup: number;
  samples: number;
  /** Extra attempts after a failing first one. Default 1 (retry once). */
  retries?: number;
}

export interface LatencyResult {
  passed: boolean;
  p95Ms: number;
  p50Ms: number;
  maxMs: number;
  attempts: number;
  /** p95 of every attempt, in order (the last one decides when none passed). */
  attemptP95s: number[];
  samples: number[];
}

export function percentileOf(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

/** `run(i)` returns the latency in ms of sample `i` (negative indices are warm-ups). */
export async function measureLatencyP95(run: (i: number) => Promise<number>, opts: LatencyOptions): Promise<LatencyResult> {
  const maxAttempts = 1 + Math.max(0, opts.retries ?? 1);
  const attemptP95s: number[] = [];
  let last: number[] = [];
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    for (let w = 0; w < opts.warmup; w++) await run(-1 - w);
    const samples: number[] = [];
    for (let i = 0; i < opts.samples; i++) samples.push(await run(i));
    const sorted = [...samples].sort((a, b) => a - b);
    const p95 = percentileOf(sorted, 95);
    attemptP95s.push(p95);
    last = sorted;
    if (p95 < opts.gateMs) {
      return { passed: true, p95Ms: p95, p50Ms: percentileOf(sorted, 50), maxMs: sorted[sorted.length - 1] ?? 0, attempts: attempt + 1, attemptP95s, samples: sorted };
    }
  }
  return {
    passed: false,
    p95Ms: attemptP95s[attemptP95s.length - 1] ?? 0,
    p50Ms: percentileOf(last, 50),
    maxMs: last[last.length - 1] ?? 0,
    attempts: maxAttempts,
    attemptP95s,
    samples: last,
  };
}
