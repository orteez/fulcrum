import { createHash } from 'node:crypto';
import type { QueryAST } from '@fulcrum/core';

export const DEFAULT_QUERY_CACHE_SIZE = 256;
/** Approximate byte budget for completed entries (JSON length), enforced in addition to entry count. */
export const DEFAULT_QUERY_CACHE_MAX_BYTES = 64 * 1024 * 1024;

export type QueryCacheEndpoint = 'query' | 'chemistry' | 'ribbons';

export interface QueryCacheStats {
  /** Requests served from a completed entry or by joining an identical in-flight request. */
  hits: number;
  /** Requests that executed DuckDB work. */
  misses: number;
  /** Completed entries currently held (never exceeds `maxSize`). */
  size: number;
  /** Configured capacity; `0` means the cache is disabled. */
  maxSize: number;
  /** Approximate bytes held (sum of JSON lengths of stored values). */
  bytes: number;
  /** Configured byte budget. */
  maxBytes: number;
}

/** Resolves the cache byte budget from an option or raw `QUERY_CACHE_MAX_BYTES` (blank/invalid -> default). */
export function resolveQueryCacheMaxBytes(option?: number, envValue?: string): number {
  if (typeof option === 'number' && Number.isSafeInteger(option) && option > 0) return option;
  const raw = envValue?.trim() || undefined;
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_QUERY_CACHE_MAX_BYTES;
}

/**
 * Resolves the cache capacity from an explicit option or the raw `QUERY_CACHE_SIZE` env value.
 * Env input is normalized with `.trim() || undefined` (Docker Compose `${VAR:-}` passes `""`).
 * Invalid values (non-integer, negative) fall back to the default; `0` disables caching.
 */
export function resolveQueryCacheSize(option?: number, envValue?: string): number {
  const fromOption = typeof option === 'number' && Number.isInteger(option) && option >= 0;
  if (fromOption) return option;
  const raw = envValue?.trim() || undefined;
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return DEFAULT_QUERY_CACHE_SIZE;
}

/** Deterministic JSON with sorted object keys; `undefined` members are dropped like `JSON.stringify`. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(obj[key])}`);
  }
  return `{${parts.join(',')}}`;
}

/** Approximate retained size of a result: UTF-16 JSON length x 2 (cheap, monotone, good enough to bound memory). */
export function approxBytes(value: unknown): number {
  try {
    return (JSON.stringify(value)?.length ?? 0) * 2;
  } catch {
    return 0;
  }
}

/**
 * Canonical cache key for an already-validated AST: stable key ordering, `meta` (display-only
 * title / NL echo) ignored, namespaced by endpoint and by any endpoint-specific extras (ribbons gameId).
 */
export function astCacheKey(
  endpoint: QueryCacheEndpoint,
  ast: QueryAST,
  extra?: Record<string, unknown>,
): string {
  const { meta: _meta, ...semantic } = ast;
  const digest = createHash('sha256')
    .update(canonicalJson({ endpoint, ast: semantic, extra: extra ?? null }))
    .digest('hex');
  return `${endpoint}:${digest}`;
}

/**
 * Bounded least-recently-used cache built on Map insertion order (no dependencies). Bounded by entry
 * count and, optionally, by an approximate byte budget supplied per entry at `set` time.
 */
export class LruCache<V> {
  private readonly entries = new Map<string, { value: V; bytes: number }>();
  private totalBytes = 0;

  constructor(
    readonly maxSize: number,
    readonly maxBytes: number = Number.POSITIVE_INFINITY,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** Returns the value and marks it most-recently-used. */
  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /** Stores a value; an entry larger than the whole byte budget is not cached at all. */
  set(key: string, value: V, bytes = 0): void {
    if (this.maxSize <= 0) return;
    this.delete(key);
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { value, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxSize || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
  }

  delete(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.totalBytes -= entry.bytes;
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  /** Keys from least- to most-recently used (for tests / diagnostics). */
  keys(): string[] {
    return [...this.entries.keys()];
  }
}

/**
 * One LRU shared by all endpoints (keys are endpoint-namespaced) with in-flight de-duplication. Stored values are private: every caller
 * receives a `structuredClone`, so mutating a returned result can never poison the cache.
 * Rejected computations are never stored and their in-flight entry is evicted.
 */
export class ResultCache {
  private readonly lru: LruCache<unknown>;
  private readonly inflight = new Map<string, Promise<unknown>>();
  private hits = 0;
  private misses = 0;

  constructor(
    readonly maxSize: number,
    readonly maxBytes: number = DEFAULT_QUERY_CACHE_MAX_BYTES,
  ) {
    this.lru = new LruCache<unknown>(maxSize, maxBytes);
  }

  get enabled(): boolean {
    return this.maxSize > 0;
  }

  stats(): QueryCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      size: this.lru.size,
      maxSize: this.maxSize,
      bytes: this.lru.bytes,
      maxBytes: this.maxBytes,
    };
  }

  clear(): void {
    this.lru.clear();
    this.inflight.clear();
    this.hits = 0;
    this.misses = 0;
  }

  async getOrCompute<T>(key: string, compute: () => Promise<T>): Promise<T> {
    if (!this.enabled) return compute();

    if (this.lru.has(key)) {
      this.hits += 1;
      return structuredClone(this.lru.get(key) as T);
    }

    const pending = this.inflight.get(key);
    if (pending) {
      this.hits += 1;
      return structuredClone((await pending) as T);
    }

    this.misses += 1;
    const promise = compute();
    this.inflight.set(key, promise);
    // Settle bookkeeping on a derived promise so a rejection never goes unhandled here;
    // the original `promise` still rejects to every awaiting caller below.
    promise.then(
      (value) => {
        if (this.inflight.get(key) === promise) {
          this.inflight.delete(key);
          this.lru.set(key, structuredClone(value), approxBytes(value));
        }
      },
      () => {
        if (this.inflight.get(key) === promise) this.inflight.delete(key);
      },
    );
    return structuredClone(await promise);
  }
}
