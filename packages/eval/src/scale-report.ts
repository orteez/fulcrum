/**
 * Pure report / threshold logic for the scale benchmark (ADR-0026). No I/O, no DuckDB: everything
 * here is unit-tested in node (`scale-report.test.ts`).
 */

export const SCALE_REPORT_SCHEMA_VERSION = 1;

/** Largest multiplier we accept: game ids are zero-padded to 4 digits (`nba_2526_0001`), 9999 games / 168 = 59x. */
export const MAX_SCALE_MULTIPLIER = 59;

export interface LatencySummary {
  n: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  meanMs: number;
}

export type Workload = 'query' | 'chemistry' | 'ribbons' | 'mixed';
export type CachePhase = 'cold' | 'warm';

export interface OutcomeCounts {
  ok: number;
  /** Anything that is not a governance outcome (a real bug / DuckDB failure). */
  errors: number;
  /** `QueryTimeoutError` (API: 504). */
  timeouts: number;
  /** `QueryOverloadedError` (API: 503 + Retry-After). */
  overloaded: number;
}

export interface ScaleRunConfig {
  memoryLimit: string;
  threads: number;
  loadMode: string;
  concurrency: number;
  timeoutMs: number;
  iterations: number;
}

export interface ScaleRunReport {
  multiplier: number;
  /** Set for the league-shaped run (30 teams, 17-man rosters), which has its own thresholds. */
  scenario?: 'league';
  games: number;
  status: 'ok' | 'load_failed' | 'crashed' | 'generate_failed';
  failure?: string;
  rows: { stints: number; events: number; teams: number; players: number } | null;
  parquetBytes: { total: number; stints: number; events: number } | null;
  generateMs: number | null;
  generatePeakRssMb: number | null;
  loadMs: number | null;
  /** RSS right after `FulcrumQueryRunner.create` resolved. */
  rssAfterLoadMb: number | null;
  /** Peak RSS (kernel high-water mark) of the serving process up to the end of the load. */
  peakRssAfterLoadMb: number | null;
  /** Peak RSS at the end of the whole measurement run. */
  peakRssMb: number | null;
  /** `duckdb_memory()` total at the end of the load (null if unavailable). */
  duckdbMemoryMb: number | null;
  config: ScaleRunConfig;
  latency: Partial<Record<Workload, Partial<Record<CachePhase, LatencySummary>>>>;
  /** True when a workload stopped sampling early because the per-workload time budget ran out. */
  truncated: string[];
  counts: OutcomeCounts;
}

export interface ScaleHardware {
  cpus: number;
  cpuModel: string;
  totalMemGb: number;
  platform: string;
  node: string;
  /** 1/5/15-minute load average when the report was collected (other jobs share the machine). */
  loadAvg: [number, number, number];
}

export interface ScaleReport {
  schemaVersion: number;
  generatedAt: string;
  duckdbVersion: string;
  hardware: ScaleHardware;
  runs: ScaleRunReport[];
}

/* -------------------------------------------------------------------------- */
/* Statistics                                                                  */
/* -------------------------------------------------------------------------- */

/** Nearest-rank style percentile over an ascending-sorted array (same convention as `run-eval.ts`). */
export function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.floor((p / 100) * sortedAsc.length)));
  return sortedAsc[idx] ?? 0;
}

export function summarizeLatencies(samples: readonly number[]): LatencySummary | null {
  const finite = samples.filter((v) => Number.isFinite(v) && v >= 0);
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    n: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: sorted[sorted.length - 1] ?? 0,
    meanMs: sum / sorted.length,
  };
}

export function emptyCounts(): OutcomeCounts {
  return { ok: 0, errors: 0, timeouts: 0, overloaded: 0 };
}

export function addCounts(a: OutcomeCounts, b: OutcomeCounts): OutcomeCounts {
  return {
    ok: a.ok + b.ok,
    errors: a.errors + b.errors,
    timeouts: a.timeouts + b.timeouts,
    overloaded: a.overloaded + b.overloaded,
  };
}

