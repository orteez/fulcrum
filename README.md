# Fulcrum

Cloud-agnostic, self-hostable advanced sports analytics platform (**NBA first**) built on a sport-neutral stint/event data model (some basketball vocabulary still lives in the metric and zone layers; see ADR-0001).

## Architecture

Monorepo built with **pnpm**, strict **TypeScript**, **DuckDB + Parquet**, **Fastify**, **React 19 + Vite + D3**, and **Vanilla CSS**.

| Package / App | Responsibility |
| --- | --- |
| `@fulcrum/core` | Universal sport-agnostic `Stint` / `SportEvent` Zod schemas, `SportPlugin` interface + `NBAPlugin`, URL-serializable `QueryAST` (v1), safe custom metric expression parser (no `eval()`), chart data transforms, and dual NL → AST semantic compiler. |
| `@fulcrum/engine` | DuckDB + Parquet OLAP engine (`@duckdb/node-api`), deterministic synthetic NBA dataset generator (with causal teammate chemistry effects), safe AST → SQL compiler (`list_has_all`, `list_has_any`), and independent brute-force TypeScript reference oracle. |
| `@fulcrum/ingest` | Real-data ingestion: `DatasetAdapter` interface, lineup/stint builder, reference NBA play-by-play CSV adapter, shot-quality prior and the `pnpm ingest` CLI (ADR-0024). |
| `@fulcrum/api` | Stateless Fastify API serving `/api/health`, `/api/meta`, `/api/nl-to-ast`, `/api/query`, `/api/chemistry`, and `/api/ribbons` (`GET` & `POST`), plus optional static SPA hosting for single-container self-hosting. |
| `@fulcrum/web` | Responsive Desktop **Workbench Mode** & Mobile **Card Mode** UI featuring the NL → Filter Chip bar, expandable Power-User AST Workbench, **WOWY Delta Court**, **Luck-Adjusted Split Card**, **Outlier Fingerprint Strip** (16-metric percentile strip), **Interactive Chemistry Graph** (force-directed click-to-toggle network), **Stint Ribbons** (game/season timeline + lineup continuity bands), and 1-click SVG / 2× PNG Broadcast Card export. |
| `@fulcrum/eval` | Automated self-evaluation suite producing quantitative measurables (`eval-report.json`) for OLAP latency, oracle accuracy, NL compiler accuracy, API health, Chemistry/Ribbons parity, and **ADR governance**. |

## Architecture Decision Records (ADRs)

All key architectural decisions are tracked in [`docs/adr/INDEX.md`](./docs/adr/INDEX.md) and machine-verified for sequential IDs, required sections, and index parity (with repository building patterns and testing invariants documented in [`AGENTS.md`](./AGENTS.md)):

```bash
pnpm adr:check
```

## Self-Hosting with Docker (Cloud-Agnostic)

```bash
docker compose up --build
```

Open `http://localhost:3001`. On first boot with an empty `./data` volume, Fulcrum automatically generates compressed ZSTD Parquet files (`teams.parquet`, `players.parquet`, `stints.parquet`, `events.parquet`).

### Optional LLM Semantic Compiler

By default, Fulcrum runs its fast deterministic NL → AST compiler with zero external dependencies. To enable an OpenAI-compatible LLM adapter (which strictly compiles NL into Zod-validated `QueryAST` JSON and never computes stats), pass:

```bash
LLM_API_KEY=... LLM_BASE_URL=https://api.openai.com/v1 LLM_MODEL=gpt-4o-mini docker compose up --build
```

### API Hardening (optional environment variables)

See [ADR-0015](docs/adr/0015-api-error-semantics-and-edge-hardening.md). All are optional; blank values are treated as unset.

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
| `LLM_BASE_URL` | OpenAI | Must be `https://` (`http://` only for localhost) |
| `EXPOSE_SQL_PREVIEW` | unset | `1` includes `sqlPreview` in `/api/query` responses (debug) |

### Resource governance & dataset lifecycle (ADR-0017, ADR-0018)

