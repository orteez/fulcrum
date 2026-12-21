import { describe, expect, it } from 'vitest';
import {
  MAX_SCALE_MULTIPLIER,
  checkThresholds,
  emptyCounts,
  parseMultipliers,
  parsePositiveIntEnv,
  parseThresholds,
  percentile,
  renderMarkdown,
  summarizeLatencies,
  type ScaleReport,
  type ScaleRunReport,
} from './scale-report.js';

function run(overrides: Partial<ScaleRunReport> = {}): ScaleRunReport {
  return {
    multiplier: 10,
    games: 1680,
    status: 'ok',
    rows: { stints: 100, events: 200, teams: 30, players: 150 },
    parquetBytes: { total: 10 * 1024 * 1024, stints: 4 * 1024 * 1024, events: 6 * 1024 * 1024 },
    generateMs: 1000,
    generatePeakRssMb: 500,
    loadMs: 500,
    rssAfterLoadMb: 700,
    peakRssAfterLoadMb: 800,
    peakRssMb: 900,
    duckdbMemoryMb: 400,
    config: { memoryLimit: '1GB', threads: 4, loadMode: 'table', concurrency: 4, timeoutMs: 10000, iterations: 3 },
    latency: { query: { cold: { n: 10, p50Ms: 5, p95Ms: 20, maxMs: 30, meanMs: 8 } } },
    truncated: [],
    counts: { ...emptyCounts(), ok: 10 },
    ...overrides,
  };
}

function report(runs: ScaleRunReport[]): ScaleReport {
  return {
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    duckdbVersion: 'v1.x',
    hardware: { cpus: 4, cpuModel: 'test', totalMemGb: 16, platform: 'linux', node: 'v22' },
    runs,
  };
}

describe('scale report statistics', () => {
  it('percentile uses nearest rank on a sorted array and handles empty input', () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(sorted, 50)).toBe(51);
    expect(percentile(sorted, 95)).toBe(96);
    expect(percentile(sorted, 100)).toBe(100);
    expect(percentile([], 95)).toBe(0);
  });

  it('summarizeLatencies ignores non-finite samples and returns null when nothing is left', () => {
    expect(summarizeLatencies([])).toBeNull();
    expect(summarizeLatencies([Number.NaN, -1])).toBeNull();
    const s = summarizeLatencies([30, 10, 20, Number.NaN])!;
    expect(s.n).toBe(3);
    expect(s.maxMs).toBe(30);
    expect(s.meanMs).toBeCloseTo(20);
  });
});

describe('scale configuration parsing', () => {
  it('parses multipliers: default, dedupe, sort, `x` suffix', () => {
    expect(parseMultipliers(undefined)).toEqual([1, 10]);
    expect(parseMultipliers('   ')).toEqual([1, 10]);
    expect(parseMultipliers('10, 1x,10,5')).toEqual([1, 5, 10]);
  });

  it('rejects invalid multipliers naming the variable', () => {
    for (const bad of ['0', '-1', '1.5', 'abc', '1,,2', String(MAX_SCALE_MULTIPLIER + 1)]) {
      expect(() => parseMultipliers(bad), bad).toThrow(/SCALE_MULTIPLIERS/);
    }
  });

  it('parsePositiveIntEnv: blank = fallback, anything else invalid is an error', () => {
    expect(parsePositiveIntEnv('X', undefined, 3)).toBe(3);
    expect(parsePositiveIntEnv('X', '  ', 3)).toBe(3);
    expect(parsePositiveIntEnv('X', ' 7 ', 3)).toBe(7);
    for (const bad of ['0', '-2', '1.5', 'abc', '1e3']) expect(() => parsePositiveIntEnv('X', bad, 3), bad).toThrow(/Invalid X/);
  });
});

describe('scale thresholds', () => {
  const thresholds = parseThresholds({ version: 1, multipliers: { '10': { 'query.cold.p95Ms': 50, peakRssMb: 1000, errors: 0 } } });

  it('passes a run within its limits', () => {
    expect(checkThresholds(report([run()]), thresholds)).toEqual([]);
  });

  it('flags a metric above its limit', () => {
    const v = checkThresholds(report([run({ peakRssMb: 1500 })]), thresholds);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ multiplier: 10, metric: 'peakRssMb', actual: 1500, limit: 1000 });
  });

  it('flags a bounded metric that was not measured instead of passing silently', () => {
    const v = checkThresholds(report([run({ latency: {} })]), thresholds);
    expect(v.map((x) => x.metric)).toEqual(['query.cold.p95Ms']);
  });

  it('flags a run that did not complete, and ignores multipliers without limits', () => {
    const v = checkThresholds(report([run({ status: 'crashed', failure: 'oom' }), run({ multiplier: 100 })]), thresholds);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ multiplier: 10, metric: 'status' });
  });

  it('counts governance and real errors as violations when bounded at 0', () => {
    const v = checkThresholds(report([run({ counts: { ok: 9, errors: 1, timeouts: 0, overloaded: 0 } })]), thresholds);
    expect(v.map((x) => x.metric)).toEqual(['errors']);
  });

  it('rejects malformed threshold files', () => {
    expect(() => parseThresholds(null)).toThrow();
    expect(() => parseThresholds({ version: 2, multipliers: {} })).toThrow(/version/);
    expect(() => parseThresholds({ version: 1, multipliers: { '1': { nope: 1 } } })).toThrow(/unknown metric/);
    expect(() => parseThresholds({ version: 1, multipliers: { '1': { loadMs: -1 } } })).toThrow(/non-negative/);
    expect(() => parseThresholds({ version: 1, multipliers: { x: {} } })).toThrow(/positive integer/);
  });
});

describe('scale markdown', () => {
  it('renders every run, "n/a" for unmeasured cells, and the violations', () => {
    const md = renderMarkdown(report([run(), run({ multiplier: 50, status: 'load_failed', failure: 'out of memory', latency: {}, rows: null })]), [
      { multiplier: 10, metric: 'peakRssMb', actual: 1500, limit: 1000, message: '10x peakRssMb: 1500 exceeds limit 1000' },
    ]);
    expect(md).toContain('| 10x |');
    expect(md).toContain('| 50x |');
    expect(md).toContain('load_failed (out of memory)');
    expect(md).toContain('n/a');
    expect(md).toContain('## Threshold violations');
    expect(md).toContain('10x peakRssMb: 1500 exceeds limit 1000');
  });
});
