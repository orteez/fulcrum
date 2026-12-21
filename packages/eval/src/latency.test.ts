import { describe, expect, it } from 'vitest';
import { measureLatencyP95 } from './latency.js';

describe('eval latency gate policy', () => {
  it('passes a fast path and discards warm-up samples', async () => {
    const calls: number[] = [];
    const r = await measureLatencyP95(async (i) => (calls.push(i), i < 0 ? 5_000 : 10), { gateMs: 100, warmup: 2, samples: 20 });
    expect(r.passed).toBe(true);
    expect(r.attempts).toBe(1);
    expect(r.p95Ms).toBe(10);
    expect(calls.filter((i) => i < 0)).toHaveLength(2);
  });

  it('a single outlier (one noisy sample) does not fail the gate', async () => {
    const r = await measureLatencyP95(async (i) => (i === 7 ? 900 : 12), { gateMs: 100, warmup: 1, samples: 50 });
    expect(r.passed).toBe(true);
    expect(r.maxMs).toBe(900);
  });

  it('retries a noisy first attempt exactly once', async () => {
    let n = 0;
    const r = await measureLatencyP95(async (i) => (i < 0 ? 1 : n++ < 30 ? 400 : 10), { gateMs: 100, warmup: 1, samples: 30 });
    expect(r.passed).toBe(true);
    expect(r.attempts).toBe(2);
    expect(r.attemptP95s[0]).toBe(400);
  });

  it('an artificially slowed path still FAILS (every attempt is slow), after a bounded number of attempts', async () => {
    let total = 0;
    const r = await measureLatencyP95(async () => (total++, 250), { gateMs: 100, warmup: 2, samples: 10 });
    expect(r.passed).toBe(false);
    expect(r.attempts).toBe(2);
    expect(total).toBe(2 * (2 + 10));
  });

  it('a consistently ~2x-over-budget tail fails even if the median is fine', async () => {
    const r = await measureLatencyP95(async (i) => (i % 5 === 0 ? 210 : 20), { gateMs: 100, warmup: 0, samples: 50 });
    expect(r.passed).toBe(false);
  });
});
