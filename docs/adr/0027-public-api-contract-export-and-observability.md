# ADR-0027: Public API Contract, Honest Exports and Observability

- **Status:** Accepted (amended by ADR-0019)
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering
- **Areas:** api-edge

> **Amendment (ADR-0019 B2):** `query` rows also carry `uncalibrated`. When it is true the delta, SE and interval stay, and `z`, `p` and `pAdj` are empty.

## Context

The API had no machine-readable contract, no way to take numbers out of the app other than the broadcast PNG/SVG, and no operational telemetry beyond `/api/health`. Each gap has a trap. A hand-written spec drifts from the Zod validation it describes. A naive CSV export drops the very things the UI works hard to show honestly (ADR-0019 intervals, "no data is not zero", metric scopes, warnings), so a number leaves the product stripped of its caveats. A metrics endpoint labelled by raw URL turns `//api/query`, `/%61pi/query` or a million junk paths into unbounded label cardinality, the same bypass class ADR-0018 closed for the rate limiter.

## Decision

**OpenAPI 3.1 at `GET /api/openapi.json`** (`packages/api/src/openapi.ts`). Request schemas (`QueryAST`, `NlRequest`, roster metadata) are generated from the Zod schemas the routes validate with via `zod-to-json-schema` (repo is on zod 3, which has no built-in `toJSONSchema`; one small dependency, no framework, no route restructuring). Result schemas are hand-maintained (the transforms return plain interfaces) and described with `required` core fields and open additional properties. The document is built once at boot, served with `ETag`/`If-None-Match` and `Cache-Control: public, max-age=300`, and is an ordinary rate-limited `/api/*` route. It declares the `400/413/429/500/503/504` error responses, the `x-request-id` header everywhere and `Retry-After` on `429`/`503`. `/metrics` is documented only when enabled. A route registry (`onRoute`) is exposed as `FulcrumServerContext.routes`.

**Export at `GET|POST /api/export?kind=query|chemistry|ribbons&format=csv|json|parquet`** (`export.ts`) takes the inputs of the underlying endpoint and reuses its cached, governed `execute*` call. It is an expensive route, so it has its own strict limiter bucket (`EXPORT_RATE_LIMIT_PER_MIN`, default a tenth of the global limit, `0` while the global limiter is on is a startup error, same as `NL_RATE_LIMIT_PER_MIN`) and a row cap (`EXPORT_MAX_ROWS`, default 10000, over-cap is `413`). Layout: one rectangular table per export.

- `query`: one row per delta metric (8). Columns `metric, scope, cohortA, cohortB, delta, se, ci95Low, ci95High, z, p, pAdj, distinguishable, noData, seMethod, df, cohortAPossessions, cohortBPossessions, reliability, warnings`.
- `chemistry`: one row per pair edge with `netRtgDelta, se, ci95Low, ci95High, p, distinguishable, noData, lowSample, exploratory, seMethod`, plus the team baseline. Node rows are not exported because the node "ripple" has no interval (AGENTS rule 15).
- `ribbons`: one row per stint segment of the selected game (no deltas); `defRtg`/`netRtg` are empty when the paired defense had no possessions.
- Rules 15/16: every delta row carries `se`, `ci95Low`, `ci95High`, `distinguishable`, `noData`. When `noData` is true the cohort values, delta, SE, interval, `z` and `p` are EMPTY (CSV empty cell, JSON/Parquet null), `distinguishable` is false, and a cohort metric without data is empty even when the other cohort has data. Chemistry intervals are `delta +/- 1.96 se` of the constant-sigma SE and stay flagged `exploratory`.
- Warnings: a `warnings` column on every row (joined with ` | `) so any row slice keeps its caveats; JSON also has a `warnings` array and the `extra.metricScopes`/`extra.inference` blocks. No multi-section CSV, so stock parsers work.
- CSV is RFC 4180 (CRLF, quoted cells), streamed from a generator; text cells starting with `= + - @` are prefixed with `'` (formula-injection guard). JSON is streamed row by row. `Content-Disposition` filenames are built from schema-validated parts plus a hash of the normalised AST.
- Parquet: rows are written to a temp NDJSON file and ONE governed `runQueryAll` call creates a typed in-memory table and `COPY`s it to Parquet on a private in-memory DuckDB instance, inside `runner.runGoverned` (slot, deadline, abort interruption). The temp directory is removed when the response stream closes.

