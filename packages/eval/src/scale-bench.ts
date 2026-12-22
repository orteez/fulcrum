import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FulcrumQueryRunner,
  hasParquetDataset,
  QueryOverloadedError,
  QueryTimeoutError,
  resolveDuckDbConfig,
  runQueryAll,
  writeDatasetToParquet,
} from '@fulcrum/engine';
import type { QueryAST } from '@fulcrum/core';
import {
  SCALE_REPORT_SCHEMA_VERSION,
  addCounts,
  checkThresholds,
  emptyCounts,
  parseMultipliers,
  parsePositiveIntEnv,
  parseThresholds,
  renderMarkdown,
  summarizeLatencies,
  type CachePhase,
  type OutcomeCounts,
  type ScaleHardware,
  type ScaleReport,
  type ScaleRunReport,
  type Workload,
} from './scale-report.js';
import { LEAGUE_GAMES, writeLeagueDataset } from './scale-league.js';
import { buildMixedRound, buildScaleWorkloads, type MixedTask, type ScaleWorkloads } from './scale-workload.js';

/**
 * Scale benchmark (ADR-0026, `pnpm bench:scale`): deterministic datasets at N x the default 168-game season,
 * loaded through the production `FulcrumQueryRunner` and driven through the production governor. It is
 * deliberately NOT part of `pnpm check`: a 50x dataset takes minutes to seed.
 *
 * Each multiplier runs in two short-lived child processes (generate, then measure) so that the serving
 * process's RSS is not polluted by the generator's JS heap, and a DuckDB out-of-memory cannot take the
 * orchestrator down. `inProcess` (used by the vitest smoke test) runs both stages in the caller.
 */

const BASE_GAMES = 168;

export interface ScaleOptions {
  multipliers: number[];
  /** Also run the league-shaped scenario (30 teams, 17-man rosters) after the multipliers. */
  league?: boolean;
  /** Cold+warm passes per workload (cold clears the result cache first). */
  iterations: number;
  /** Directory that holds one sub-directory per multiplier. */
  dataRoot: string;
  keepData: boolean;
  /** Reuse a valid existing dataset of the right size instead of regenerating (local iteration only). */
  reuseData: boolean;
  duckdb?: { memoryLimit?: string; threads?: number };
  governor?: { timeoutMs?: number; maxConcurrent?: number; maxQueued?: number; maxQueueWaitMs?: number };
  /** A workload stops sampling after this much wall time (reported as `truncated`). */
  workloadBudgetMs: number;
  inProcess: boolean;
  /** Node heap for the generator child (the 50x dataset is a few GB of JS objects). */
  generateHeapMb: number;
  log: (line: string) => void;
}

/* -------------------------------------------------------------------------- */
/* Stage 1: generate                                                           */
/* -------------------------------------------------------------------------- */

interface GenerateStageResult {
  generateMs: number;
  generatePeakRssMb: number;
  reused: boolean;
}

const GENERATE_SIDECAR = '.scale-generate.json';

function peakRssMb(): number {
  // `maxRSS` is the kernel high-water mark in KiB on Linux (and macOS reports bytes; tolerated for a benchmark).
  return process.resourceUsage().maxRSS / 1024;
}

function currentRssMb(): number {
  return process.memoryUsage().rss / (1024 * 1024);
}

