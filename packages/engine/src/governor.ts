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
export const DEFAULT_DUCKDB_MEMORY_LIMIT = '1GB';

/** Base class so the HTTP layer can map engine failures without matching message strings. */
export class QueryGovernanceError extends Error {
  constructor(
    message: string,
    readonly kind: 'timeout' | 'overloaded' | 'invalid',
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
  constructor(retryAfterSec = 1) {
    super('Server is busy; too many queries queued', 'overloaded', retryAfterSec);
    this.name = 'QueryOverloadedError';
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

/** Parses a positive-integer env value; unset/blank/invalid -> fallback. */
export function resolvePositiveInt(option: number | undefined, envValue: string | undefined, fallback: number): number {
  if (typeof option === 'number' && Number.isInteger(option) && option > 0) return option;
  const raw = envValue?.trim() || undefined;
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

export interface GovernorOptions {
  timeoutMs?: number;
  maxConcurrent?: number;
  maxQueued?: number;
}

export interface GovernorStats {
  active: number;
  queued: number;
  maxConcurrent: number;
  maxQueued: number;
  timeoutMs: number;
  timeouts: number;
  rejected: number;
}

interface RequestScope {
  conns: Set<DuckDBConnection>;
  timedOut: boolean;
  timeoutMs: number;
}

const scopeStore = new AsyncLocalStorage<RequestScope>();

/**
 * Runs one SQL statement on a fresh connection (closed in `finally`). When called inside
 * `QueryGovernor.run`, the connection joins the request's deadline scope so `interrupt()` reaches it.
 */
export async function runQueryAll(instance: DuckDBInstance, sql: string) {
  const scope = scopeStore.getStore();
  if (scope?.timedOut) throw new QueryTimeoutError(scope.timeoutMs);
  const conn = await instance.connect();
  scope?.conns.add(conn);
  try {
    if (scope?.timedOut) throw new QueryTimeoutError(scope.timeoutMs);
    return await conn.runAndReadAll(sql);
  } catch (err) {
    if (scope?.timedOut) throw new QueryTimeoutError(scope.timeoutMs);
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
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private timeouts = 0;
  private rejected = 0;

  constructor(options: GovernorOptions = {}) {
    this.timeoutMs = resolvePositiveInt(options.timeoutMs, process.env['QUERY_TIMEOUT_MS'], DEFAULT_QUERY_TIMEOUT_MS);
    this.maxConcurrent = resolvePositiveInt(
      options.maxConcurrent,
      process.env['MAX_CONCURRENT_QUERIES'],
      DEFAULT_MAX_CONCURRENT_QUERIES,
    );
    this.maxQueued = resolvePositiveInt(
      options.maxQueued,
      process.env['MAX_QUEUED_QUERIES'],
      DEFAULT_MAX_QUEUED_QUERIES,
    );
  }

  stats(): GovernorStats {
    return {
      active: this.active,
      queued: this.waiters.length,
      maxConcurrent: this.maxConcurrent,
      maxQueued: this.maxQueued,
      timeoutMs: this.timeoutMs,
      timeouts: this.timeouts,
      rejected: this.rejected,
    };
  }

  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return;
    }
    if (this.waiters.length >= this.maxQueued) {
      this.rejected += 1;
      throw new QueryOverloadedError(1);
    }
    // The releasing request hands its slot straight to the next waiter (active stays constant).
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active -= 1;
  }

  /**
   * Executes `fn` (one logical request, typically several SQL statements) under a concurrency slot and
   * a wall-clock deadline measured from slot acquisition. On expiry every live connection of the
   * request is interrupted and the request rejects with `QueryTimeoutError`.
   */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    const scope: RequestScope = { conns: new Set(), timedOut: false, timeoutMs: this.timeoutMs };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        scope.timedOut = true;
        this.timeouts += 1;
        for (const conn of scope.conns) {
          try {
            conn.interrupt();
          } catch {
            // connection already finished/closed
          }
        }
        reject(new QueryTimeoutError(this.timeoutMs));
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([scopeStore.run(scope, fn), deadline]);
    } finally {
      if (timer) clearTimeout(timer);
      this.release();
      // If the deadline won, `fn` may still be unwinding; swallow its eventual rejection.
      deadline.catch(() => undefined);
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