**Metrics at `GET /metrics`** (`metrics.ts`), only when `METRICS_ENABLED=1`, with an optional `METRICS_TOKEN` bearer check (constant-time). A hand-rolled exposition writer (~100 lines: counters, gauges, one histogram) instead of `prom-client`: no dependency tree or default collectors, and every label value comes from one place. The `route` label is `req.routeOptions.url` intersected with the registered `/api/*` + `/metrics` route set; an unmatched request is `unmatched` and static assets / SPA fallback are `static`, so URL spellings can never mint a label (AGENTS rule 13). Method is allow-listed, status is a class. Families: `fulcrum_http_requests_total`, `fulcrum_http_request_duration_seconds` (histogram), `fulcrum_rate_limit_rejections_total{route}`, governor `in_flight/queued/max_*` gauges and `shed/timeouts/aborted` counters, cache `hits/misses` counters and `entries/bytes/max_*` gauges, `fulcrum_dataset_info{source,generator_version,schema_version}`, `process_resident_memory_bytes`, `fulcrum_uptime_seconds`. `fulcrum_cache_evictions_total` is emitted only when the engine's `QueryCacheStats` exposes `evictions` (it does not yet; requested engine change). Without a token `/metrics` is open: bind it to an internal network or set the token.

## Consequences

### Positive
- Request-schema drift is impossible by construction; result-schema drift fails a test and the eval gate.
- Exports cannot silently launder "no data" into zeros or strip intervals: the same flags the UI mutes on are in the file.
- Metrics cardinality is bounded by the route table, not by client behaviour.

### Trade-offs
- Hand-maintained result schemas must be edited when a result type changes (the contract test names the failing field).
- `zod-to-json-schema` and `ajv` (validation in tests/eval) are new dependencies in `@fulcrum/api`.
- Chemistry node data and ribbon season games are not in the tabular export; the JSON endpoints remain the source for those.
- The Parquet path writes a temp file and uses a second in-memory DuckDB instance (256 MB, 1 thread).
- Cache evictions are not observable until the engine exposes a counter.

## Measurables & Verification

- `packages/api/src/__tests__/contract.test.ts`: every registered `/api/*` route (and `/metrics`) is in the spec and vice versa; real `200` bodies of query (GET/POST/empty cohort), chemistry, ribbons, meta, health (minimal/detail) and nl-to-ast (LLM unconfigured, clear and `needs_input`) validate; a negative control proves the validator rejects drift; CSV round-trips the JSON result numerically; Parquet is read back through DuckDB; no-data rows are empty cells; `413`/`400`/`429`/bucket checks; exposition output parses; `//api/query`, `/%61pi/query`, absolute-form and junk paths add no label values.
- `pnpm eval` gate "API Contract Audit": OpenAPI coverage and shapes, export round trip and no-data honesty, metrics cardinality and bearer check (`9/9`).
- `apps/web`: `ExportMenu.test.tsx` (roles, names, disabled-when-stale, no opacity/hex) and `client-export.test.ts` (typed `ApiError`, `AbortError` untouched).

## Amendment (2026-12-21): dataset provenance in the contract

`MetaResponse.dataSource` is required; the `HealthResponse` source enum gains the missing `ingested`; both come from one `DATA_SOURCES` constant in `@fulcrum/core`. Every export table ends with a `dataSource` text column (after `warnings`), and `ExportJson` has a top-level `dataSource`. The additions are append-only: existing columns keep their positions. The contract is validated against real responses of synthetic, ingested and external datasets (`packages/eval/src/data-source.test.ts`).
