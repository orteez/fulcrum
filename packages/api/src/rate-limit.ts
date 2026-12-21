/**
 * Minimal in-process fixed-window rate limiter (ADR-0015). Per-process state
 * only: with N replicas the effective ceiling is N x limit, which is acceptable
 * for abuse protection; strict global quotas belong in a reverse proxy.
 */
export interface RateLimitDecision {
  allowed: boolean;
  /** Whole seconds until the current window resets (always >= 1 when blocked). */
  retryAfterSec: number;
}

export class FixedWindowRateLimiter {
  private readonly hits = new Map<string, { count: number; windowStart: number }>();
  private nextSweepAt = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
  ) {}

  check(key: string, now = Date.now()): RateLimitDecision {
    this.sweep(now);
    let entry = this.hits.get(key);
    if (!entry || now - entry.windowStart >= this.windowMs) {
      entry = { count: 0, windowStart: now };
      this.hits.set(key, entry);
    }
    entry.count += 1;
    const retryAfterSec = Math.max(1, Math.ceil((entry.windowStart + this.windowMs - now) / 1000));
    return { allowed: entry.count <= this.limit, retryAfterSec };
  }

  /** Drops expired windows at most once per window so the map is bounded by active clients. */
  private sweep(now: number): void {
    if (now < this.nextSweepAt) return;
    this.nextSweepAt = now + this.windowMs;
    for (const [key, entry] of this.hits) {
      if (now - entry.windowStart >= this.windowMs) this.hits.delete(key);
    }
  }
}
