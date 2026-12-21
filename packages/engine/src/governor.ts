import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';

/**
 * Query resource governance (ADR-0018): per-request deadline via `connection.interrupt()`, a
 * concurrency semaphore with a bounded wait queue, and DuckDB instance limits. Per-query
 * connection isolation (ADR-0007) is preserved: every statement still gets its own connection.
 */

export const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_CONCURRENT_QUERIES = 8;
export const DEFAULT_MAX_QUEUED_QUERIES = 64;
/** A request that cannot get a slot within this long is shed with 503 + Retry-After instead of waiting forever. */
export const DEFAULT_MAX_QUEUE_WAIT_MS = 5_000;
export const DEFAULT_DUCKDB_MEMORY_LIMIT = '1GB';

/** Base class so the HTTP layer can map engine failures without matching message strings. */
export class QueryGovernanceError extends Error {
  constructor(
    message: string,
    readonly kind: 'timeout' | 'overloaded' | 'invalid' | 'aborted',
    readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'QueryGovernanceError';
  }
}

export class QueryTimeoutError extends QueryGovernanceError {
  constructor(timeoutMs: number) {
    super(`Query exceeded the ${timeoutMs}ms deadline`, 'timeout');
    this.name = 'QueryTimeoutError';
  }
}

export class QueryOverloadedError extends QueryGovernanceError {
  constructor(retryAfterSec = 1, message = 'Server is busy; too many queries queued') {
    super(message, 'overloaded', retryAfterSec);
    this.name = 'QueryOverloadedError';
  }
}

/** The caller (typically a disconnected HTTP client) cancelled the request, or a sibling statement failed. */
export class QueryAbortedError extends QueryGovernanceError {
  constructor(message = 'Query was cancelled') {
    super(message, 'aborted');
    this.name = 'QueryAbortedError';
  }
}

/** DuckDB rejected the statement for a reason attributable to client input (parser / depth limits). */
export class QueryRejectedError extends QueryGovernanceError {
  constructor(message: string) {
    super(message, 'invalid');
    this.name = 'QueryRejectedError';
  }
}

/**
 * DuckDB exposes no typed error classes through node-api, so this is the single place where its
 * messages are classified. Everything else (I/O, internal, out-of-memory) stays a 500.
 */
const CLIENT_INPUT_DUCKDB_ERROR = /^Parser Error|Max expression depth|Maximum (?:recursion|stack) depth/i;

export function isClientInputDuckDbError(err: unknown): boolean {
  return err instanceof Error && CLIENT_INPUT_DUCKDB_ERROR.test(err.message);
}

/**
 * Resolves a positive-integer setting. An explicit option wins; otherwise the env value is used.
 * Unset / blank env (`""` from Docker Compose `${VAR:-}`) -> `fallback`. Anything else that is not a
 * positive safe integer is a startup error naming the variable: a typo'd limit must never silently
 * become the default (the API edge fails fast the same way).
 */