/* -------------------------------------------------------------------------- */
/* Configuration parsing                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Parses `SCALE_MULTIPLIERS` (comma separated, e.g. `1,10,50`). Blank/unset -> `fallback`. Any invalid entry
 * is an error naming the variable (same fail-fast convention as the engine's env parsing); duplicates are
 * removed and the result is ascending.
 */
export function parseMultipliers(raw: string | undefined, fallback: readonly number[] = [1, 10]): number[] {
  const text = raw?.trim();
  if (!text) return [...fallback];
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const token = part.trim().replace(/x$/i, '');
    if (!/^\d+$/.test(token)) throw new Error(`Invalid SCALE_MULTIPLIERS entry "${part.trim()}"; expected positive integers like 1,10,50`);
    const n = Number(token);
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_SCALE_MULTIPLIER) {
      throw new Error(`Invalid SCALE_MULTIPLIERS entry "${part.trim()}"; expected an integer in 1..${MAX_SCALE_MULTIPLIER}`);
    }
    out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

/** Positive-integer env parsing: unset/blank -> fallback, anything else invalid is an error. */
export function parsePositiveIntEnv(name: string, raw: string | undefined, fallback: number): number {
  const text = raw?.trim();
  if (!text) return fallback;
  const n = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Invalid ${name} "${text}"; expected a positive integer`);
  return n;
}

/* -------------------------------------------------------------------------- */
/* Thresholds                                                                  */
/* -------------------------------------------------------------------------- */

/** Metrics a threshold file may bound (always an upper bound; lower is better for every one of them). */
export const THRESHOLD_METRICS = [
  'generateMs',
  'loadMs',
  'rssAfterLoadMb',
  'peakRssMb',
  'duckdbMemoryMb',
  'parquetMb',
  'query.cold.p95Ms',
  'query.cold.maxMs',
  'query.warm.p95Ms',
  'chemistry.cold.p95Ms',
  'chemistry.warm.p95Ms',
  'ribbons.cold.p95Ms',
  'ribbons.warm.p95Ms',
  'mixed.cold.p95Ms',
  'mixed.cold.maxMs',
  'mixed.warm.p95Ms',
  'errors',
  'timeouts',
  'overloaded',
] as const;

export type ThresholdMetric = (typeof THRESHOLD_METRICS)[number];

export interface ScaleThresholds {
  version: number;
  note?: string;
  /** Keyed by multiplier (`"1"`, `"10"`); each value maps a metric to its inclusive upper bound. */
  multipliers: Record<string, Partial<Record<ThresholdMetric, number>>>;
  /** Bounds for the league-shaped run. */
  league?: Partial<Record<ThresholdMetric, number>>;
}

export function parseThresholds(value: unknown): ScaleThresholds {
  if (value === null || typeof value !== 'object') throw new Error('scale thresholds: expected an object');
  const obj = value as Record<string, unknown>;
  if (obj['version'] !== 1) throw new Error('scale thresholds: unsupported version (expected 1)');
  const multipliersRaw = obj['multipliers'];
  if (multipliersRaw === null || typeof multipliersRaw !== 'object' || Array.isArray(multipliersRaw)) {
    throw new Error('scale thresholds: "multipliers" must be an object');
  }
  const known = new Set<string>(THRESHOLD_METRICS);
  const multipliers: ScaleThresholds['multipliers'] = {};
  const parseBounds = (mult: string, metricsRaw: unknown): Partial<Record<ThresholdMetric, number>> => {
    if (metricsRaw === null || typeof metricsRaw !== 'object' || Array.isArray(metricsRaw)) {
      throw new Error(`scale thresholds: "${mult}" must map metric names to numbers`);
    }
    const entry: Partial<Record<ThresholdMetric, number>> = {};
    for (const [metric, bound] of Object.entries(metricsRaw as Record<string, unknown>)) {
      if (!known.has(metric)) throw new Error(`scale thresholds: unknown metric "${metric}" under "${mult}"`);
      if (typeof bound !== 'number' || !Number.isFinite(bound) || bound < 0) {
        throw new Error(`scale thresholds: "${mult}.${metric}" must be a finite non-negative number`);
      }
      entry[metric as ThresholdMetric] = bound;
    }
    return entry;
  };
  for (const [mult, metricsRaw] of Object.entries(multipliersRaw as Record<string, unknown>)) {
    if (!/^\d+$/.test(mult)) throw new Error(`scale thresholds: multiplier key "${mult}" is not a positive integer`);
    multipliers[mult] = parseBounds(mult, metricsRaw);
  }
  return {
    version: 1,
    ...(typeof obj['note'] === 'string' ? { note: obj['note'] } : {}),
    multipliers,
    ...(obj['league'] !== undefined ? { league: parseBounds('league', obj['league']) } : {}),
  };
}

/** The measured value of one threshold metric for a run, or `null` when it was not measured. */
export function metricValue(run: ScaleRunReport, metric: ThresholdMetric): number | null {
  switch (metric) {
    case 'generateMs':
      return run.generateMs;
    case 'loadMs':
      return run.loadMs;
    case 'rssAfterLoadMb':
      return run.rssAfterLoadMb;
    case 'peakRssMb':
      return run.peakRssMb;
    case 'duckdbMemoryMb':
      return run.duckdbMemoryMb;
    case 'parquetMb':
      return run.parquetBytes ? run.parquetBytes.total / (1024 * 1024) : null;
    case 'errors':
      return run.counts.errors;
    case 'timeouts':
      return run.counts.timeouts;
    case 'overloaded':
      return run.counts.overloaded;
    default: {
      const [workload, phase, stat] = metric.split('.') as [Workload, CachePhase, 'p95Ms' | 'maxMs'];
      const summary = run.latency[workload]?.[phase];
      return summary ? summary[stat] : null;
    }
  }
}

export interface ThresholdViolation {
  multiplier: number;
  metric: ThresholdMetric | 'status';
  actual: number | null;
  limit: number | null;
  message: string;
}

function runLabel(run: ScaleRunReport): string {
  return run.scenario ?? `${run.multiplier}x`;
}

/**
 * Compares a report with the checked-in thresholds. Only multipliers present in BOTH are checked (a local
 * 100x run has no entry and passes). A run that did not finish (`status !== 'ok'`) or a bounded metric that
 * was not measured is a violation, never a silent pass.
 */
export function checkThresholds(report: ScaleReport, thresholds: ScaleThresholds): ThresholdViolation[] {
  const violations: ThresholdViolation[] = [];
  for (const run of report.runs) {
    const label = runLabel(run);
    const limits = run.scenario === 'league' ? thresholds.league : thresholds.multipliers[String(run.multiplier)];
    if (!limits) continue;
    if (run.status !== 'ok') {
      violations.push({
        multiplier: run.multiplier,
        metric: 'status',
        actual: null,
        limit: null,
        message: `${label}: run did not complete (${run.status}${run.failure ? `: ${run.failure}` : ''})`,
      });
      continue;
    }
    for (const metric of THRESHOLD_METRICS) {
      const limit = limits[metric];
      if (limit === undefined) continue;
      const actual = metricValue(run, metric);
      if (actual === null) {
        violations.push({ multiplier: run.multiplier, metric, actual, limit, message: `${label} ${metric}: not measured (limit ${limit})` });
      } else if (actual > limit) {
        violations.push({
          multiplier: run.multiplier,
          metric,
          actual,
          limit,
          message: `${label} ${metric}: ${fmt(actual)} exceeds limit ${fmt(limit)}`,
        });
      }
    }
  }
  return violations;
}

/* -------------------------------------------------------------------------- */
/* Markdown                                                                    */
/* -------------------------------------------------------------------------- */

function fmt(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
  return Math.abs(v) >= 1000 ? v.toFixed(0) : v.toFixed(digits);
}

function mb(bytes: number | null | undefined): string {
  return bytes === null || bytes === undefined ? 'n/a' : fmt(bytes / (1024 * 1024));
}

function cell(run: ScaleRunReport, workload: Workload, phase: CachePhase): string {
  const s = run.latency[workload]?.[phase];
  return s ? `${fmt(s.p50Ms)} / ${fmt(s.p95Ms)} / ${fmt(s.maxMs)}` : 'n/a';
}

export function renderMarkdown(report: ScaleReport, violations: readonly ThresholdViolation[] = []): string {
  const hw = report.hardware;
  const lines: string[] = [];
  lines.push('# Fulcrum scale benchmark');
  lines.push('');
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- Hardware: ${hw.cpus} logical CPUs (${hw.cpuModel}), ${hw.totalMemGb.toFixed(1)} GiB RAM, ${hw.platform}, Node ${hw.node}, load avg ${hw.loadAvg.map((l) => l.toFixed(2)).join(' / ')}`);
  lines.push(`- DuckDB: ${report.duckdbVersion}`);
  lines.push('');
  lines.push('## Dataset & lifecycle');
  lines.push('');
  lines.push('| Scale | Games | Stints | Events | Parquet MiB | Generate s | Load s | RSS after load MiB | Peak RSS MiB | DuckDB mem MiB | Status |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of report.runs) {
    lines.push(
      `| ${runLabel(r)} | ${r.games} | ${r.rows?.stints ?? 'n/a'} | ${r.rows?.events ?? 'n/a'} | ${mb(r.parquetBytes?.total)} | ${fmt(r.generateMs === null ? null : r.generateMs / 1000)} | ${fmt(r.loadMs === null ? null : r.loadMs / 1000, 2)} | ${fmt(r.rssAfterLoadMb)} | ${fmt(r.peakRssMb)} | ${fmt(r.duckdbMemoryMb)} | ${r.status}${r.failure ? ` (${r.failure.slice(0, 80)})` : ''} |`,
    );
  }
  lines.push('');
  lines.push('## Latency (p50 / p95 / max, ms; client-side, through the governor)');
  lines.push('');
  lines.push('| Scale | query cold | query warm | chemistry cold | chemistry warm | ribbons cold | ribbons warm | mixed x12 cold | mixed x12 warm |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const r of report.runs) {
    lines.push(
      `| ${runLabel(r)} | ${cell(r, 'query', 'cold')} | ${cell(r, 'query', 'warm')} | ${cell(r, 'chemistry', 'cold')} | ${cell(r, 'chemistry', 'warm')} | ${cell(r, 'ribbons', 'cold')} | ${cell(r, 'ribbons', 'warm')} | ${cell(r, 'mixed', 'cold')} | ${cell(r, 'mixed', 'warm')} |`,
    );
  }
  lines.push('');
  lines.push('## Outcomes & configuration');
  lines.push('');
  lines.push('| Scale | ok | errors | timeouts (504) | overloaded (503) | DuckDB memory_limit | threads | load mode | slots | timeout ms | iterations | truncated |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | --- | ---: | --- | ---: | ---: | ---: | --- |');
  for (const r of report.runs) {
    lines.push(
      `| ${runLabel(r)} | ${r.counts.ok} | ${r.counts.errors} | ${r.counts.timeouts} | ${r.counts.overloaded} | ${r.config.memoryLimit} | ${r.config.threads} | ${r.config.loadMode} | ${r.config.concurrency} | ${r.config.timeoutMs} | ${r.config.iterations} | ${r.truncated.length ? r.truncated.join(', ') : 'no'} |`,
    );
  }
  if (violations.length > 0) {
    lines.push('');
    lines.push('## Threshold violations');
    lines.push('');
    for (const v of violations) lines.push(`- ${v.message}`);
  }
  lines.push('');
  return lines.join('\n');
}
