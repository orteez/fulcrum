# Operating Fulcrum

How to run, configure and secure a Fulcrum server. Reporting a vulnerability: [SECURITY.md](../SECURITY.md). Endpoints: [API.md](API.md).

## Run with Docker

```bash
docker compose up --build
```

Open `http://localhost:3001`. On first boot with an empty `./data` volume, Fulcrum automatically generates compressed ZSTD Parquet files (`teams.parquet`, `players.parquet`, `stints.parquet`, `events.parquet`).

## Before you expose it

Fulcrum has **no authentication**. Everyone who can reach the port can read the whole loaded dataset. The code defaults suit a local machine; for anything wider:

1. Keep the default loopback binding and put a TLS-terminating reverse proxy in front. Do authentication there.
2. Set `TRUST_PROXY` to your proxy's hop count or CIDR, or all users share one rate-limit bucket.
3. Set `CORS_ORIGINS`. Unset means any origin is reflected.
4. Keep `RATE_LIMIT_PER_MIN` above `0`. Compose sets `600`; outside compose the limiter is off.
5. If you enable `/metrics`, set `METRICS_TOKEN` or keep the route on an internal network.
6. Leave `EXPOSE_SQL_PREVIEW` and `HEALTH_DETAIL` unset.

The web page loads its fonts from Google Fonts, so browsers contact `fonts.googleapis.com` and `fonts.gstatic.com`. Remove the links in `apps/web/index.html` to avoid that; system fonts are the fallback.

## Optional LLM compiler

By default, Fulcrum runs its fast deterministic NL → AST compiler with zero external dependencies. To enable an OpenAI-compatible LLM adapter (which strictly compiles NL into Zod-validated `QueryAST` JSON and never computes stats), pass:

```bash
LLM_API_KEY=... LLM_BASE_URL=https://api.openai.com/v1 LLM_MODEL=gpt-4o-mini docker compose up --build
```

With a key set, each question that is compiled sends the question text, the full player roster of the loaded dataset (ids, names, teams) and the context-flag descriptions to `LLM_BASE_URL`. No stints, events or results are sent. Without a key, the server makes no outbound requests.

## Edge configuration

See [ADR-0015](adr/0015-api-error-semantics-and-edge-hardening.md). All are optional; blank values are treated as unset.

| Variable | Default | Effect |
| --- | --- | --- |
| `LOG_LEVEL` | `info` (`silent` under test) | Fastify/pino log level; unexpected `500`s are always logged with full detail |
| `CORS_ORIGINS` | unset (permissive, reflects any origin) | Comma-separated exact-origin allowlist |
| `RATE_LIMIT_PER_MIN` | `0` in code (disabled, the only value that disables it); `600` in `docker-compose.yml` | Fixed-window limit per **client bucket** (IPv4 address, or IPv6 `/64`) on every `/api/*` route except the exact `/api/health` route, keyed on the matched route so URL spellings cannot dodge it; `429` + `Retry-After` + CORS headers. **While `TRUST_PROXY` is unset, every client behind a reverse proxy arrives from the proxy's address and all users share ONE bucket** (600/min in compose): set `TRUST_PROXY` to get per-client buckets |
| `NL_RATE_LIMIT_PER_MIN` | a tenth of `RATE_LIMIT_PER_MIN` | Stricter per-client limit on `/api/nl-to-ast`. Must be a positive integer: `0` is a startup error (it would silently un-limit the paid LLM endpoint) |
| `TRUST_PROXY` | unset (never trust `X-Forwarded-For`) | A hop count (`1` = one proxy in front) or a CIDR list (`10.0.0.0/8`) for Fastify `trustProxy`. A bare `true` trusts every hop (any client can pick its own IP and dodge the limiter) and is **refused at startup** unless `TRUST_PROXY_UNSAFE_ALLOW_ALL=1` |
| `TRUST_PROXY_UNSAFE_ALLOW_ALL` | unset | `1` acknowledges the risk of `TRUST_PROXY=true` |
| `HEALTH_DETAIL` | unset | `1` serves cache/governor/manifest/warnings at `/api/health?detail=1`; the default `/api/health` body is only `{status, dataset: {source}}` and reuses one `SELECT 1` for ~2s |
| `BODY_LIMIT_BYTES` | `262144` | Max POST body; larger returns `413`. Positive integer, at most `8388608` (8 MiB); `0`/garbage is a startup error |
| `PORT` | `3001` | Blank is treated as unset; must be 1-65535 |
| `HOST` | `0.0.0.0` | Interface the API binds to inside its process/container (blank = default). Compose publishes it on `BIND_ADDR` (loopback by default) |
| `DATA_DIR` | `./data` (`/app/data` in the image) | Directory holding `teams/players/stints/events.parquet` and `MANIFEST.json`; also honoured by `pnpm seed` and, if set, audited by `pnpm eval` (which otherwise seeds its own temp dir) |
| `STATIC_DIR` | unset (API only) | Directory of the built SPA to serve from `/` (`/app/apps/web/dist` in the image); unset serves the API only |
| `LLM_BASE_URL` | OpenAI | Must be `https://` (`http://` only for localhost) |
| `EXPOSE_SQL_PREVIEW` | unset | `1` includes `sqlPreview` in `/api/query` responses (debug) |