export function resolvePositiveInt(
  name: string,
  option: number | undefined,
  envValue: string | undefined,
  fallback: number,
): number {
  if (option !== undefined) {
    if (!Number.isSafeInteger(option) || option <= 0) {
      throw new Error(`Invalid ${name} ${String(option)}; expected a positive integer`);
    }
    return option;
  }
  const raw = envValue?.trim() || undefined;
  if (raw === undefined) return fallback;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name} "${raw}"; expected a positive integer`);
  }
  return parsed;
}

export interface GovernorOptions {
  timeoutMs?: number;
  maxConcurrent?: number;
  maxQueued?: number;
  /** Max time a request may wait for a slot (env MAX_QUEUE_WAIT_MS, default 5000). */
  maxQueueWaitMs?: number;
}

export interface RunOptions {
  /** Aborts the request: leaves the wait queue, or interrupts every live connection of a running request. */
  signal?: AbortSignal;
}

export interface GovernorStats {
  active: number;
  queued: number;
  maxConcurrent: number;
  maxQueued: number;
  maxQueueWaitMs: number;
  timeoutMs: number;
  timeouts: number;
  /** Requests shed with 503: queue full or waited longer than `maxQueueWaitMs`. */
  rejected: number;
  /** Requests cancelled by their caller (client disconnect) while queued or running. */
  aborted: number;
}

interface RequestScope {
  conns: Set<DuckDBConnection>;
  /** Set once the request is over for any reason (deadline, abort, sibling failure, completion). */
  cancel?: QueryGovernanceError;
}

interface Waiter {
  grant: () => void;
}

const scopeStore = new AsyncLocalStorage<RequestScope>();

/**
 * Runs one SQL statement on a fresh connection (closed in `finally`). When called inside
 * `QueryGovernor.run`, the connection joins the request's deadline scope so `interrupt()` reaches it.
 */
export async function runQueryAll(instance: DuckDBInstance, sql: string) {
  const scope = scopeStore.getStore();
  if (scope?.cancel) throw scope.cancel;
  const conn = await instance.connect();
  scope?.conns.add(conn);
  try {
    if (scope?.cancel) throw scope.cancel;
    return await conn.runAndReadAll(sql);
  } catch (err) {
    // An interrupted statement surfaces DuckDB's own "INTERRUPT" error; report why we interrupted it instead.
    if (scope?.cancel) throw scope.cancel;
    if (isClientInputDuckDbError(err)) throw new QueryRejectedError('Query rejected by the database as invalid');
    throw err;
  } finally {
    scope?.conns.delete(conn);
    conn.closeSync();
  }
}

export class QueryGovernor {
  readonly timeoutMs: number;
  readonly maxConcurrent: number;
  readonly maxQueued: number;
  readonly maxQueueWaitMs: number;
  private active = 0;
  private readonly waiters: Waiter[] = [];
  private timeouts = 0;
  private rejected = 0;
  private aborted = 0;

  constructor(options: GovernorOptions = {}) {
    this.timeoutMs = resolvePositiveInt(
      'QUERY_TIMEOUT_MS',
      options.timeoutMs,
      process.env['QUERY_TIMEOUT_MS'],
      DEFAULT_QUERY_TIMEOUT_MS,
    );
    this.maxConcurrent = resolvePositiveInt(
      'MAX_CONCURRENT_QUERIES',
      options.maxConcurrent,
      process.env['MAX_CONCURRENT_QUERIES'],
      DEFAULT_MAX_CONCURRENT_QUERIES,
    );
    this.maxQueued = resolvePositiveInt(
      'MAX_QUEUED_QUERIES',
      options.maxQueued,
      process.env['MAX_QUEUED_QUERIES'],
      DEFAULT_MAX_QUEUED_QUERIES,
    );
    this.maxQueueWaitMs = resolvePositiveInt(
      'MAX_QUEUE_WAIT_MS',
      options.maxQueueWaitMs,
      process.env['MAX_QUEUE_WAIT_MS'],
      DEFAULT_MAX_QUEUE_WAIT_MS,
    );
  }

  stats(): GovernorStats {
    return {
      active: this.active,
      queued: this.waiters.length,
      maxConcurrent: this.maxConcurrent,
      maxQueued: this.maxQueued,
      maxQueueWaitMs: this.maxQueueWaitMs,
      timeoutMs: this.timeoutMs,
      timeouts: this.timeouts,
      rejected: this.rejected,
      aborted: this.aborted,
    };
  }

  /**
   * Takes a slot or waits for one. A waiter leaves the queue (freeing its place) when its caller aborts or
   * when it has waited `maxQueueWaitMs`, so neither a vanished client nor a long-running backlog can pin
   * queue entries forever.
   */
  private acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      this.aborted += 1;
      return Promise.reject(new QueryAbortedError());
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.waiters.length >= this.maxQueued) {
      this.rejected += 1;
      return Promise.reject(new QueryOverloadedError(1));
    }
    return new Promise<void>((resolve, reject) => {
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
      };
      // The releasing request hands its slot straight to the next waiter (active stays constant).
      const waiter: Waiter = {
        grant: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        leave();
        this.rejected += 1;
        reject(new QueryOverloadedError(Math.max(1, Math.ceil(this.maxQueueWaitMs / 1000)), 'Timed out waiting for a query slot'));
      }, this.maxQueueWaitMs);
      const onAbort = () => {
        leave();
        this.aborted += 1;
        reject(new QueryAbortedError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next.grant();
    else this.active -= 1;
  }

  /**
   * Executes `fn` (one logical request, typically several SQL statements) under a concurrency slot and
   * a wall-clock deadline measured from slot acquisition. On expiry or caller abort every live connection
   * of the request is interrupted and the request rejects (`QueryTimeoutError` / `QueryAbortedError`).
   * However the request ends - success, a failing statement among concurrent siblings, deadline, abort -
   * every connection still in its scope is interrupted before the slot is released, so no orphan statement
   * keeps burning CPU after its request is gone.
   */
  async run<T>(fn: () => Promise<T>, options: RunOptions = {}): Promise<T> {
    const { signal } = options;
    await this.acquire(signal);
    const scope: RequestScope = { conns: new Set() };
    const interruptAll = () => {
      for (const conn of scope.conns) {
        try {
          conn.interrupt();
        } catch {
          // connection already finished/closed
        }
      }
    };
    let rejectCancelled!: (err: QueryGovernanceError) => void;
    const cancelled = new Promise<never>((_, reject) => {
      rejectCancelled = reject;
    });
    cancelled.catch(() => undefined);
    const cancel = (err: QueryGovernanceError) => {
      if (scope.cancel) return;
      scope.cancel = err;
      interruptAll();
      rejectCancelled(err);
    };
    const timer = setTimeout(() => {
      this.timeouts += 1;
      cancel(new QueryTimeoutError(this.timeoutMs));
    }, this.timeoutMs);
    const onAbort = () => {
      this.aborted += 1;
      cancel(new QueryAbortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const work = (async () => scopeStore.run(scope, fn))();
    try {
      return await Promise.race([work, cancelled]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // Orphan guard: statements of sibling branches (`Promise.all`) that are still running after the
      // first failure are interrupted, and anything that tries to start later is refused.
      scope.cancel ??= new QueryAbortedError('Request finished');
      interruptAll();
      this.release();
      // If the request ended early, `fn` may still be unwinding; swallow its eventual rejection.
      work.catch(() => undefined);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* DuckDB instance configuration                                                */
/* -------------------------------------------------------------------------- */

export interface DuckDbLimits {
  memoryLimit?: string;
  threads?: number;
  tempDirectory?: string;
}

function isWritableDir(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Absolute, writable spill directory: explicit > os.tmpdir() > <dataDir>/.duckdb-tmp. */
export function resolveTempDirectory(dataDir: string, explicit?: string): string {
  const candidates = [
    explicit?.trim() ? path.resolve(explicit.trim()) : undefined,
    path.join(os.tmpdir(), 'fulcrum-duckdb'),
    path.join(path.resolve(dataDir), '.duckdb-tmp'),
  ].filter((c): c is string => Boolean(c));
  const found = candidates.find(isWritableDir);
  if (!found) throw new Error(`No writable DuckDB temp directory among: ${candidates.join(', ')}`);
  return found;
}

/** Builds the DuckDB config record (all values strings) from options + env, with safe defaults. */
export function resolveDuckDbConfig(dataDir: string, options: DuckDbLimits = {}): Record<string, string> {
  const memoryLimit =
    options.memoryLimit?.trim() || process.env['DUCKDB_MEMORY_LIMIT']?.trim() || DEFAULT_DUCKDB_MEMORY_LIMIT;
  if (!/^\d+(\.\d+)?\s*(KB|MB|GB|TB|KiB|MiB|GiB|TiB)$/i.test(memoryLimit)) {
    throw new Error(`Invalid DUCKDB_MEMORY_LIMIT "${memoryLimit}"; expected e.g. 512MB or 2GB`);
  }
  const threads = resolvePositiveInt(
    'DUCKDB_THREADS',
    options.threads,
    process.env['DUCKDB_THREADS'],
    Math.max(1, Math.min(4, os.availableParallelism())),
  );
  return {
    memory_limit: memoryLimit,
    threads: String(threads),
    temp_directory: resolveTempDirectory(dataDir, options.tempDirectory ?? process.env['DUCKDB_TEMP_DIR']),
  };
}
