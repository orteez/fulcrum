# ADR-0018: Resource Governance & Query Limits

- **Status:** Accepted (amended by ADR-0015)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** query-contract, api-edge, resource-governance

> **Amendment (ADR-0015, 2026-12-21):** `TRUST_PROXY=true` is refused at startup unless explicitly acknowledged, limiter keys group IPv6 by `/64`, and a full limiter map evicts the least recently seen client that is not being limited, so a flood cannot reset a limited one.

## Context

Expert review showed that any client could exhaust the service with one request, and several guards were bypassable:

- `QueryAST` had no size limits and `z.lazy` recursion ran before any check, so a deeply nested JSON body could overflow the stack, and an 11.5KB nested invalid body produced a ~15MB `400` (Zod nests `unionErrors` per level). The AST was parsed three times per request (API, `execute*`, `compute*`).
- DuckDB statements had no deadline, no concurrency cap, and no explicit `memory_limit`/`threads`/`temp_directory`.
- The cache keyed ribbons on the raw requested `gameId` (300 junk ids = 300 entries), kept order-sensitive id lists, and bounded only by entry count.
- The rate limiter exempted and matched on the raw request URL, so `/%61pi/query` (decoded by the router to `/api/query`) was never limited (reproduced: 8/8 requests returned 200 against a limit of 3); 429 responses lacked CORS headers; the key map was unbounded; `PORT=""` became `0`; CORS entries with a trailing slash never matched; `LLM_BASE_URL` could be plain http; and the paid `/api/nl-to-ast` shared the global limit.
- An empty `OR` group compiled to `TRUE` (and the oracle mirrored it), but the identity of `OR` is `FALSE`.

## Decision

1. **AST limits enforced inside the schema** (`packages/core/src/ast/query-ast.ts`): filter depth <= 8, <= 100 filter nodes, <= 30 ids per lineup/wowy list (and <= 6 custom metrics). `FilterNodeSchema` is `z.unknown().superRefine(limit).pipe(structural)`: the limit walk is ITERATIVE (explicit stack, bails at the first violation, O(limit) regardless of input size) and a failed refinement stops the pipe, so Zod's recursion never sees an over-limit tree. The structural schema is a `discriminatedUnion` (no `unionErrors`). The API additionally rejects raw bodies nested deeper than 32 levels before `safeParse` (`exceedsJsonDepth`, iterative).
2. **Parse once, validate semantics at the edge.** The API parses (`safeParse`) once; the engine's `execute*`/`compute*` no longer parse and receive a validated AST (`normalizeQueryAst` is a pure, non-throwing normalization). The API rejects with `400`: unknown player ids anywhere (subject, wowy lists, lineup filters), `wowy.withIds` overlapping `withoutIds`, and the subject listed in `withoutIds`. The subject inside `withIds` is redundant, not contradictory, and is normalized away (the SQL compiler already ignored it).
3. **Bounded error bodies.** Zod failures are reported as at most 10 `{path, message}` pairs (`summarizeZodIssues`) in API responses and in the LLM-fallback warning; the LLM adapter also sends `max_tokens` and caps the response body at 256 KiB.
4. **Query governor** (`packages/engine/src/governor.ts`). One logical request (`execute*` after a cache miss) takes a slot from a semaphore (`MAX_CONCURRENT_QUERIES`, default 8) with a bounded wait queue (`MAX_QUEUED_QUERIES`, default 64; overflow -> `QueryOverloadedError` -> `503` + `Retry-After`). The request has a wall-clock deadline (`QUERY_TIMEOUT_MS`, default 10000) that calls `conn.interrupt()` on every live connection of that request (tracked via `AsyncLocalStorage`) and rejects with `QueryTimeoutError` -> `504`. Per-statement connection isolation (ADR-0007) is unchanged: every statement still opens and closes its own connection. DuckDB parser/expression-depth errors are classified once (`QueryRejectedError` -> `400`); other failures stay `500`. Cache hits and joined in-flight requests consume no slot. The DuckDB instance is created with explicit `memory_limit` (`DUCKDB_MEMORY_LIMIT`, default 1GB), `threads` (`DUCKDB_THREADS`, default min(4, cores)) and an absolute writable `temp_directory` (`DUCKDB_TEMP_DIR`, else `os.tmpdir()`, else `<dataDir>/.duckdb-tmp`).
5. **Cache canonicalization and bounds.** The ribbons key uses the RESOLVED game id: a per-team set of selectable game ids (its latest 24) is computed at boot; any other requested id resolves to `null` (the default selection) and shares one entry. Wowy and lineup id lists are sets (`list_has_all/any` ignore order and duplicates), so `normalizeQueryAst` sorts and de-duplicates them before keying; consequently labels and footnotes list ids in sorted order while `QueryResult.ast` still echoes the caller's own AST. The cache is additionally bounded by approximate bytes (`QUERY_CACHE_MAX_BYTES`, default 64 MiB; oversized entries are not stored). `sqlPreview` is a debug aid and is stripped from API responses unless `EXPOSE_SQL_PREVIEW=1` (the web app does not read it; the field is now optional in `QueryResult`).
6. **Rate limiter keyed on the matched route** (`packages/api/src/app.ts`). The `onRequest` hook uses `req.routeOptions.url` (set by the router after URL normalization), exempts only the exact `/api/health` route, limits every `/api/*` route and every unmatched request, and is registered after `@fastify/cors` so 429s carry CORS headers. `/api/nl-to-ast` additionally has its own per-IP bucket (`NL_RATE_LIMIT_PER_MIN`, default a tenth of the global limit) and an in-process LRU of normalized NL queries (not cached when an LLM fallback occurred). The limiter map is capped (10k keys; eviction order in ADR-0015). `TRUST_PROXY` (hop count or CIDR list; a bare `true` is refused, ADR-0015; blank = never trust `X-Forwarded-For`) feeds Fastify `trustProxy`. `PORT` is validated (blank -> 3001, never 0), CORS origins drop trailing slashes, and `LLM_BASE_URL` must be https (http only for localhost). docker-compose defaults `RATE_LIMIT_PER_MIN=600`; the code default stays `0` (disabled).
7. **Empty-group identity.** `compileFilterNodeToSql` and the reference oracle return `FALSE` for an empty `OR` group and `TRUE` for an empty `AND` group.

