import { describe, expect, it } from 'vitest';
import {
  checkThresholds,
  parseMultipliers,
  parsePositiveIntEnv,
  parseThresholds,
  percentile,
  renderMarkdown,
  summarizeLatencies,
  type ScaleReport,
  type ScaleRunReport,
} from './scale-report.js';

function run(over: Partial<ScaleRunReport> = {}): ScaleRunReport {
  const lat = { n: 10, p50Ms: 5, p95Ms: 20, maxMs: 30, meanMs: 8 };
  return {
    multiplier: 10,
    games: 1680,
    status: 'ok',
    rows: { stints: 120000, events: 267000, teams: 4, players: 24 },
    parquetBytes: { total: 10 * 1024 * 1024, stints: 4, events: 6 },
    generateMs: 1000,
    generatePeakRssMb: 500,
    loadMs: 800,
    rssAfterLoadMb: 400,
    peakRssAfterLoadMb: 450,
    peakRssMb: 500,
    duckdbMemoryMb: 100,
    config: { memoryLimit: '1GB', threads: 4, loadMode: 'table', concurrency: 8, timeoutMs: 10000, iterations: 3 },
    latency: { query: { cold: lat, warm: lat }, mixed: { cold: lat } },
    truncated: [],
    counts: { ok: 100, errors: 0, timeouts: 0, overloaded: 0 },
    ...over,
  };
}

const report = (runs: ScaleRunReport[]): ScaleReport => ({
  schemaVersion: 1,
  generatedAt: 'now',
  duckdbVersion: 'v2',
  hardware: { cpus: 4, cpuModel: 'x', totalMemGb: 8, platform: 'linux', node: 'v22', loadAvg: [0.1, 0.2, 0.3] },
  runs,
});

describe('scale statistics', () => {
  it('percentiles use the nearest-rank convention of run-eval', () => {
    const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(s, 50)).toBe(6);
    expect(percentile(s, 95)).toBe(10);
    expect(percentile([], 95)).toBe(0);
  });
  it('summarizes and ignores non-finite samples', () => {
    expect(summarizeLatencies([])).toBeNull();
    const s = summarizeLatencies([3, 1, Number.NaN, 2])!;
    expect(s).toMatchObject({ n: 3, maxMs: 3, p50Ms: 2 });
    expect(s.meanMs).toBeCloseTo(2);
  });
});

describe('env parsing', () => {
  it('parses multipliers, dedupes, sorts, fails fast', () => {
    expect(parseMultipliers(undefined)).toEqual([1, 10]);
    expect(parseMultipliers('  ')).toEqual([1, 10]);
    expect(parseMultipliers('50, 1x,10,10')).toEqual([1, 10, 50]);
    expect(() => parseMultipliers('1,abc')).toThrow(/SCALE_MULTIPLIERS/);
    expect(() => parseMultipliers('0')).toThrow();
    expect(() => parseMultipliers('1000')).toThrow();
  });
  it('parses positive ints', () => {
    expect(parsePositiveIntEnv('X', '', 3)).toBe(3);
    expect(parsePositiveIntEnv('X', ' 7 ', 3)).toBe(7);
    expect(() => parsePositiveIntEnv('X', '-1', 3)).toThrow(/X/);
  });
});

describe('thresholds', () => {
  const thresholds = parseThresholds({ version: 1, multipliers: { '10': { loadMs: 1000, 'query.cold.p95Ms': 25, errors: 0, parquetMb: 20 } } });
  it('passes within limits', () => {
    expect(checkThresholds(report([run()]), thresholds)).toEqual([]);
  });
  it('flags exceeded metrics', () => {
    const v = checkThresholds(report([run({ loadMs: 2000, counts: { ok: 1, errors: 2, timeouts: 0, overloaded: 0 } })]), thresholds);
    expect(v.map((x) => x.metric).sort()).toEqual(['errors', 'loadMs']);
  });
  it('treats unmeasured metrics and failed runs as violations', () => {
    expect(checkThresholds(report([run({ loadMs: null })]), thresholds).map((x) => x.metric)).toContain('loadMs');
    expect(checkThresholds(report([run({ status: 'crashed', failure: 'oom' })]), thresholds)[0]?.metric).toBe('status');
  });
  it('ignores multipliers without thresholds', () => {
    expect(checkThresholds(report([run({ multiplier: 100, status: 'crashed' })]), thresholds)).toEqual([]);
  });
  it('bounds the league run by its own entry, not by the multiplier it is sized like', () => {
    const t = parseThresholds({ version: 1, multipliers: { '8': { loadMs: 1 } }, league: { loadMs: 900 } });
    expect(checkThresholds(report([run({ multiplier: 8, scenario: 'league' })]), t)).toEqual([]);
    const v = checkThresholds(report([run({ multiplier: 8, scenario: 'league', loadMs: 1000 })]), t);
    expect(v.map((x) => x.message)).toEqual(['league loadMs: 1000 exceeds limit 900.0']);
    expect(() => parseThresholds({ version: 1, multipliers: {}, league: { bogus: 1 } })).toThrow(/unknown metric/);
  });
  it('rejects malformed threshold files', () => {
    expect(() => parseThresholds(null)).toThrow();
    expect(() => parseThresholds({ version: 2, multipliers: {} })).toThrow();
    expect(() => parseThresholds({ version: 1, multipliers: { '1': { bogus: 1 } } })).toThrow(/unknown metric/);
    expect(() => parseThresholds({ version: 1, multipliers: { '1': { loadMs: -1 } } })).toThrow();
  });
});

describe('markdown', () => {
  it('renders every run and the violations', () => {
    const md = renderMarkdown(report([run()]), [{ multiplier: 10, metric: 'loadMs', actual: 2, limit: 1, message: '10x loadMs: bad' }]);
    expect(md).toContain('| 10x |');
    expect(md).toContain('load avg 0.10 / 0.20 / 0.30');
    expect(md).toContain('## Threshold violations');
    expect(md).toContain('10x loadMs: bad');
  });
});
