import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { QueryASTSchema, type QueryAST } from '@fulcrum/core';
import {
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

  it('normalizes QUERY_CACHE_MAX_BYTES (blank/invalid -> default)', () => {
    expect(resolveQueryCacheMaxBytes(undefined, '  ')).toBe(64 * 1024 * 1024);
    expect(resolveQueryCacheMaxBytes(undefined, 'nope')).toBe(64 * 1024 * 1024);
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
