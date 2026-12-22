# Fulcrum

Cloud-agnostic, self-hostable advanced sports analytics platform (**NBA first**) built on a sport-neutral stint/event data model (some basketball vocabulary still lives in the metric and zone layers; see ADR-0001).

## Architecture

Monorepo built with **pnpm**, strict **TypeScript**, **DuckDB + Parquet**, **Fastify**, **React 19 + Vite + D3**, and **Vanilla CSS**.

| Package / App | Responsibility |
| --- | --- |
| `@fulcrum/core` | Universal sport-agnostic `Stint` / `SportEvent` Zod schemas, `SportPlugin` interface + `NBAPlugin`, URL-serializable `QueryAST` (v1), safe custom metric expression parser (no `eval()`), chart data transforms, and dual NL → AST semantic compiler. |
| `@fulcrum/engine` | DuckDB + Parquet OLAP engine (`@duckdb/node-api`), deterministic synthetic NBA dataset generator (with causal teammate chemistry effects), safe AST → SQL compiler (`list_has_all`, `list_has_any`), and independent brute-force TypeScript reference oracle. |
| `@fulcrum/ingest` | Real-data ingestion: `DatasetAdapter` interface, lineup/stint builder, NBA play-by-play CSV adapters (`nba-csv`, `nba-live`), shot-quality prior and the `pnpm ingest` CLI (ADR-0024). |
| `@fulcrum/api` | Stateless Fastify API serving `/api/health`, `/api/meta`, `/api/nl-to-ast`, `/api/query`, `/api/chemistry`, `/api/ribbons` (`GET` & `POST`), `/api/export`, and an OpenAPI 3.1 document at `/api/openapi.json`, plus optional static SPA hosting for single-container self-hosting. |
| `@fulcrum/web` | Responsive Desktop **Workbench Mode** & Mobile **Card Mode** UI featuring the NL → Filter Chip bar, expandable Power-User AST Workbench, **WOWY Delta Court**, **Luck-Adjusted Split Card**, **Outlier Fingerprint Strip** (16-metric percentile strip), **Interactive Chemistry Graph** (force-directed click-to-toggle network), **Stint Ribbons** (game/season timeline + lineup continuity bands), and 1-click SVG / 2× PNG Broadcast Card export. |
| `@fulcrum/eval` | Automated self-evaluation suite producing quantitative measurables (`eval-report.json`) for OLAP latency, oracle accuracy, NL compiler accuracy, API health, Chemistry/Ribbons parity, and **ADR governance**. |

## Architecture Decision Records (ADRs)

All key architectural decisions are tracked in [`docs/adr/INDEX.md`](./docs/adr/INDEX.md) and machine-verified for sequential IDs, required sections, and index parity (with repository building patterns and testing invariants documented in [`AGENTS.md`](./AGENTS.md)):

```bash
pnpm adr:check
```

## Adding a sport

Ice hockey is the worked example ([ADR-0025](docs/adr/0025-second-sport-ice-hockey.md)): `SPORT=hockey DATA_DIR=/path/to/empty-dir pnpm seed`, then point the API at that directory and pass `sport=hockey` (the web UI is still basketball-first).

1. Create `packages/core/src/<sport>/` with a `SportPlugin` (zones, zone groups, context flags, balance covariates, NL rules, shot event types, scoring unit, rating sigmas), register it, and export it from the core root.
2. Write stints and events in the canonical schemas (a generator or ingest) and record `sport` in `MANIFEST.json`.
3. Never name the sport's zones or flags in generic core or engine code; `sport-boundary.test.ts` fails if you do.
4. Add golden NL cases and run the oracle parity and random-AST tests on the new dataset.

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

### API reference (ADR-0012, ADR-0027)

The machine-readable contract is `GET /api/openapi.json` (OpenAPI 3.1; request schemas are generated from the Zod schemas, result schemas are validated against real responses in CI). Every response carries `x-request-id`; `429`/`503` carry `Retry-After`.

