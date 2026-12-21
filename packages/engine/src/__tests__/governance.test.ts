import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { QueryASTSchema, type QueryAST } from '@fulcrum/core';
import {
  QueryAbortedError,
  QueryGovernor,
  QueryOverloadedError,
  QueryRejectedError,
  QueryTimeoutError,
  FulcrumQueryRunner,
  LruCache,
  ResultCache,
  compileFilterNodeToSql,
  evaluateQueryWithOracle,
  generateNbaDataset,
  resolveDuckDbConfig,
  resolvePositiveInt,
  resolveQueryCacheMaxBytes,
  runQueryAll,
  writeDatasetToParquet,
} from '../index.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('query governor (ADR-0018)', () => {
  it('never runs more than maxConcurrent requests at once and queues the rest in order', async () => {
    const gov = new QueryGovernor({ maxConcurrent: 2, maxQueued: 10, timeoutMs: 5000 });
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    await Promise.all(
      Array.from({ length: 7 }, (_, i) =>
        gov.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          order.push(i);
          await sleep(15);
          active -= 1;
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(gov.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it('rejects with QueryOverloadedError (retry hint) once the bounded wait queue is full', async () => {
    const gov = new QueryGovernor({ maxConcurrent: 1, maxQueued: 2, timeoutMs: 5000 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const running = [gov.run(() => gate), gov.run(() => gate), gov.run(() => gate)];
    await sleep(5);
    expect(gov.stats()).toMatchObject({ active: 1, queued: 2 });
    const overflow = gov.run(async () => 'x');
    await expect(overflow).rejects.toBeInstanceOf(QueryOverloadedError);
    await expect(overflow).rejects.toMatchObject({ kind: 'overloaded', retryAfterSec: 1 });
    expect(gov.stats().rejected).toBe(1);
    release();
    await Promise.all(running);
    expect(gov.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it('interrupts a runaway DuckDB statement at the deadline (QueryTimeoutError) and stays usable', async () => {
    const instance = await DuckDBInstance.create(':memory:');
    try {
      const gov = new QueryGovernor({ maxConcurrent: 2, timeoutMs: 250 });
      const t0 = performance.now();
      await expect(
        gov.run(() =>
          runQueryAll(instance, 'SELECT count(*) FROM range(3000000000) a, range(3000000000) b WHERE (a.range + b.range) % 7 = 0'),
        ),
      ).rejects.toBeInstanceOf(QueryTimeoutError);
      expect(performance.now() - t0).toBeLessThan(4000);
      expect(gov.stats().timeouts).toBe(1);
      // the slot was released and the instance still answers
      const ok = await gov.run(() => runQueryAll(instance, 'SELECT 42 AS v'));
      expect(Number(ok.getRowObjects()[0]?.['v'])).toBe(42);
    } finally {
      instance.closeSync();
    }
  }, 30_000);

  it('maps DuckDB parser/depth errors to QueryRejectedError (client fault), keeps other failures raw', async () => {
    const instance = await DuckDBInstance.create(':memory:');
    try {
      await expect(runQueryAll(instance, 'SELEKT nonsense')).rejects.toBeInstanceOf(QueryRejectedError);
      const deep = `SELECT ${'('.repeat(1200)}1${')'.repeat(1200)}`;
      await expect(runQueryAll(instance, deep)).rejects.toBeInstanceOf(QueryRejectedError);
      const other = await runQueryAll(instance, 'SELECT 1/0 AS x').catch((e: unknown) => e);
      expect(other).not.toBeInstanceOf(QueryRejectedError);
    } finally {
      instance.closeSync();
    }
  });

  it('applies explicit memory_limit, threads and an absolute writable temp_directory to the instance', async () => {
    const cfg = resolveDuckDbConfig(os.tmpdir(), { memoryLimit: '512MB', threads: 2 });
    expect(cfg['threads']).toBe('2');
    expect(path.isAbsolute(cfg['temp_directory'] as string)).toBe(true);
    fs.accessSync(cfg['temp_directory'] as string, fs.constants.W_OK);
    expect(() => resolveDuckDbConfig(os.tmpdir(), { memoryLimit: 'lots' })).toThrow(/DUCKDB_MEMORY_LIMIT/);

    const instance = await DuckDBInstance.create(':memory:', cfg);
    try {
      const res = await runQueryAll(
        instance,
        "SELECT current_setting('memory_limit') AS m, current_setting('threads') AS t, current_setting('temp_directory') AS d",
      );
      const row = res.getRowObjects()[0]!;
      expect(Number(row['t'])).toBe(2);
      expect(String(row['d'])).toBe(cfg['temp_directory']);
      expect(String(row['m'])).toMatch(/48\d(\.\d+)? MiB|512(\.0)? ?MB|488/i);
    } finally {
      instance.closeSync();
    }
  });
});

const HEAVY_SQL =
  'SELECT count(*) FROM range(3000000000) a, range(3000000000) b WHERE (a.range + b.range) % 7 = 0';

/** Heavy-statement tests spill to the OS temp dir (never the repo's `.tmp`) and cap memory so a leak cannot fill the disk. */
const heavyInstance = () =>
  DuckDBInstance.create(':memory:', {
    threads: '2',
    memory_limit: '256MB',
    temp_directory: path.join(os.tmpdir(), `fulcrum-gov-test-${process.pid}`),
    max_temp_directory_size: '2GB',
  });

/** Resolves true once `p` has settled (either way) within `ms`, false otherwise. */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([p.then(() => true, () => true), sleep(ms).then(() => false)]);
}

describe('governor: orphan statements, queue deadline and client abort (ADR-0018 amendment)', () => {
  it('a failing statement interrupts its still-running siblings promptly (no orphan DuckDB work)', async () => {
    const instance = await heavyInstance();
    try {
      const gov = new QueryGovernor({ maxConcurrent: 2, timeoutMs: 60_000 });
      let heavy!: Promise<unknown>;
      const t0 = performance.now();
      const request = gov.run(async () => {
        heavy = runQueryAll(instance, HEAVY_SQL);
        heavy.catch(() => undefined);
        // mirrors computeQuery/computeChemistry: sibling statements fanned out with Promise.all
        return Promise.all([heavy, runQueryAll(instance, 'SELECT 1/0::INTEGER AS boom').then((r) => r.getRowObjects()), sleep(20).then(() => runQueryAll(instance, 'SELECT * FROM table_that_does_not_exist'))]);
      });
      await expect(request).rejects.toThrow();
      // The heavy sibling would run for minutes; it must be interrupted right after the failure.
      expect(await settlesWithin(heavy, 3_000)).toBe(true);
      expect(performance.now() - t0).toBeLessThan(6_000);
      await expect(heavy).rejects.toBeInstanceOf(QueryAbortedError);
      expect(gov.stats()).toMatchObject({ active: 0, queued: 0 });
      // the instance is not wedged by a still-running cross join
      const t1 = performance.now();
      expect(Number((await runQueryAll(instance, 'SELECT 7 AS v')).getRowObjects()[0]?.['v'])).toBe(7);
      expect(performance.now() - t1).toBeLessThan(1_000);
    } finally {
      instance.closeSync();
    }
  }, 30_000);

  it('statements that try to start after the request ended are refused instead of running', async () => {
    const instance = await heavyInstance();
    try {
      const gov = new QueryGovernor({ timeoutMs: 60_000 });
      let late!: Promise<unknown>;
      await expect(
        gov.run(async () => {
          late = sleep(50).then(() => runQueryAll(instance, HEAVY_SQL));
          late.catch(() => undefined);
          throw new Error('first statement failed');
        }),
      ).rejects.toThrow('first statement failed');
      await expect(late).rejects.toBeInstanceOf(QueryAbortedError);
    } finally {
      instance.closeSync();
    }
  });

  it('a queued request that waits longer than maxQueueWaitMs is shed with QueryOverloadedError (503 + Retry-After)', async () => {
    const gov = new QueryGovernor({ maxConcurrent: 1, maxQueued: 4, maxQueueWaitMs: 80, timeoutMs: 5_000 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holder = gov.run(() => gate);
    await sleep(5);
    const t0 = performance.now();
    const queued = gov.run(async () => 'never runs');
    await expect(queued).rejects.toBeInstanceOf(QueryOverloadedError);
    await expect(queued).rejects.toMatchObject({ kind: 'overloaded', retryAfterSec: 1 });
    expect(performance.now() - t0).toBeGreaterThanOrEqual(70);
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(gov.stats()).toMatchObject({ queued: 0, rejected: 1, maxQueueWaitMs: 80 });
    release();
    await holder;
    expect(gov.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it('a request that is granted a slot before its queue deadline runs normally', async () => {
    const gov = new QueryGovernor({ maxConcurrent: 1, maxQueueWaitMs: 2_000 });
    const order: number[] = [];
    await Promise.all([0, 1, 2].map((i) => gov.run(async () => { await sleep(20); order.push(i); })));
    expect(order).toEqual([0, 1, 2]);
    expect(gov.stats().rejected).toBe(0);
  });

  it('an aborted signal frees the queue slot immediately and never runs the work', async () => {
    const gov = new QueryGovernor({ maxConcurrent: 1, maxQueued: 1, maxQueueWaitMs: 5_000, timeoutMs: 5_000 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holder = gov.run(() => gate);
    await sleep(5);
    const ac = new AbortController();
    let ran = false;
    const queued = gov.run(async () => { ran = true; }, { signal: ac.signal });
    await sleep(5);
    expect(gov.stats().queued).toBe(1);
    // queue is full: a second waiter is shed...
    await expect(gov.run(async () => 'x')).rejects.toBeInstanceOf(QueryOverloadedError);
    ac.abort();
    await expect(queued).rejects.toBeInstanceOf(QueryAbortedError);
    expect(gov.stats()).toMatchObject({ queued: 0, aborted: 1 });
    // ...but the abandoned place is free again for someone else
    const next = gov.run(async () => 'ok');
    release();
    await holder;
    await expect(next).resolves.toBe('ok');
    expect(ran).toBe(false);
    // an already-aborted signal never even queues
    const dead = new AbortController();
    dead.abort();
    await expect(gov.run(async () => 'x', { signal: dead.signal })).rejects.toBeInstanceOf(QueryAbortedError);
  });

  it('aborting a RUNNING request interrupts its DuckDB statement and releases the slot', async () => {
    const instance = await heavyInstance();
    try {
      const gov = new QueryGovernor({ maxConcurrent: 1, timeoutMs: 60_000 });
      const ac = new AbortController();
      const t0 = performance.now();
      const running = gov.run(() => runQueryAll(instance, HEAVY_SQL), { signal: ac.signal });
      running.catch(() => undefined);
      await sleep(100);
      expect(gov.stats().active).toBe(1);
      ac.abort();
      await expect(running).rejects.toBeInstanceOf(QueryAbortedError);
      expect(performance.now() - t0).toBeLessThan(3_000);
      expect(gov.stats()).toMatchObject({ active: 0, aborted: 1 });
      expect(Number((await gov.run(() => runQueryAll(instance, 'SELECT 3 AS v'))).getRowObjects()[0]?.['v'])).toBe(3);
    } finally {
      instance.closeSync();
    }
  }, 30_000);

  it('invalid explicit limits throw a clear startup error; blank/unset use the default', () => {
    expect(resolvePositiveInt('X', undefined, undefined, 7)).toBe(7);
    expect(resolvePositiveInt('X', undefined, '', 7)).toBe(7);
    expect(resolvePositiveInt('X', undefined, '   ', 7)).toBe(7);
    expect(resolvePositiveInt('X', undefined, ' 12 ', 7)).toBe(12);
    expect(resolvePositiveInt('X', 3, '12', 7)).toBe(3);
    for (const bad of ['0', '-1', '1.5', 'abc', '10s', '1e3']) {
      expect(() => resolvePositiveInt('QUERY_TIMEOUT_MS', undefined, bad, 7)).toThrow(/QUERY_TIMEOUT_MS/);
    }
    expect(() => resolvePositiveInt('X', 0, undefined, 7)).toThrow(/Invalid X/);
    expect(() => resolvePositiveInt('X', -2, undefined, 7)).toThrow(/Invalid X/);
    expect(() => new QueryGovernor({ timeoutMs: 0 })).toThrow(/QUERY_TIMEOUT_MS/);
    const prev = process.env['MAX_QUEUE_WAIT_MS'];
    process.env['MAX_QUEUE_WAIT_MS'] = 'soon';
    try {
      expect(() => new QueryGovernor()).toThrow(/MAX_QUEUE_WAIT_MS/);
      process.env['MAX_QUEUE_WAIT_MS'] = '';
      expect(new QueryGovernor().maxQueueWaitMs).toBe(5_000);
    } finally {
      if (prev === undefined) delete process.env['MAX_QUEUE_WAIT_MS'];
      else process.env['MAX_QUEUE_WAIT_MS'] = prev;
    }
  });
});

describe('result cache + abort: shared in-flight work (ADR-0018 amendment)', () => {
  it('one caller disconnecting does not fail the callers that joined its in-flight request', async () => {
    const cache = new ResultCache(8);
    let aborted = false;
    let calls = 0;
    const compute = (signal: AbortSignal) => {
      calls += 1;
      signal.addEventListener('abort', () => (aborted = true));
      return sleep(60).then(() => ({ ok: true }));
    };
    const first = new AbortController();
    const a = cache.getOrCompute('k', compute, first.signal);
    const b = cache.getOrCompute('k', compute);
    first.abort();
    await expect(a).rejects.toBeInstanceOf(QueryAbortedError);
    await expect(b).resolves.toEqual({ ok: true });
    expect(calls).toBe(1);
    expect(aborted).toBe(false);
    expect(cache.stats().size).toBe(1); // the finished work is still cached
  });

  it('the computation is aborted only when EVERY interested caller is gone, and is not left joinable', async () => {
    const cache = new ResultCache(8);
    let computeSignal!: AbortSignal;
    let calls = 0;
    const compute = (signal: AbortSignal) => {
      calls += 1;
      computeSignal = signal;
      return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new QueryAbortedError())));
    };
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = cache.getOrCompute('k', compute, c1.signal);
    const p2 = cache.getOrCompute('k', compute, c2.signal);
    p1.catch(() => undefined);
    p2.catch(() => undefined);
    c1.abort();
    await sleep(5);
    expect(computeSignal.aborted).toBe(false);
    c2.abort();
    await expect(p2).rejects.toBeInstanceOf(QueryAbortedError);
    expect(computeSignal.aborted).toBe(true);
    // a newcomer starts a fresh computation instead of joining the cancelled one
    const fresh = cache.getOrCompute('k', async () => 'fresh');
    await expect(fresh).resolves.toBe('fresh');
    expect(calls).toBe(1);
    expect(cache.stats().size).toBe(1);
  });

  it('an already-aborted caller never starts work', async () => {
    const cache = new ResultCache(8);
    const ac = new AbortController();
    ac.abort();
    let calls = 0;
    await expect(cache.getOrCompute('k', async () => { calls += 1; return 1; }, ac.signal)).rejects.toBeInstanceOf(QueryAbortedError);
    expect(calls).toBe(0);
  });
});

describe('result cache bounds (ADR-0018)', () => {
  it('evicts by approximate bytes in addition to entry count and skips oversized entries', () => {
    const lru = new LruCache<string>(100, 100);
    lru.set('a', 'x', 40);
    lru.set('b', 'x', 40);
    lru.set('c', 'x', 40); // 120 > 100 -> evicts oldest ('a')
    expect(lru.keys()).toEqual(['b', 'c']);
    expect(lru.bytes).toBe(80);
    lru.set('huge', 'x', 101); // larger than the whole budget: not stored, nothing evicted
    expect(lru.keys()).toEqual(['b', 'c']);
    lru.set('b', 'x', 10); // re-set accounts the delta, not a double count
    expect(lru.bytes).toBe(50);
    lru.delete('c');
    expect(lru.bytes).toBe(10);
  });

  it('ResultCache stays under maxBytes and reports bytes in stats', async () => {
    const cache = new ResultCache(50, 4000);
    for (let i = 0; i < 20; i++) {
      await cache.getOrCompute(`k${i}`, async () => ({ pad: 'z'.repeat(400), i }));
    }
    const stats = cache.stats();
    expect(stats.bytes).toBeLessThanOrEqual(4000);
    expect(stats.size).toBeLessThan(20);
    expect(stats.maxBytes).toBe(4000);
  });

  it('normalizes QUERY_CACHE_MAX_BYTES (blank -> default, invalid/non-positive -> startup error)', () => {
    expect(resolveQueryCacheMaxBytes(undefined, '  ')).toBe(64 * 1024 * 1024);
    for (const bad of ['nope', '0', '-1', '1.5']) expect(() => resolveQueryCacheMaxBytes(undefined, bad)).toThrow(/QUERY_CACHE_MAX_BYTES/);
    expect(resolveQueryCacheMaxBytes(undefined, ' 2048 ')).toBe(2048);
    expect(resolveQueryCacheMaxBytes(99, '2048')).toBe(99);
  });
});

describe('runner governance + cache keys + empty-OR identity (ADR-0018)', () => {
  const dir = path.join(os.tmpdir(), `fulcrum-governance-${process.pid}-${Date.now()}`);
  let runner: FulcrumQueryRunner;
  let raw: ReturnType<typeof generateNbaDataset>;
  const astFor = (over: Record<string, unknown> = {}): QueryAST =>
    QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: ['jamal_murray'], withoutIds: [] },
      minPossessions: 10,
      customMetrics: [],
      ...over,
    });

  beforeAll(async () => {
    raw = generateNbaDataset({ games: 40, seed: 20260421 });
    await writeDatasetToParquet(dir, { games: 40, seed: 20260421 });
    runner = await FulcrumQueryRunner.create(dir, { cacheSize: 256 });
  });
  afterAll(() => {
    runner?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('300 junk/foreign/stale gameIds share ONE ribbons cache entry; real ids get their own', async () => {
    runner.clearCache();
    const ast = astFor();
    const base = await runner.executeRibbonQuery(ast);
    for (let i = 0; i < 300; i++) {
      await runner.executeRibbonQuery(ast, i % 3 === 0 ? `junk_${i}` : i % 3 === 1 ? `g_${i}'; DROP` : `game-${i}`);
    }
    expect(runner.cacheStats()).toMatchObject({ misses: 1, hits: 300, size: 1 });
    // a real selectable game resolves to itself and caches separately (once)
    const real = base.availableGames[base.availableGames.length - 1]!.gameId;
    const a = await runner.executeRibbonQuery(ast, real);
    const b = await runner.executeRibbonQuery(ast, real);
    expect(a.selectedGameId).toBe(real);
    expect(b).toEqual(a);
    expect(runner.cacheStats().size).toBe(2);
    // a valid game id of ANOTHER team's season is not selectable here -> shares the default entry
    const foreign = raw.stints.find((s) => s.offense_team_id === 'bos' && !base.availableGames.some((g) => g.gameId === s.game_id));
    if (foreign) {
      await runner.executeRibbonQuery(ast, foreign.game_id);
      expect(runner.cacheStats().size).toBe(2);
    }
  });

  it('a failing statement of a real endpoint (chemistry, ribbons, query fan-out) interrupts the sibling statements', async () => {
    const realRun = DuckDBConnection.prototype.runAndReadAll;
    for (const execute of [
      () => runner.executeChemistryQuery(astFor({ minPossessions: 11 })),
      () => runner.executeQuery(astFor({ minPossessions: 12 })),
    ]) {
      runner.clearCache();
      let n = 0;
      const interrupt = vi.spyOn(DuckDBConnection.prototype, 'interrupt');
      const run = vi.spyOn(DuckDBConnection.prototype, 'runAndReadAll').mockImplementation(function (
        this: DuckDBConnection,
        ...args: Parameters<DuckDBConnection['runAndReadAll']>
      ) {
        n += 1;
        return n === 2 ? Promise.reject(new Error('statement 2 exploded')) : realRun.apply(this, args);
      });
      try {
        await expect(execute()).rejects.toThrow('statement 2 exploded');
        expect(interrupt.mock.calls.length).toBeGreaterThanOrEqual(1); // siblings were still running -> interrupted
        expect(runner.governorStats()).toMatchObject({ active: 0, queued: 0 });
      } finally {
        run.mockRestore();
        interrupt.mockRestore();
      }
    }
    // not wedged afterwards
    runner.clearCache();
    expect((await runner.executeChemistryQuery(astFor())).nodes.length).toBeGreaterThan(0);
  });

  it('id order and duplicates do not mint new keys; labels/footnote come from the normalized AST', async () => {
    runner.clearCache();
    const a = await runner.executeQuery(astFor({ wowy: { withIds: ['jamal_murray', 'aaron_gordon'], withoutIds: [] } }));
    const b = await runner.executeQuery(
      astFor({ wowy: { withIds: ['aaron_gordon', 'jamal_murray', 'jamal_murray'], withoutIds: [] } }),
    );
    expect(runner.cacheStats()).toMatchObject({ misses: 1, hits: 1, size: 1 });
    expect(b.cohortA.possessions).toBe(a.cohortA.possessions);
    // the echoed AST is the caller's own, untouched
    expect(b.ast.wowy.withIds).toEqual(['aaron_gordon', 'jamal_murray', 'jamal_murray']);
  });

  it('empty OR matches nothing, empty AND matches everything (independent domain invariant)', async () => {
    expect(compileFilterNodeToSql({ type: 'group', op: 'OR', children: [] }, 'offense')).toBe('FALSE');
    expect(compileFilterNodeToSql({ type: 'group', op: 'AND', children: [] }, 'offense')).toBe('TRUE');

    const none = astFor({ wowy: { withIds: [], withoutIds: [] } });
    const unfiltered = await runner.executeQuery(none);
    const emptyAnd = await runner.executeQuery({ ...none, filter: { type: 'group', op: 'AND', children: [] } });
    const emptyOr = await runner.executeQuery({ ...none, filter: { type: 'group', op: 'OR', children: [] } });
    const notEmptyOr = await runner.executeQuery({
      ...none,
      filter: { type: 'not', child: { type: 'group', op: 'OR', children: [] } },
    });
    expect(emptyAnd.cohortA.possessions).toBe(unfiltered.cohortA.possessions);
    expect(unfiltered.cohortA.possessions).toBeGreaterThan(0);
    // Domain truth, independent of the SQL/oracle mirror: a disjunction of nothing is unsatisfiable.
    expect(emptyOr.cohortA.possessions).toBe(0);
    expect(emptyOr.cohortB.possessions).toBe(0);
    expect(notEmptyOr.cohortA.possessions).toBe(unfiltered.cohortA.possessions);

    const oracle = evaluateQueryWithOracle(
      { ...none, filter: { type: 'group', op: 'OR', children: [] } },
      'den',
      raw.stints,
      raw.events,
    );
    expect(oracle.cohortA.off.possessions).toBe(0);
    expect(oracle.cohortB.off.possessions).toBe(0);
  });

  it('exposes dataset info and a SELECT 1 liveness probe through the isolated-connection path', async () => {
    expect(await runner.ping()).toBe(true);
    expect(runner.datasetInfo.source).toBe('synthetic');
    expect(runner.datasetInfo.manifest?.counts.stints).toBe(raw.stints.length);
    expect(runner.governorStats()).toMatchObject({ maxConcurrent: 8, timeoutMs: 10_000 });
  });

  it('serves legacy Parquet (no defense_context_flags) via the documented, warned COALESCE fallback', async () => {
    const legacy = path.join(os.tmpdir(), `fulcrum-legacy-fallback-${process.pid}-${Date.now()}`);
    fs.mkdirSync(legacy, { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let legacyRunner: FulcrumQueryRunner | undefined;
    try {
      for (const f of ['teams.parquet', 'players.parquet', 'events.parquet']) {
        fs.copyFileSync(path.join(dir, f), path.join(legacy, f));
      }
      const inst = await DuckDBInstance.create(':memory:');
      try {
        const src = path.join(dir, 'stints.parquet').replace(/'/g, "''");
        const dst = path.join(legacy, 'stints.parquet').replace(/'/g, "''");
        const conn = await inst.connect();
        await conn.run(
          `COPY (SELECT * EXCLUDE (defense_context_flags) FROM read_parquet('${src}')) TO '${dst}' (FORMAT PARQUET, COMPRESSION ZSTD)`,
        );
        conn.closeSync();
      } finally {
        inst.closeSync();
      }
      legacyRunner = await FulcrumQueryRunner.create(legacy, { cacheSize: 0 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('lacks defense_context_flags'));
      expect(legacyRunner.datasetInfo.source).toBe('external'); // no manifest -> external
      // The derived defender flags equal the opposing side's offense flags for the same window,
      // matching the dual-perspective columns the current generator writes.
      const ast = astFor({
        wowy: { withIds: [], withoutIds: [] },
        filter: { type: 'context', flag: 'vs_top10_def', value: true },
      });
      const viaLegacy = await legacyRunner.executeQuery(ast);
      const viaCurrent = await runner.executeQuery(ast);
      expect(viaLegacy.cohortA.defPossessions).toBe(viaCurrent.cohortA.defPossessions);
      expect(viaLegacy.cohortA.defPossessions).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
      legacyRunner?.close();
      fs.rmSync(legacy, { recursive: true, force: true });
    }
  });
});
