# Fulcrum

Cloud-agnostic, self-hostable, sport-agnostic advanced sports analytics platform (**NBA first**).

## Architecture

Monorepo built with **pnpm**, strict **TypeScript**, **DuckDB + Parquet**, **Fastify**, **React 19 + Vite + D3**, and **Vanilla CSS**.

| Package / App | Responsibility |
| --- | --- |
| `@fulcrum/core` | Universal sport-agnostic `Stint` / `SportEvent` Zod schemas, `SportPlugin` interface + `NBAPlugin`, URL-serializable `QueryAST` (v1), safe custom metric expression parser (no `eval()`), chart data transforms, and dual NL → AST semantic compiler. |
| `@fulcrum/engine` | DuckDB + Parquet OLAP engine (`@duckdb/node-api`), deterministic synthetic NBA dataset generator (with causal teammate chemistry effects), safe AST → SQL compiler (`list_has_all`, `list_has_any`), and independent brute-force TypeScript reference oracle. |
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
| `RATE_LIMIT_PER_MIN` | `0` (disabled) | Per-IP fixed-window limit on `/api/*` (not `/api/health`); `429` + `Retry-After` |
| `BODY_LIMIT_BYTES` | `262144` | Max POST body; larger returns `413` |

## Local Development & Verification

```bash
pnpm install
pnpm seed        # Generate ./data/*.parquet
pnpm adr:check   # Validate docs/adr/ records and INDEX.md parity
pnpm check       # Run build, typecheck, lint, test, and all eval gates
pnpm dev         # Run API (:3001) + Vite dev server (:5173)
```

### Evaluation Gates (`pnpm eval`)

- **OLAP Latency**: 50 diverse WOWY + context queries — gate: `p95 < 100ms`
- **Oracle Accuracy Audit**: 14 complex queries comparing DuckDB SQL vs brute-force TypeScript oracle (including defensive `vs_top10_def`, `duration_sec`, and `rimFreq`) — gate: `100%` exact parity
- **NL → AST Compiler & URL Codec**: 26 golden queries — gate: `>= 95%` exact match, `100%` Zod valid & lossless codec round-trip
- **API End-to-End Audit**: Fastify route tests (incl. 400/500 split and request ids) — gate: `100%` pass & `< 100ms`
- **ADR Governance Audit**: Validates sequential ADRs, metadata, sections, and `INDEX.md` parity — gate: `100%`
- **Chemistry & Ribbons Audit**: `/api/chemistry` and `/api/ribbons` latency & pair oracle parity — gate: `< 100ms` & exact match
- **Oracle Raw-Total Property Test**: 100 seeded random valid ASTs, SQL vs brute-force oracle on raw `RawTeamTotals` (before the metric layer) — gate: `100%` exact
- **Null Simulation & Coverage**: Delta Court vectors under a random split, BH false-flag rate, TS% and game-clustered interval coverage (ADR-0019) — gate: vectors `<= 10%`, coverage `>= 93%`
- **Luck Calibration**: pooled league/shot actual-minus-expected over 5 seeds — gate: `|z| < 2.5`
- **Query Result Cache**: warm vs cold latency over the 50 benchmark queries — gate: warm `p95 < 10ms`, `< cold p50 / 5`, and `100%` exact cache hits

## CI

GitHub Actions (`.github/workflows/ci.yml`) runs on every pull request and on pushes to `main`:

- **`check`**: Node 22 + the pnpm version pinned in `package.json` (`packageManager`), `pnpm install --frozen-lockfile`, then `pnpm check` (build, typecheck, lint, test, eval, ADR governance). `eval-report.json` is uploaded as a build artifact on every run.
- **`docker-smoke`**: builds the `Dockerfile`, starts the container, waits for `GET /api/health`, then verifies `GET /` and `POST /api/query` return `200` and tears the container down.

Run the Docker smoke test locally (requires Docker; first boot generates the Parquet dataset, so allow a minute or two):

```bash
scripts/docker-smoke.sh
```

Set `SKIP_BUILD=1` to reuse an existing `IMAGE_TAG` (default `fulcrum:smoke`), or `WAIT_TIMEOUT=<seconds>` to adjust the health wait. See [ADR-0014](./docs/adr/0014-continuous-integration-and-docker-smoke.md).