| Variable | Default | Effect |
| --- | --- | --- |
| `QUERY_TIMEOUT_MS` | `10000` | Per-request wall-clock deadline; DuckDB is interrupted and the API answers `504` |
| `MAX_CONCURRENT_QUERIES` / `MAX_QUEUED_QUERIES` | `8` / `64` | Concurrency slots and bounded wait queue; overflow answers `503` + `Retry-After` |
| `MAX_QUEUE_WAIT_MS` | `5000` | A queued request that gets no slot in this time answers `503` + `Retry-After`; a client that disconnects while queued or running frees its slot / has its statements interrupted |
| `DUCKDB_MEMORY_LIMIT` / `DUCKDB_THREADS` / `DUCKDB_TEMP_DIR` | `1GB` / `min(4, cores)` / `os.tmpdir()` | Explicit DuckDB instance limits (spill dir must be writable; mount a tmpfs at `/tmp` when the root fs is read-only) |
| `QUERY_CACHE_SIZE` / `QUERY_CACHE_MAX_BYTES` | `256` / `67108864` | Result-cache entry and approximate byte bounds |
| `AUTO_SEED` | seed only an empty data dir | `0` never seeds; a non-empty dir without a valid `MANIFEST.json` is never overwritten |
| `FORCE_RESEED` | unset | `1` wipes dataset files and regenerates synthetic data (one boot) |

**Config parsing is fail-fast and consistent.** For every numeric variable above (engine and API alike), unset or blank means "use the default"; any other value that is not a valid positive integer (or `0` where `0` is documented, i.e. `RATE_LIMIT_PER_MIN` and `QUERY_CACHE_SIZE`) stops startup with an error naming the variable. A typo never silently becomes the default.

AST limits: filter depth <= 8, <= 100 nodes, <= 30 ids per lineup/wowy list; `sport` is at most 32 characters and is never echoed in errors or logs. `/api/health` returns `{status, dataset: {source}}` (`synthetic`, `external` or `ingested`) and `503 {status: "degraded"}` when DuckDB is unreachable; the manifest version, cache/governor stats and `dataset.warnings` (e.g. an external dataset without a `MANIFEST.json`, which is trusted by file magic only and never auto-migrated) need `HEALTH_DETAIL=1` and `?detail=1`.

**Production data path.** Seeding inside server boot takes ~8s (default scale) to ~100s (9x) before the port opens. In production run the init step once instead (idempotent, lock-protected, atomic): `docker run --rm -v fulcrum-data:/app/data fulcrum:local node packages/engine/dist/seed.js` (`--force` to regenerate). `docker-compose.yml` uses a named volume, `init: true` and `stop_grace_period: 60s` (a SIGTERM mid-seed needs time to abort and clean up), a read-only root filesystem, dropped capabilities, resource limits (`mem_limit: 3g`: DuckDB 1 GiB + the 512 MiB `/tmp` tmpfs that the cgroup also charges + Node + headroom) and a loopback-only port binding by default (`BIND_ADDR=0.0.0.0` to expose; if you bind-mount a host directory instead of the volume, `chown -R 1000:1000` it first).

## Using real data

No real data ships with Fulcrum and nothing is downloaded or scraped. You supply files you are entitled to use (see [ADR-0024](docs/adr/0024-real-data-ingestion-and-external-dataset-validation.md), which also lists the limits).

```bash
pnpm ingest nba-csv path/to/source-dir --out ./data --force
# then restart the server: a running one keeps the old data in memory
```

`--out` defaults to `DATA_DIR`, then `./data`. Without `--force` a non-empty directory is left alone. The write is atomic with a `MANIFEST.json` (`source: "ingested"`); if it is interrupted mid-commit the server refuses to boot until you re-run it.

### The `nba-csv` layout

A directory of five CSV files with header rows (a complete fabricated example is in `packages/ingest/fixtures/mini-league`). Ids use `A-Z a-z 0-9 _ -`.

| File | Columns |
| --- | --- |
| `teams.csv` | `id,abbr,name,city,primary_color,secondary_color` (colors `#rrggbb`) |
| `players.csv` | `id,name,short_name,team_id,position,jersey,aliases,archetype` (`aliases` are `;`-separated) |
| `games.csv` | `game_id,date,season,game_type,home_team_id,away_team_id` (`date` `YYYY-MM-DD`, `game_type` `regular` or `playoffs`) |
| `starters.csv` | `game_id,period,team_id,player_ids` (five `;`-separated ids; period 1 required, later periods carry over if omitted) |
| `pbp.csv` | `game_id,seq,period,clock,event_type,team_id,player_id,player_in_id,made,points,x,y` |

`seq` orders rows within a game. `clock` is time remaining (`M:SS` or `M:SS.f`; periods past 4 are 5-minute overtimes). `event_type` is `shot` (`made` 0/1, `points` 2/3, `x` -25..25 and `y` 0..47 in half-court feet with the hoop at `0,4.75`), `free_throw` (`made`), `turnover`, `rebound` (`player_id` may be empty), or `substitution` (`player_id` leaves, `player_in_id` enters).