| Endpoint | Methods | Input | Notes |
| --- | --- | --- | --- |
| `/api/health` | GET | `?detail=1` (needs `HEALTH_DETAIL=1`) | Exempt from rate limiting; `503` when DuckDB is unreachable |
| `/api/meta` | GET | `?sport=` | Roster, presets, sport plugin |
| `/api/nl-to-ast` | GET, POST | `?q=` / `{query, sport}` | Strict rate-limit bucket; deterministic fallback when no LLM is configured |
| `/api/query`, `/api/chemistry` | GET, POST | `?ast=` / `QueryAST` | Cached, governed |
| `/api/ribbons` | GET, POST | `?ast=&gameId=` / `QueryAST` or `{ast, gameId}` | Cached, governed |
| `/api/export` | GET, POST | `?kind=query\|chemistry\|ribbons&format=csv\|json\|parquet` plus the inputs above | Strict rate-limit bucket, `EXPORT_MAX_ROWS` cap (`413`), `Content-Disposition: attachment` |
| `/api/openapi.json` | GET | - | Cacheable (`ETag`), rate-limited like other routes |
| `/metrics` | GET | - | Only with `METRICS_ENABLED=1`; `Authorization: Bearer $METRICS_TOKEN` when set |

**Export layout.** One rectangular table per export. `query` has one row per delta metric with `metric, scope, cohortA, cohortB, delta, se, ci95Low, ci95High, z, p, pAdj, distinguishable, noData, seMethod, df, ..., warnings`; `chemistry` has one row per pair edge with the same interval columns; `ribbons` has one row per stint segment. A cohort or delta with no data is an **empty cell** (null in JSON/Parquet) with `noData=true` and `distinguishable=false`, never `0`. Result warnings repeat in the `warnings` column (joined with ` | `) and in the JSON `warnings` array.

| Variable | Default | Effect |
| --- | --- | --- |
| `EXPORT_MAX_ROWS` | `10000` | Max rows in one export; larger answers `413`. Positive integer |
| `EXPORT_RATE_LIMIT_PER_MIN` | a tenth of `RATE_LIMIT_PER_MIN` | Strict per-client limit on `/api/export`; `0` while the global limiter is on is a startup error |
| `METRICS_ENABLED` | unset | `1` serves Prometheus metrics at `/metrics` (route labels are matched routes only: bounded cardinality) |
| `METRICS_TOKEN` | unset | When set, `/metrics` requires `Authorization: Bearer <token>`; without it keep `/metrics` on an internal network |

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
| `HOST` | `0.0.0.0` | Interface the API binds to inside its process/container (blank = default). Compose publishes it on `BIND_ADDR` (loopback by default) |
| `DATA_DIR` | `./data` (`/app/data` in the image) | Directory holding `teams/players/stints/events.parquet` and `MANIFEST.json`; also honoured by `pnpm seed` and, if set, audited by `pnpm eval` (which otherwise seeds its own temp dir) |
| `STATIC_DIR` | unset (API only) | Directory of the built SPA to serve from `/` (`/app/apps/web/dist` in the image); unset serves the API only |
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

`/api/meta` returns the same value as `dataSource`; the UI header, the SVG/PNG card and every data export label it, so synthetic numbers next to real names are never unmarked (ADR-0010).

AST limits: filter depth <= 8, <= 100 nodes, <= 30 ids per lineup/wowy list; `sport` is at most 32 characters and is never echoed in errors or logs. `/api/health` returns `{status, dataset: {source}}` (`synthetic`, `external` or `ingested`) and `503 {status: "degraded"}` when DuckDB is unreachable; the manifest version, cache/governor stats and `dataset.warnings` (e.g. an external dataset without a `MANIFEST.json`, which is trusted by file magic only and never auto-migrated) need `HEALTH_DETAIL=1` and `?detail=1`.