export async function generateStage(multiplier: number | 'league', dir: string, reuse: boolean): Promise<GenerateStageResult> {
  const games = multiplier === 'league' ? LEAGUE_GAMES : BASE_GAMES * multiplier;
  const sidecar = path.join(dir, GENERATE_SIDECAR);
  if (reuse && hasParquetDataset(dir) && fs.existsSync(sidecar)) {
    const prior = JSON.parse(fs.readFileSync(sidecar, 'utf8')) as { games?: number; generateMs?: number; generatePeakRssMb?: number };
    if (prior.games === games) {
      return { generateMs: prior.generateMs ?? 0, generatePeakRssMb: prior.generatePeakRssMb ?? 0, reused: true };
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  const t0 = performance.now();
  if (multiplier === 'league') await writeLeagueDataset(dir, games);
  else await writeDatasetToParquet(dir, { games });
  const result: GenerateStageResult = { generateMs: performance.now() - t0, generatePeakRssMb: peakRssMb(), reused: false };
  fs.writeFileSync(sidecar, JSON.stringify({ games, ...result }));
  return result;
}

/* -------------------------------------------------------------------------- */
/* Stage 2: load + measure                                                     */
/* -------------------------------------------------------------------------- */

type Outcome = 'ok' | 'error' | 'timeout' | 'overloaded';

function classify(err: unknown): Outcome {
  if (err instanceof QueryTimeoutError) return 'timeout';
  if (err instanceof QueryOverloadedError) return 'overloaded';
  return 'error';
}

function tally(counts: OutcomeCounts, outcome: Outcome): void {
  if (outcome === 'ok') counts.ok++;
  else if (outcome === 'error') counts.errors++;
  else if (outcome === 'timeout') counts.timeouts++;
  else counts.overloaded++;
}

interface MeasureStageResult {
  status: 'ok' | 'load_failed';
  failure?: string;
  loadMs: number | null;
  rssAfterLoadMb: number | null;
  peakRssAfterLoadMb: number | null;
  peakRssMb: number | null;
  duckdbMemoryMb: number | null;
  duckdbVersion: string;
  rows: ScaleRunReport['rows'];
  config: ScaleRunReport['config'];
  latency: ScaleRunReport['latency'];
  truncated: string[];
  counts: OutcomeCounts;
}

type RunnerInstance = Parameters<typeof runQueryAll>[0];

/** The runner keeps its DuckDB instance private; the benchmark (only) peeks at it for `duckdb_memory()`. */
async function duckdbDiagnostics(runner: FulcrumQueryRunner): Promise<{ memoryMb: number | null; version: string }> {
  const instance = (runner as unknown as { instance?: RunnerInstance }).instance;
  if (!instance) return { memoryMb: null, version: 'unknown' };
  try {
    const mem = await runQueryAll(instance, 'SELECT CAST(COALESCE(SUM(memory_usage_bytes), 0) AS DOUBLE) AS b FROM duckdb_memory()');
    const ver = await runQueryAll(instance, 'SELECT version() AS v');
    return {
      memoryMb: Number(mem.getRowObjects()[0]?.['b'] ?? 0) / (1024 * 1024),
      version: String(ver.getRowObjects()[0]?.['v'] ?? 'unknown'),
    };
  } catch {
    return { memoryMb: null, version: 'unknown' };
  }
}

async function callOne(runner: FulcrumQueryRunner, kind: MixedTask['kind'], ast: QueryAST): Promise<unknown> {
  if (kind === 'query') return runner.executeQuery(ast);
  if (kind === 'chemistry') return runner.executeChemistryQuery(ast);
  return runner.executeRibbonQuery(ast);
}

async function timedCall(runner: FulcrumQueryRunner, kind: MixedTask['kind'], ast: QueryAST): Promise<{ ms: number; outcome: Outcome }> {
  const t0 = performance.now();
  try {
    await callOne(runner, kind, ast);
    return { ms: performance.now() - t0, outcome: 'ok' };
  } catch (err) {
    return { ms: performance.now() - t0, outcome: classify(err) };
  }
}

interface WorkloadSamples {
  cold: number[];
  warm: number[];
  truncated: boolean;
}

async function runSequentialWorkload(
  runner: FulcrumQueryRunner,
  kind: MixedTask['kind'],
  asts: readonly QueryAST[],
  iterations: number,
  budgetMs: number,
  counts: OutcomeCounts,
): Promise<WorkloadSamples> {
  const samples: WorkloadSamples = { cold: [], warm: [], truncated: false };
  const started = performance.now();
  for (let it = 0; it < iterations; it++) {
    runner.clearCache();
    for (const phase of ['cold', 'warm'] as const) {
      for (const ast of asts) {
        if (performance.now() - started > budgetMs) {
          samples.truncated = true;
          return samples;
        }
        const { ms, outcome } = await timedCall(runner, kind, ast);
        tally(counts, outcome);
        samples[phase].push(ms);
      }
    }
  }
  return samples;
}

async function runMixedWorkload(
  runner: FulcrumQueryRunner,
  workloads: ScaleWorkloads,
  rounds: number,
  budgetMs: number,
  counts: OutcomeCounts,
): Promise<WorkloadSamples> {
  const samples: WorkloadSamples = { cold: [], warm: [], truncated: false };
  const started = performance.now();
  for (let round = 0; round < rounds; round++) {
    if (performance.now() - started > budgetMs) {
      samples.truncated = true;
      break;
    }
    runner.clearCache();
    const tasks = buildMixedRound(workloads, round);
    for (const phase of ['cold', 'warm'] as const) {
      const results = await Promise.all(tasks.map((t) => timedCall(runner, t.kind, t.ast)));
      for (const r of results) {
        tally(counts, r.outcome);
        samples[phase].push(r.ms);
      }
    }
  }
  return samples;
}

export async function measureStage(dir: string, opts: Pick<ScaleOptions, 'iterations' | 'duckdb' | 'governor' | 'workloadBudgetMs'>): Promise<MeasureStageResult> {
  const duckdbConfig = resolveDuckDbConfig(dir, opts.duckdb);
  const baseConfig = {
    memoryLimit: duckdbConfig['memory_limit'] ?? 'unknown',
    threads: Number(duckdbConfig['threads'] ?? 0),
    loadMode: process.env['DATASET_LOAD_MODE']?.trim() || 'table',
    concurrency: 0,
    timeoutMs: 0,
    iterations: opts.iterations,
  };
  const counts = emptyCounts();

  const t0 = performance.now();
  let runner: FulcrumQueryRunner;
  try {
    // Cache on (256 entries) so the warm pass is a real cache hit; every cold pass clears it first.
    runner = await FulcrumQueryRunner.create(dir, { cacheSize: 256, ...(opts.duckdb ? { duckdb: opts.duckdb } : {}), ...(opts.governor ? { governor: opts.governor } : {}) });
  } catch (err) {
    return {
      status: 'load_failed',
      failure: err instanceof Error ? err.message.split('\n')[0]!.slice(0, 300) : String(err),
      loadMs: performance.now() - t0,
      rssAfterLoadMb: currentRssMb(),
      peakRssAfterLoadMb: peakRssMb(),
      peakRssMb: peakRssMb(),
      duckdbMemoryMb: null,
      duckdbVersion: 'unknown',
      rows: null,
      config: baseConfig,
      latency: {},
      truncated: [],
      counts,
    };
  }
  try {
    const loadMs = performance.now() - t0;
    const rssAfterLoadMb = currentRssMb();
    const peakAfterLoad = peakRssMb();
    const diag = await duckdbDiagnostics(runner);
    const gov = runner.governorStats();

    const workloads = buildScaleWorkloads();
    // Untimed warm-up: one call per endpoint, so the first timed cold sample is not a process-level first-touch.
    for (const kind of ['query', 'chemistry', 'ribbons'] as const) await timedCall(runner, kind, workloads.query[0]!);
    runner.clearCache();

    const latency: ScaleRunReport['latency'] = {};
    const truncated: string[] = [];
    const record = (name: Workload, s: WorkloadSamples) => {
      const entry: Partial<Record<CachePhase, NonNullable<ScaleRunReport['latency'][Workload]>[CachePhase]>> = {};
      const cold = summarizeLatencies(s.cold);
      const warm = summarizeLatencies(s.warm);
      if (cold) entry.cold = cold;
      if (warm) entry.warm = warm;
      latency[name] = entry;
      if (s.truncated) truncated.push(name);
    };
    const workloadCounts = emptyCounts();
    record('query', await runSequentialWorkload(runner, 'query', workloads.query, opts.iterations, opts.workloadBudgetMs, workloadCounts));
    record('chemistry', await runSequentialWorkload(runner, 'chemistry', workloads.chemistry, opts.iterations, opts.workloadBudgetMs, workloadCounts));
    record('ribbons', await runSequentialWorkload(runner, 'ribbons', workloads.ribbons, opts.iterations, opts.workloadBudgetMs, workloadCounts));
    record('mixed', await runMixedWorkload(runner, workloads, Math.max(3, opts.iterations * 2), opts.workloadBudgetMs, workloadCounts));
    const total = addCounts(counts, workloadCounts);

    return {
      status: 'ok',
      loadMs,
      rssAfterLoadMb,
      peakRssAfterLoadMb: peakAfterLoad,
      peakRssMb: peakRssMb(),
      duckdbMemoryMb: diag.memoryMb,
      duckdbVersion: diag.version,
      rows: {
        stints: runner.stats.stints,
        events: runner.stats.events,
        teams: runner.teams.length,
        players: runner.players.length,
      },
      config: { ...baseConfig, concurrency: gov.maxConcurrent, timeoutMs: gov.timeoutMs },
      latency,
      truncated,
      counts: total,
    };
  } finally {
    runner.close();
  }
}

/* -------------------------------------------------------------------------- */
/* Orchestration                                                               */
/* -------------------------------------------------------------------------- */

const SELF = fileURLToPath(import.meta.url);

interface WorkerArgs {
  stage: 'generate' | 'measure';
  multiplier: number | 'league';
  dir: string;
  result: string;
  reuse: boolean;
  iterations: number;
  workloadBudgetMs: number;
  duckdb?: ScaleOptions['duckdb'];
  governor?: ScaleOptions['governor'];
}

function runWorker(args: WorkerArgs, opts: ScaleOptions): { ok: boolean; exitCode: number | null; signal: string | null } {
  const execArgv = [`--max-old-space-size=${opts.generateHeapMb}`];
  if (SELF.endsWith('.ts')) execArgv.push('--import', 'tsx');
  const res = spawnSync(process.execPath, [...execArgv, SELF, '--worker', JSON.stringify(args)], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: process.env,
  });
  return { ok: res.status === 0, exitCode: res.status, signal: res.signal };
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function datasetBytes(dir: string): ScaleRunReport['parquetBytes'] {
  const size = (f: string) => (fs.existsSync(path.join(dir, f)) ? fs.statSync(path.join(dir, f)).size : 0);
  const stints = size('stints.parquet');
  const events = size('events.parquet');
  return { total: stints + events + size('teams.parquet') + size('players.parquet'), stints, events };
}

export async function runScale(scale: number | 'league', opts: ScaleOptions): Promise<{ run: ScaleRunReport; duckdbVersion: string }> {
  const games = scale === 'league' ? LEAGUE_GAMES : BASE_GAMES * scale;
  // The league run reports its size relative to the default season, and is told apart by `scenario`.
  const multiplier = scale === 'league' ? Math.round(LEAGUE_GAMES / BASE_GAMES) : scale;
  const label = scale === 'league' ? 'league' : `${scale}x`;
  const dir = path.join(opts.dataRoot, label);
  fs.mkdirSync(opts.dataRoot, { recursive: true });
  const resultDir = fs.mkdtempSync(path.join(opts.dataRoot, `.result-${label}-`));
  const emptyRun = (status: ScaleRunReport['status'], failure: string): ScaleRunReport => ({
    multiplier,
    ...(scale === 'league' ? { scenario: scale } : {}),
    games,
    status,
    failure,
    rows: null,
    parquetBytes: null,
    generateMs: null,
    generatePeakRssMb: null,
    loadMs: null,
    rssAfterLoadMb: null,
    peakRssAfterLoadMb: null,
    peakRssMb: null,
    duckdbMemoryMb: null,
    config: {
      memoryLimit: opts.duckdb?.memoryLimit ?? 'default',
      threads: opts.duckdb?.threads ?? 0,
      loadMode: process.env['DATASET_LOAD_MODE']?.trim() || 'table',
      concurrency: 0,
      timeoutMs: 0,
      iterations: opts.iterations,
    },
    latency: {},
    truncated: [],
    counts: emptyCounts(),
  });

  try {
    // ---- generate ----
    opts.log(`[${label}] generating ${games} games ...`);
    let gen: GenerateStageResult | null;
    if (opts.inProcess) {
      try {
        gen = await generateStage(scale, dir, opts.reuseData);
      } catch (err) {
        return { run: emptyRun('generate_failed', err instanceof Error ? err.message : String(err)), duckdbVersion: 'unknown' };
      }
    } else {
      const genResult = path.join(resultDir, 'generate.json');
      const w = runWorker(
        { stage: 'generate', multiplier: scale, dir, result: genResult, reuse: opts.reuseData, iterations: opts.iterations, workloadBudgetMs: opts.workloadBudgetMs },
        opts,
      );
      gen = readJson<GenerateStageResult>(genResult);
      if (!w.ok || !gen) {
        return {
          run: emptyRun('generate_failed', `generator exited code=${String(w.exitCode)} signal=${String(w.signal)}`),
          duckdbVersion: 'unknown',
        };
      }
    }
    opts.log(`[${label}] generated in ${(gen.generateMs / 1000).toFixed(1)}s${gen.reused ? ' (reused)' : ''}; loading + measuring ...`);

    // ---- measure ----
    let measured: MeasureStageResult | null;
    let crash: string | undefined;
    if (opts.inProcess) {
      measured = await measureStage(dir, opts);
    } else {
      const measureResult = path.join(resultDir, 'measure.json');
      const w = runWorker(
        {
          stage: 'measure',
          multiplier: scale,
          dir,
          result: measureResult,
          reuse: false,
          iterations: opts.iterations,
          workloadBudgetMs: opts.workloadBudgetMs,
          ...(opts.duckdb ? { duckdb: opts.duckdb } : {}),
          ...(opts.governor ? { governor: opts.governor } : {}),
        },
        opts,
      );
      measured = readJson<MeasureStageResult>(measureResult);
      if (!w.ok || !measured) crash = `serving process exited code=${String(w.exitCode)} signal=${String(w.signal)}`;
    }

    const base = emptyRun('crashed', crash ?? '');
    if (!measured) {
      return {
        run: { ...base, parquetBytes: datasetBytes(dir), generateMs: gen.generateMs, generatePeakRssMb: gen.generatePeakRssMb },
        duckdbVersion: 'unknown',
      };
    }
    const run: ScaleRunReport = {
      ...base,
      status: measured.status,
      ...(measured.failure ? { failure: measured.failure } : {}),
      rows: measured.rows,
      parquetBytes: datasetBytes(dir),
      generateMs: gen.generateMs,
      generatePeakRssMb: gen.generatePeakRssMb,
      loadMs: measured.loadMs,
      rssAfterLoadMb: measured.rssAfterLoadMb,
      peakRssAfterLoadMb: measured.peakRssAfterLoadMb,
      peakRssMb: measured.peakRssMb,
      duckdbMemoryMb: measured.duckdbMemoryMb,
      config: measured.config,
      latency: measured.latency,
      truncated: measured.truncated,
      counts: measured.counts,
    };
    if (measured.status === 'ok') delete run.failure;
    return { run, duckdbVersion: measured.duckdbVersion };
  } finally {
    fs.rmSync(resultDir, { recursive: true, force: true });
    if (!opts.keepData) fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function collectHardware(): ScaleHardware {
  return {
    cpus: os.availableParallelism(),
    cpuModel: os.cpus()[0]?.model.trim() ?? 'unknown',
    totalMemGb: os.totalmem() / 1024 ** 3,
    platform: `${os.platform()} ${os.release()}`,
    node: process.version,
    loadAvg: os.loadavg() as [number, number, number],
  };
}

export async function runScaleBench(opts: ScaleOptions): Promise<ScaleReport> {
  const hardware = collectHardware(); // load average BEFORE the benchmark adds its own load
  const runs: ScaleRunReport[] = [];
  let duckdbVersion = 'unknown';
  for (const scale of [...opts.multipliers, ...(opts.league ? (['league'] as const) : [])]) {
    const res = await runScale(scale, opts);
    runs.push(res.run);
    if (res.duckdbVersion !== 'unknown') duckdbVersion = res.duckdbVersion;
    opts.log(`[${scale === 'league' ? scale : `${scale}x`}] ${res.run.status}`);
  }
  return {
    schemaVersion: SCALE_REPORT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    duckdbVersion,
    hardware,
    runs,
  };
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

function envFlag(name: string): boolean {
  return /^(1|true|yes)$/i.test(process.env[name]?.trim() ?? '');
}

export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): ScaleOptions {
  const memoryLimit = env['SCALE_DUCKDB_MEMORY_LIMIT']?.trim() || undefined;
  const threadsRaw = env['SCALE_DUCKDB_THREADS']?.trim();
  const threads = threadsRaw ? parsePositiveIntEnv('SCALE_DUCKDB_THREADS', threadsRaw, 1) : undefined;
  const timeoutRaw = env['SCALE_TIMEOUT_MS']?.trim();
  const dataRoot = env['SCALE_DATA_DIR']?.trim() ? path.resolve(env['SCALE_DATA_DIR'].trim()) : path.join(os.tmpdir(), `fulcrum-scale-${process.pid}`);
  return {
    multipliers: parseMultipliers(env['SCALE_MULTIPLIERS']),
    league: !/^(0|off|false|no)$/i.test(env['SCALE_LEAGUE']?.trim() ?? ''),
    iterations: parsePositiveIntEnv('SCALE_ITERATIONS', env['SCALE_ITERATIONS'], 3),
    dataRoot,
    keepData: envFlag('SCALE_KEEP_DATA') || envFlag('SCALE_REUSE_DATA'),
    reuseData: envFlag('SCALE_REUSE_DATA'),
    ...(memoryLimit || threads ? { duckdb: { ...(memoryLimit ? { memoryLimit } : {}), ...(threads ? { threads } : {}) } } : {}),
    ...(timeoutRaw ? { governor: { timeoutMs: parsePositiveIntEnv('SCALE_TIMEOUT_MS', timeoutRaw, 10_000) } } : {}),
    workloadBudgetMs: parsePositiveIntEnv('SCALE_WORKLOAD_BUDGET_MS', env['SCALE_WORKLOAD_BUDGET_MS'], 180_000),
    inProcess: false,
    generateHeapMb: parsePositiveIntEnv('SCALE_HEAP_MB', env['SCALE_HEAP_MB'], 12_288),
    log: (line) => console.error(line),
  };
}

async function workerMain(raw: string): Promise<void> {
  const args = JSON.parse(raw) as WorkerArgs;
  if (args.stage === 'generate') {
    const res = await generateStage(args.multiplier, args.dir, args.reuse);
    fs.writeFileSync(args.result, JSON.stringify(res));
    return;
  }
  const res = await measureStage(args.dir, {
    iterations: args.iterations,
    workloadBudgetMs: args.workloadBudgetMs,
    ...(args.duckdb ? { duckdb: args.duckdb } : {}),
    ...(args.governor ? { governor: args.governor } : {}),
  });
  fs.writeFileSync(args.result, JSON.stringify(res));
}

async function main(): Promise<void> {
  const workerIdx = process.argv.indexOf('--worker');
  if (workerIdx !== -1) {
    await workerMain(process.argv[workerIdx + 1]!);
    return;
  }

  const opts = optionsFromEnv();
  const reportDir = process.env['SCALE_REPORT_DIR']?.trim() ? path.resolve(process.env['SCALE_REPORT_DIR'].trim()) : path.resolve(process.cwd(), '../..');
  opts.log(`scale bench: multipliers=${opts.multipliers.join(',')} league=${String(opts.league)} iterations=${opts.iterations} data=${opts.dataRoot}`);

  const report = await runScaleBench(opts);
  if (!opts.keepData) fs.rmSync(opts.dataRoot, { recursive: true, force: true });

  const thresholdsPath = path.resolve(path.dirname(SELF), '../scale-thresholds.json');
  const enforce = (process.env['SCALE_THRESHOLDS']?.trim() ?? '') !== 'off' && fs.existsSync(thresholdsPath);
  const violations = enforce ? checkThresholds(report, parseThresholds(JSON.parse(fs.readFileSync(thresholdsPath, 'utf8')))) : [];

  fs.writeFileSync(path.join(reportDir, 'scale-report.json'), JSON.stringify({ ...report, violations }, null, 2));
  const markdown = renderMarkdown(report, violations);
  fs.writeFileSync(path.join(reportDir, 'scale-report.md'), markdown);
  console.info(markdown);
  if (violations.length > 0) {
    console.error(`\nScale thresholds violated (${violations.length}); see ${thresholdsPath}`);
    process.exitCode = 1;
  }
  if (report.runs.some((r) => r.status !== 'ok')) process.exitCode = process.exitCode ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  main().catch((err) => {
    console.error('Scale benchmark failed:', err);
    process.exit(1);
  });
}