Other layouts need their own `DatasetAdapter` (`packages/ingest/src/types.ts`).

### Bringing your own Parquet

A directory with the four Parquet files and no manifest (or a manifest with `source: "external"`) is validated at boot (columns, ids, lineup sizes, overlaps, dates, flags). Errors stop the boot; warnings appear in `/api/health?detail=1`. `EXTERNAL_DATASET_UNSAFE_SKIP_VALIDATION=1` serves it anyway.

## Local Development & Verification

```bash
pnpm install
pnpm seed        # Idempotent atomic seed of ./data (--force to regenerate)
pnpm adr:check   # Validate docs/adr/ records and INDEX.md parity
pnpm check       # Run build, typecheck, lint, test, and all eval gates
pnpm dev         # Run API (:3001) + Vite dev server (:5173)
```

### Evaluation Gates (`pnpm eval`)

- **OLAP Latency**: 50 diverse WOWY + context queries — gate: `p95 < 100ms`
- **Oracle Accuracy Audit**: 14 complex queries comparing DuckDB SQL vs brute-force TypeScript oracle (including defensive `vs_top10_def`, `duration_sec`, and `rimFreq`) — gate: `100%` exact parity
- **NL → AST Compiler & URL Codec**: 26 golden queries plus the NL transparency cases (ADR-0020) — gate: `>= 95%` exact match, `100%` Zod valid & lossless codec round-trip
- **API End-to-End Audit**: Fastify route tests (incl. 400/500 split and request ids) — gate: `100%` pass & `< 100ms`
- **ADR Governance Audit**: Validates sequential ADRs, metadata, sections, `INDEX.md` parity, and that every concrete `packages/...` / `apps/...` path mentioned in an ADR exists — gate: `100%`
- **Chemistry & Ribbons Audit**: `/api/chemistry` and `/api/ribbons` latency & pair oracle parity — gate: `< 100ms` & exact match
- **Oracle Raw-Total Property Test**: 100 seeded random valid ASTs, SQL vs brute-force oracle on raw `RawTeamTotals` (before the metric layer) — gate: `100%` exact
- **Null Simulation & Coverage**: Delta Court vectors under a random split, BH false-flag rate, TS% and game-clustered interval coverage (ADR-0019) — gate: vectors `<= 10%`, coverage `>= 93%`
- **Luck Calibration**: pooled league/shot actual-minus-expected over 5 seeds — gate: `|z| < 2.5`
- **Query Result Cache**: warm vs cold latency over the 50 benchmark queries — gate: warm `p95 < 10ms`, `< cold p50 / 5`, and `100%` exact cache hits
- **Real-data Ingestion Audit**: ingest the fabricated fixture, raw-total oracle parity, validator rejects damaged copies (ADR-0024) — gate: `100%`
- **Integrity & Governance Audit**: dataset integrity, AST/body limits, bounded errors, cache cardinality and limiter-bypass invariants (ADR-0017, ADR-0018) — gate: `100%` of invariants hold

## CI

GitHub Actions (`.github/workflows/ci.yml`) runs on every pull request and on pushes to `main`:

- **`check`**: Node 22 + the pnpm version pinned in `package.json` (`packageManager`), `pnpm install --frozen-lockfile`, then `pnpm check` (build, typecheck, lint, test, eval, ADR governance). `eval-report.json` is uploaded as a build artifact on every run.
- **`docker-smoke`**: builds the `Dockerfile`, starts the container with the hardened production flags (read-only root, `cap-drop ALL`, named volume), proves `SIGTERM` during the first-boot seed leaves a recoverable empty data dir, proves `SIGKILL` during the seed followed by `docker start` of the same container (same hostname, node as pid 1) recovers from the dead seeder's lock instead of waiting behind it, then waits for `GET /api/health`, then verifies `GET /` and `POST /api/query` return `200` and tears the container down.

Run the Docker smoke test locally (requires Docker; first boot generates the Parquet dataset, so allow a minute or two):

```bash
scripts/docker-smoke.sh
```

Set `SKIP_BUILD=1` to reuse an existing `IMAGE_TAG` (default `fulcrum:smoke`), or `WAIT_TIMEOUT=<seconds>` to adjust the health wait. See [ADR-0014](./docs/adr/0014-continuous-integration-and-docker-smoke.md).