## Consequences

### Positive
- Request cost is bounded in nesting, node count, response size, concurrency, queue length, wall-clock time and cache bytes; hostile payloads yield small `4xx/5xx` bodies.
- The limiter cannot be dodged by URL spelling; bypass attempts are counted instead of silently served.
- Cache entries are no longer a client-controlled dimension.

### Trade-offs
- Unmatched requests (404 probes) also consume rate-limit budget, and static assets are not limited.
- Labels/footnotes show sorted ids; a client that sends `withIds: [b, a]` sees `a & b`.
- A timed-out request's already-running JS continues only until its next statement (every later statement is blocked), and `interrupt()` is best-effort for non-interruptible native phases.
- Defaults (`8` concurrent, `10s`, `1GB`) are tuned for the synthetic dataset; real datasets need the env knobs.
- The AST limits changed the schema contract: previously valid but absurd ASTs are now `400`.

## Measurables & Verification

- `packages/core/src/__tests__/ast-limits.test.ts`: depth 8 ok / 9 rejected, 200k-deep filter rejected in < 2s without overflow, 100-node and 31-id caps, <= 10 flat issues, normalization, and the `>=`/`>= 200 poss`/`>=200` NL cases (AGENTS rule 8).
- `packages/engine/src/__tests__/governance.test.ts`: semaphore peak concurrency, queue overflow -> `QueryOverloadedError`, a runaway DuckDB cross join interrupted at the deadline (instance stays usable), parser/depth errors -> `QueryRejectedError`, explicit DuckDB settings, byte-bounded cache, 300 junk `gameId`s -> exactly 1 cache entry, id-order canonicalization, and empty `OR` matching zero possessions through SQL, compiler and oracle.
- `packages/api/src/__tests__/governance.test.ts`: 11.5KB-style nested body -> small `400` with <= 10 issues; 100k-deep body -> `400`; roster/overlap `400`s; `//api/x`, `/%61pi/x`, `/api//x`, absolute-form and query-string variants all rate limited; shared bucket across spellings; exact-only health exemption; CORS on 429; per-route NL limit; `TRUST_PROXY` on/off; `504`/`503`+`Retry-After`/`400` mapping; config normalization.
- `pnpm eval` gate "Integrity & Governance Audit" re-asserts these invariants (limits, bounded errors, cache cardinality, limiter bypass) on every `pnpm check`.

## Amendment (2026-12-21): no orphan statements, bounded queue wait, client aborts, strict config

- **Orphan statements.** `QueryGovernor.run` interrupted live connections only on the deadline, so when one of several `Promise.all` siblings (`computeQuery` runs six statements, `computeChemistry` three) failed for any other reason, the others kept running to completion after the request was gone. `run` now interrupts every connection still in the request scope in its `finally` (any outcome), and `runQueryAll` refuses to start a statement once the scope has ended, throwing the recorded reason (`QueryTimeoutError`, `QueryAbortedError`) instead of DuckDB's raw interrupt error.
- **Queue deadline and disconnects.** A waiter now has `MAX_QUEUE_WAIT_MS` (default 5000): past it the request is shed with `QueryOverloadedError` (`503` + `Retry-After`) instead of waiting forever. `run(fn, {signal})` and `executeQuery/executeChemistryQuery/executeRibbonQuery(ast, ..., {signal})` take an `AbortSignal`; the API aborts it when the response closes unfinished (`reply.raw` `close` with `writableFinished` false). A queued request leaves the queue (freeing its place), a running one has its statements interrupted, and the error is `QueryAbortedError` (`499`, not a server fault). `ResultCache` reference-counts the callers of one in-flight computation: a disconnecting caller stops waiting at once, but the shared work is aborted only when every interested caller is gone and is then no longer joinable.
- **One config policy.** `resolvePositiveInt(name, option, env, fallback)` (governor limits, `DUCKDB_THREADS`, `QUERY_CACHE_MAX_BYTES`) and `resolveQueryCacheSize` throw a clear startup error for explicit invalid or non-positive values (`QUERY_CACHE_SIZE=0` still disables the cache); unset/blank still means the default. Previously the engine silently fell back to the default while the API failed fast, so `QUERY_TIMEOUT_MS=0` or `MAX_CONCURRENT_QUERIES=abc` ran with defaults.
- `GovernorStats` gains `maxQueueWaitMs` and `aborted`; `runner.runGoverned(fn, {signal})` runs custom work under the same governance (used by tests to hold a slot).

Trade-off: the slot is still released as soon as the request ends, so a statement that is slow to honour `interrupt()` can overlap the next request for a moment; `interrupt()` stays best-effort.

Verification: `packages/engine/src/__tests__/governance.test.ts` (a failing sibling interrupts a heavy cross join within seconds on the bare governor and on real chemistry/query fan-outs; queue wait shedding; abort while queued frees the slot; abort while running interrupts; cache joiner semantics; config matrix), `packages/api/src/__tests__/robustness.test.ts` (HTTP `504` for chemistry, ribbons and query with a 1ms deadline; HTTP `503` + `Retry-After` for queue wait; a real-socket disconnect frees the queue slot), and the `Integrity & Governance Audit` eval gate.
