# ADR-0016: Bounded In-Memory Query Result Cache

- **Status:** Accepted (amended by ADR-0018)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** resource-governance

> **Amended by ADR-0018:** keys are built from the normalized AST (id sets sorted + de-duplicated) and ribbons use the RESOLVED game id; the cache is also bounded by approximate bytes (`QUERY_CACHE_MAX_BYTES`); `execute*` no longer re-parse the AST.

## Context

Analysts and the UI repeatedly issue identical queries: tab switches, share-link reloads, preset clicks, and the three endpoints (`/api/query`, `/api/chemistry`, `/api/ribbons`) fired together for one `QueryAST`. Each call re-runs several isolated DuckDB statements even though the dataset is immutable for the lifetime of a runner. ADR-0007 requires a fresh DuckDB connection per statement, so any caching must sit above `runQueryAll` and must not weaken connection isolation, oracle parity, or the API error contract (ADR-0012, ADR-0015). The cache must also never let a caller mutate shared state, because results are plain objects handed to Fastify and the UI.

## Decision

Add a dependency-free, bounded LRU result cache to `FulcrumQueryRunner` (`packages/engine/src/result-cache.ts`):

- **Key:** `sha256(canonicalJson({ endpoint, ast, extra }))` of the Zod-validated `QueryAST` (sorted object keys, `meta` excluded because it is display-only) namespaced by endpoint; ribbons add the requested `gameId`. Validation happens before keying, so invalid ASTs still reject exactly as before and never reach the cache.
- **Capacity:** one LRU (a `Map` using insertion order) shared by `query`, `chemistry` and `ribbons`. Size comes from `FulcrumQueryRunner.create(dir, { cacheSize })`, else env `QUERY_CACHE_SIZE` (normalized with `.trim() || undefined`; an invalid or negative value stops startup, ADR-0018), else `256`. `0` disables the cache and in-flight de-duplication entirely.
- **In-flight de-duplication:** identical concurrent requests share one computation (one set of DuckDB connections). A rejected computation is removed from the in-flight map and never stored, so failures are not cached. `clearCache()` also detaches in-flight entries so stale results are not stored afterwards.
- **Immutability:** the cache keeps a private `structuredClone`; every caller (miss, hit, or in-flight sharer) receives its own clone, so mutating a result cannot poison later hits. On `/api/query` hits the caller's own parsed `ast` (including `meta`) is echoed back.
- **Observability:** `runner.cacheStats()` returns `{ hits, misses, size, maxSize }` (a joined in-flight request counts as a hit) and is surfaced as `cache` in `/api/health?detail=1` when `HEALTH_DETAIL=1` (ADR-0015).
- **Result semantics:** a hit returns the cold computation unchanged, including its recorded `queryTimeMs` (the cost of computing that result); wall-clock hit latency is measured by callers.

The runner used by oracle-parity and concurrency tests is created with `cacheSize: 0` so those tests continue to exercise real SQL and connection isolation; the cache has dedicated tests and its own eval gate.

## Consequences

### Positive
- Repeated identical queries skip DuckDB entirely; warm requests cost one Zod parse, one SHA-256 and one structured clone.
- Stampedes of identical requests open one set of connections instead of N.
- Repeat requests become bit-stable: independent DuckDB executions differ in the last ULPs of parallel float sums (e.g. shot centroids), while hits return the exact cold value.

### Trade-offs
- Memory: up to `QUERY_CACHE_SIZE` results per process (a `QueryResult` is tens of KB, dominated by 520 shot dots); bounded by LRU and tunable, or disabled with `0`.
- Cloning cost on every return; negligible versus a DuckDB round trip but non-zero.
- Staleness: valid only because Parquet is loaded once at startup and never mutated; any future live-ingest path must call `clearCache()`.
- Id lists are sorted before keying (ADR-0018), so labels list players in sorted order rather than the order asked for.
- Per-process cache; horizontally scaled replicas do not share entries (the API is stateless per ADR-0012).

## Measurables & Verification

- `packages/engine/src/__tests__/engine.test.ts`: identical AST hits and equals uncached output on all endpoints, `meta`-only changes hit, different filters / `minPossessions` / WOWY / ribbon `gameId` miss, exact LRU eviction order, 12 concurrent identical requests execute DuckDB once (spy on `queryAll`), rejected computations are evicted, `cacheSize: 0` stays correct, result mutation cannot poison the cache, 12 mixed concurrent cached requests match uncached results, and `QUERY_CACHE_SIZE` normalization (`""`, `"   "`, `"0"`, invalid).
- `pnpm eval` gate "Query Result Cache (warm vs cold)": over the 50 benchmark WOWY queries, warm p95 `< 10ms` and `< cold p50 / 5`, 100% hits on the warm pass, and byte-identical results versus the cold pass.
- `GET /api/health?detail=1` (with `HEALTH_DETAIL=1`) exposes `cache.{hits,misses,size,maxSize}` for operations dashboards.