### Export and metrics

| Variable | Default | Effect |
| --- | --- | --- |
| `EXPORT_MAX_ROWS` | `10000` | Max rows in one export; larger answers `413`. Positive integer |
| `EXPORT_RATE_LIMIT_PER_MIN` | a tenth of `RATE_LIMIT_PER_MIN` | Strict per-client limit on `/api/export`; `0` while the global limiter is on is a startup error |
| `METRICS_ENABLED` | unset | `1` serves Prometheus metrics at `/metrics` (route labels are matched routes only: bounded cardinality) |
| `METRICS_TOKEN` | unset | When set, `/metrics` requires `Authorization: Bearer <token>`; without it keep `/metrics` on an internal network |

## Resource governance and dataset lifecycle

See [ADR-0017](adr/0017-dataset-integrity-and-atomic-seeding.md) and [ADR-0018](adr/0018-resource-governance-and-query-limits.md).

| Variable | Default | Effect |
| --- | --- | --- |
| `QUERY_TIMEOUT_MS` | `10000` | Per-request wall-clock deadline; DuckDB is interrupted and the API answers `504` |
| `MAX_CONCURRENT_QUERIES` / `MAX_QUEUED_QUERIES` | `8` / `64` | Concurrency slots and bounded wait queue; overflow answers `503` + `Retry-After` |
| `MAX_QUEUE_WAIT_MS` | `5000` | A queued request that gets no slot in this time answers `503` + `Retry-After`; a client that disconnects while queued or running frees its slot / has its statements interrupted |
| `DUCKDB_MEMORY_LIMIT` / `DUCKDB_THREADS` / `DUCKDB_TEMP_DIR` | `1GB` / `min(4, cores)` / `os.tmpdir()` | Explicit DuckDB instance limits (spill dir must be writable; mount a tmpfs at `/tmp` when the root fs is read-only) |
| `QUERY_CACHE_SIZE` / `QUERY_CACHE_MAX_BYTES` | `256` / `67108864` | Result-cache entry and approximate byte bounds |
| `AUTO_SEED` | seed only an empty data dir | `0` never seeds; a non-empty dir without a valid `MANIFEST.json` is never overwritten |
| `FORCE_RESEED` | unset | `1` wipes dataset files and regenerates synthetic data (one boot) |
| `EXTERNAL_DATASET_UNSAFE_SKIP_VALIDATION` | unset | `1` serves an external dataset without validating it; results may be wrong ([DATA.md](DATA.md#bringing-your-own-parquet)) |

**Config parsing is fail-fast and consistent.** For every numeric variable above (engine and API alike), unset or blank means "use the default"; any other value that is not a valid positive integer (or `0` where `0` is documented, i.e. `RATE_LIMIT_PER_MIN` and `QUERY_CACHE_SIZE`) stops startup with an error naming the variable. A typo never silently becomes the default.

`/api/meta` returns the same value as `dataSource`; the UI header, the SVG/PNG card and every data export label it, so synthetic numbers next to real names are never unmarked (ADR-0010).

AST limits: filter depth <= 8, <= 100 nodes, <= 30 ids per lineup/wowy list; `sport` is at most 32 characters and is never echoed in errors or logs. `/api/health` returns `{status, dataset: {source}}` (`synthetic`, `external` or `ingested`) and `503 {status: "degraded"}` when DuckDB is unreachable; the manifest version, cache/governor stats and `dataset.warnings` (e.g. an external dataset without a `MANIFEST.json`, whose contents are validated at boot but which has no recorded sizes or checksums to check against) need `HEALTH_DETAIL=1` and `?detail=1`.

## Production data path

Seeding inside server boot takes roughly 10-25 s at the default scale (measured 9-27 s on a 12-core machine under load; ~8 s idle) before the port opens, and about 10x that at 9x scale (~100 s measured once). There is no environment or CLI scale knob: scale is the `games` option of the generator (default `168` games, seed `20260421`), reachable only programmatically (`ensureDataset(dir, { generate: { games, seed } })` / `writeDatasetToParquet(dir, { games, seed })`); the default is the dataset pinned by the content golden (ADR-0010). In production run the init step once instead (idempotent, lock-protected, atomic): `docker run --rm -v fulcrum-data:/app/data fulcrum:local node packages/engine/dist/seed.js` (`--force` to regenerate). `docker-compose.yml` uses a named volume, `init: true` and `stop_grace_period: 60s` (a SIGTERM mid-seed needs time to abort and clean up), a read-only root filesystem, dropped capabilities, resource limits (`mem_limit: 3g`: DuckDB 1 GiB + the 512 MiB `/tmp` tmpfs that the cgroup also charges + Node + headroom) and a loopback-only port binding by default (`BIND_ADDR=0.0.0.0` to expose; if you bind-mount a host directory instead of the volume, `chown -R 1000:1000` it first).