**Production data path.** Seeding inside server boot takes roughly 10-25 s at the default scale (measured 9-27 s on a 12-core machine under load; ~8 s idle) before the port opens, and about 10x that at 9x scale (~100 s measured once). There is no environment or CLI scale knob: scale is the `games` option of the generator (default `168` games, seed `20260421`), reachable only programmatically (`ensureDataset(dir, { generate: { games, seed } })` / `writeDatasetToParquet(dir, { games, seed })`); the default is the dataset pinned by the content golden (ADR-0010). In production run the init step once instead (idempotent, lock-protected, atomic): `docker run --rm -v fulcrum-data:/app/data fulcrum:local node packages/engine/dist/seed.js` (`--force` to regenerate). `docker-compose.yml` uses a named volume, `init: true` and `stop_grace_period: 60s` (a SIGTERM mid-seed needs time to abort and clean up), a read-only root filesystem, dropped capabilities, resource limits (`mem_limit: 3g`: DuckDB 1 GiB + the 512 MiB `/tmp` tmpfs that the cgroup also charges + Node + headroom) and a loopback-only port binding by default (`BIND_ADDR=0.0.0.0` to expose; if you bind-mount a host directory instead of the volume, `chown -R 1000:1000` it first).

## Using real data

No real data ships with Fulcrum and nothing is downloaded or scraped. You supply files you are entitled to use (see [ADR-0024](docs/adr/0024-real-data-ingestion-and-external-dataset-validation.md), which also lists the limits).

```bash
pnpm ingest nba-csv path/to/source-dir --out ./data --force
# then restart the server: a running one keeps the old data in memory
```

The uncertainty constants behind the constant-sigma intervals were measured on the synthetic generator. On any other data, measure them first; until then those numbers are shown muted and are never flagged (ADR-0019 Amendment B):

```bash
pnpm calibrate ./data   # writes ./data/CALIBRATION.json; restart the server
```

It needs at least 30 games and 1000 stints.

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

`points` is authoritative: a shot whose coordinates sit on the other side of the three-point line is moved to the matching zone, and ingest reports how many. `home_team_id` becomes the `home` filter, and `season` can be filtered ("2025-26 season") ([ADR-0029](docs/adr/0029-real-data-shot-value-home-and-season.md)).

### The `nba-live` layout

