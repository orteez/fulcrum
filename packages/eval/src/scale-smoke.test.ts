import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runScale } from './scale-bench.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-scale-smoke-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('scale benchmark smoke (1x, 1 iteration, in process)', () => {
  it('generates, loads and measures without errors', async () => {
    const { run, duckdbVersion } = await runScale(1, {
      multipliers: [1],
      iterations: 1,
      dataRoot: root,
      keepData: false,
      reuseData: false,
      workloadBudgetMs: 60_000,
      inProcess: true,
      generateHeapMb: 4096,
      log: () => undefined,
    });
    expect(run.status).toBe('ok');
    expect(run.rows).toMatchObject({ stints: 12096, events: 26735 });
    expect(run.counts).toMatchObject({ errors: 0, timeouts: 0, overloaded: 0 });
    expect(run.latency.mixed?.cold?.n).toBe(36); // 3 rounds x 12 parallel calls
    expect(run.latency.query?.warm?.p95Ms).toBeLessThan(run.latency.query?.cold?.maxMs ?? Infinity);
    expect(duckdbVersion).toMatch(/^v/);
  }, 60_000);
});