NBA live play-by-play as published by [shufinskiy/nba_data](https://github.com/shufinskiy/nba_data): `cdnnba_<year>.csv` (the plays) with `shotdetail_<year>.csv` (dates, home team, full names), plus the `_po_` pair for playoffs, where `2025` means 2025-26. Put them in one directory, or one folder below it (as the archives unpack). The repository's code is Apache-2.0; the data is the NBA's, so check you may use it. Keep it outside this repository.

```bash
mkdir -p ~/nba-source && cd ~/nba-source
for n in cdnnba_2025 cdnnba_po_2025 shotdetail_2025 shotdetail_po_2025; do
  curl -sSfL https://github.com/shufinskiy/nba_data/raw/main/datasets/$n.tar.xz | tar -xJ
done
cd - && pnpm ingest nba-live ~/nba-source --out ~/nba-dataset
pnpm calibrate ~/nba-dataset
DATA_DIR=~/nba-dataset pnpm dev
```

One season takes about 75 s and 1.6 GB of memory to ingest. Limits: period-start lineups are inferred, positions and jersey numbers are blank, and games that cannot be reconstructed are skipped with a warning (7 of 1290 in 2025-26); ingest fails if more than 5% are.

Other layouts need their own `DatasetAdapter` (`packages/ingest/src/types.ts`).

### Bringing your own Parquet

A directory with the four Parquet files and no manifest (or a manifest with `source: "external"`) is validated at boot (columns, ids, lineup sizes, overlaps, dates, flags). Errors stop the boot; warnings appear in `/api/health?detail=1`. `EXTERNAL_DATASET_UNSAFE_SKIP_VALIDATION=1` serves it anyway.

## Local Development & Verification

```bash
pnpm install
pnpm seed        # Idempotent atomic seed of ./data (--force to regenerate)
pnpm adr:check   # Validate docs/adr/ records, INDEX.md parity and doc path references
pnpm test        # vitest, straight from source: no build needed on a fresh clone
pnpm typecheck   # src AND test files, from source (tsconfig.test.json per package)
pnpm check       # Run build, typecheck, lint, test, and all eval gates
pnpm dev         # Run API (:3001) + Vite dev server (:5173)
```

`pnpm build` (core, engine, api, web, eval, in that order) is only needed for `pnpm dev`, the Docker image and the emitted `dist/`; tests, type-checking and `pnpm eval` resolve `@fulcrum/*` to package `src/`, so a stale `dist/` can never make them test old code. Test files are type-checked but not emitted to `dist/`.

### Evaluation Gates (`pnpm eval`)

`pnpm eval` writes `eval-report.json` and exits non-zero if any gate fails. It is hermetic: it seeds its own temp data directory (set `DATA_DIR` to audit another one) and resolves `@fulcrum/*` from source. The authoritative thresholds live in `packages/eval/src/run-eval.ts` (each gate prints its own threshold in the scorecard); this list mirrors them.

**Latency policy.** Every latency gate is a p95 over repeated samples after a discarded warm-up, with one bounded retry of a failing attempt (`packages/eval/src/latency.ts`); no gate depends on one sample's `max`. A slowed query still fails them (an artificial +100 ms per DuckDB statement fails the OLAP, API and chemistry/ribbons gates in both attempts). Functional tests carry only generous sanity bounds.

- **OLAP Latency**: 50 diverse WOWY + context queries x 3 passes (150 samples, 5-query warm-up) - gate: `p95 < 100ms`
- **Query Result Cache**: warm vs cold latency over the 50 benchmark queries - gate: warm `p95 < 10ms`, `< cold p50 / 5`, and `100%` exact cache hits
- **Oracle Accuracy Audit**: 14 complex queries comparing DuckDB SQL vs the brute-force TypeScript oracle on raw team totals (12 fields x cohort x side, including `vs_top10_def`, `duration_sec`, `rimFreq`) - gate: `100%` exact parity
- **Oracle Raw-Total Property Test**: 100 seeded random valid ASTs, SQL vs oracle on `RawTeamTotals` before the metric layer - gate: `100%` exact
- **Null Simulation & Coverage** (ADR-0019): Delta Court vectors under a random split `<= 10%` (power `>= 85%`); BH any-flag under the null `<= 7%` with per-metric miss `<= 6.5%` (2500 trials); correlated offense/defense windows `<= 8%` / `<= 7%`; concentrated cohorts `0%` below 3 games, `<= 9%` at 3-5, `<= 7%` at 12; non-null interval coverage `>= 93%`; **BH power on a seeded known shift** (+8/-5 points of make probability): offRtg flagged `>= 50%` and mean(off, net, eFG%) `>= 60%` (Bonferroni in place of BH measures 41% / 53% and fails, as does a never-flag regression); pace `z` sd in `(0.93, 1.07)` with the legacy independent-sides SE still caught (`> 1.2`); TS% coverage `>= 93%`, Wilson `>= 93%`, game-cluster coverage `>= 92%`
- **Luck Calibration**: out-of-sample expected points over 5 seeds - gate: `|pooled z| < 2.5`, true-skill residual slope within `[-0.05, 0.3 x zone-only control]`, calibration slope in `(0.8, 1.2)`, shooter `z^2 < 1.5`, zero own-game leakage, stint xPts = shot xPts + `0.8 x FTA`
- **Expected-Rating SE Calibration**: the SE constants (`X_RATING_SIGMA 46`, `X_NET_RATING_SIGMA 65`, `PACE_SIGMA_PER_SQRT_POSS 18`) against generator stints - gate: pooled per-possession SD within `3%` of 46, and the empirical SD of expected-net-rating differences between disjoint cohorts over the claimed `65 / sqrt(poss)` in `(0.95, 1.05)`
- **Dataset Content Golden** (ADR-0010): canonical sha256 of the seeded dataset (`generateNbaDataset(168 games, seed 20260421)`) equals the pinned `GOLDEN_DATASET_DIGEST`, `GENERATOR_VERSION` equals the golden's, and the evaluated data directory's manifest was written by this generator version
- **NL -> AST Compiler & URL Codec**: every one of the 31 golden queries must parse **exactly** (`nlExact === total`; the only exception is an explicit, reviewed `NL_EXPECTED_FAILURES` allowlist in `run-eval.ts`, empty by default), plus `100%` Zod-valid and lossless codec round trip and all 11 NL transparency cases (ADR-0020)
- **API End-to-End Audit**: Fastify route tests (incl. 400/500 split and request ids) on an uncached runner, 4 passes - gate: `100%` pass on every pass and `p95 < 100ms`
- **ADR Governance Audit**: sequential ADRs, metadata, sections, `INDEX.md` parity, and every concrete `packages/...` / `apps/...` path in an ADR, `AGENTS.md`, `README.md`, `CLAUDE.md`, `GEMINI.md` or the Copilot instructions exists - gate: `100%`
- **Chemistry & Ribbons Audit**: `/api/chemistry` and `/api/ribbons` latency and pair oracle parity - gate: `p95 < 100ms` (10 samples after warm-up) and exact match
- **Real-data Ingestion Audit**: ingest the fabricated fixture, raw-total oracle parity, validator rejects damaged copies (ADR-0024) — gate: `100%`
- **Integrity & Governance Audit**: dataset integrity, AST/body limits, bounded errors, cache cardinality and limiter-bypass invariants (ADR-0017, ADR-0018) - gate: `100%` of invariants hold

Unit-level companions (vitest): `oracle-independence.test.ts` (the oracle and `oracle-helpers.ts` import no SQL compiler, runner, DuckDB or metric layer), `dataset-golden.test.ts` (content digest and SE calibration), and literal-value assertions for the rating-SE constants.

## Performance & scale

Measured with `pnpm eval:scale` (not part of `pnpm check`; see [ADR-0026](./docs/adr/0026-measured-scale-benchmark-and-scaling-decision.md) for hardware, DuckDB settings and the full tables). Defaults: DuckDB 1 GB / 4 threads, 8 query slots.

| Scale | Stints | Load | DuckDB RAM | Cold query p50 / p95 | Cold chemistry p50 / p95 | Cold 12-parallel mixed p95 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1x | 12k | 0.18 s | 22 MiB | 23 / 29 ms | 8 / 10 ms | 0.16 s |
| 10x | 121k | 0.70 s | 177 MiB | 80 / 126 ms | 20 / 27 ms | 0.61 s |
| league (30 teams, 17-man rosters) | 94k | 0.77 s | 134 MiB | 47 / 71 ms | 13 / 16 ms | 0.32 s |
| 50x | 605k | 2.6 s | 658 MiB | 323 / 505 ms | 45 / 56 ms | 2.6 s |

Repeated (cached) queries have a p95 of a few ms or less. Cold query latency still grows linearly with rows. Run it yourself:

```bash
pnpm eval:scale                                          # 1x, 10x and league, checked against packages/eval/scale-thresholds.json
SCALE_MULTIPLIERS=1,10,50 SCALE_REUSE_DATA=1 pnpm eval:scale   # bigger run, dataset kept for re-runs
```

A nightly job (`.github/workflows/nightly-scale.yml`) runs 1x, 10x and the league scenario and uploads `scale-report.json`.

## CI

GitHub Actions (`.github/workflows/ci.yml`) runs on every pull request and on pushes to `main`:

- **`check`**: Node 22 + the pnpm version pinned in `package.json` (`packageManager`), `pnpm install --frozen-lockfile`, then `pnpm check` (build, typecheck, lint, test, eval, ADR governance). `eval-report.json` is uploaded as a build artifact on every run.
- **`docker-smoke`**: builds the `Dockerfile`, starts the container with the hardened production flags (read-only root, `cap-drop ALL`, named volume), proves `SIGTERM` during the first-boot seed leaves a recoverable empty data dir, proves `SIGKILL` during the seed followed by `docker start` of the same container (same hostname, node as pid 1) recovers from the dead seeder's lock instead of waiting behind it, then waits for `GET /api/health`, then verifies `GET /` and `POST /api/query` return `200` and tears the container down.

Run the Docker smoke test locally (requires Docker; first boot generates the Parquet dataset, so allow a minute or two):

```bash
scripts/docker-smoke.sh
```

Set `SKIP_BUILD=1` to reuse an existing `IMAGE_TAG` (default `fulcrum:smoke`), or `WAIT_TIMEOUT=<seconds>` to adjust the health wait. See [ADR-0014](./docs/adr/0014-continuous-integration-and-docker-smoke.md).
