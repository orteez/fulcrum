# Architecture Decision Records (ADR) Index

All significant architectural decisions for **Fulcrum** are tracked here and machine-verified via `pnpm adr:check` (and enforced by the "ADR Governance Audit" gate in `pnpm eval`).

Use [`0000-template.md`](./0000-template.md) when proposing new ADRs.

| ID | Decision | Status | Date | Key Measurable |
| --- | --- | --- | --- | --- |
| [0001](./0001-sport-agnostic-stint-event-schema-and-plugins.md) | Sport-Agnostic Stint/Event Schema & Plugin Layer | Accepted | 2026-12-20 | Sport-neutral `Stint`/`SportEvent` schemas and `QueryAST` filter nodes (basketball vocabulary remains in some consumers, see amendment); 100% Zod schema validation |
| [0002](./0002-duckdb-parquet-olap-and-reference-oracle.md) | Embedded DuckDB + Parquet OLAP & Reference Oracle | Accepted | 2026-12-20 | WOWY `p95 < 100ms`; `14/14` exact raw-total oracle parity (tolerance `1e-6`) |
| [0003](./0003-dual-nl-to-ast-semantic-compiler.md) | Dual NL → Typed AST Semantic Compiler | Accepted | 2026-12-20 | 26/26 golden NL accuracy (≥95% gate); 26/26 URL codec round-trip |
| [0004](./0004-cloud-agnostic-docker-self-hosting.md) | Cloud-Agnostic Single-Container Docker Self-Hosting | Accepted | 2026-12-20 | Zero vendor lock-in; `docker compose up --build` serves API + SPA on `:3001` |
| [0005](./0005-self-evaluating-measurables-and-adr-governance.md) | Self-Evaluating Measurables & Automated ADR Governance | Accepted | 2026-12-20 | `pnpm check` enforces build, typecheck, lint, test, eval, and ADR index integrity |
| [0006](./0006-advanced-visualizations-chemistry-ribbons-fingerprints.md) | Chemistry Graph, Stint Ribbons & Outlier Fingerprint Strips | Accepted | 2026-12-20 | Chemistry & Ribbons OLAP `< 100ms`; pair oracle 100% parity; 16-metric percentile strip |
| [0007](./0007-olap-correctness-connection-isolation-and-regression-gates.md) | OLAP Correctness Invariants, Connection Isolation & Regression Gates | Accepted | 2026-12-20 | Per-query DuckDB isolation `p95 < 100ms`; `14/14` raw-total oracle parity; `AGENTS.md` + regression gates |
| [0008](./0008-queryast-as-single-source-of-truth.md) | Versioned QueryAST as the Single Source of Query State | Accepted | 2026-12-20 | 100% Zod validity & lossless `?ast=` codec round-trip; invalid tokens → `400` |
| [0009](./0009-wowy-cohort-semantics-and-luck-adjusted-metrics.md) | WOWY Cohort Semantics, Luck-Adjusted Metrics & Confidence Halos | Accepted | 2026-12-20 | Cohort metrics incl. `xOffRtg` & `rimFreq` match oracle within `1e-4` |
| [0010](./0010-deterministic-seeded-synthetic-dataset.md) | Deterministic Seeded Synthetic Dataset | Accepted | 2026-12-20 | Fixed dataset fingerprint: 12,096 stints / 26,735 events at seed `20260421` |
| [0011](./0011-pnpm-monorepo-package-boundaries.md) | pnpm Monorepo with Layered Package Boundaries | Accepted | 2026-12-20 | `@fulcrum/web` depends only on `core`; `pnpm build` passes across 5 packages |
| [0012](./0012-stateless-fastify-api-contract.md) | Stateless Fastify API Contract | Accepted | 2026-12-20 | API End-to-End gate: 100% route pass & `< 100ms`; malformed input → `400`; server faults `500`/`503`/`504` per ADR-0015/0018 (the original "never `500`" is superseded) |
| [0013](./0013-react-d3-client-rendering-and-broadcast-export.md) | React-Owned SVG Rendering, D3 as Math Library & Client-Side Export | Accepted | 2026-12-20 | Zero `d3.select` in `apps/web`; 1600×900 SVG / 2× PNG export with no server rendering |
| [0014](./0014-continuous-integration-and-docker-smoke.md) | Continuous Integration & Docker Smoke Test | Accepted | 2026-12-20 | CI runs `pnpm check` on every PR/push; `scripts/docker-smoke.sh` verifies `/api/health`, `/`, and `POST /api/query` return `200` |
| [0015](./0015-api-error-semantics-and-edge-hardening.md) | API Error Semantics & Edge Hardening | Accepted | 2026-12-20 | Typed `400` vs generic `500` (logged, no leaks); `413` body cap; opt-in CORS allowlist & `429` rate limit; `x-request-id` on every response |
| [0016](./0016-query-result-caching.md) | Bounded In-Memory Query Result Cache | Accepted | 2026-12-20 | Warm p95 `< 10ms` & `< cold p50 / 5`; 100% exact cache hits; 12 concurrent identical requests execute once |
| [0017](./0017-dataset-integrity-and-atomic-seeding.md) | Dataset Integrity & Atomic Seeding | Accepted | 2026-12-20 | Manifest-gated atomic seed; `SIGTERM`/`SIGKILL` mid-seed recover; one seeder across replicas; never overwrite a non-empty dir; `/api/health` reports `dataset.source` |
| [0018](./0018-resource-governance-and-query-limits.md) | Resource Governance & Query Limits | Accepted | 2026-12-20 | AST depth `<= 8` / `100` nodes / `30` ids; `<= 10` flat issues; per-request deadline + bounded concurrency queue; 300 junk `gameId`s = 1 cache entry; limiter keyed on matched route |
| [0019](./0019-statistical-inference-and-uncertainty.md) | Statistical Inference & Uncertainty Model | Accepted | 2026-12-20 | Delta CIs + BH over 8 looks; Delta Court null vector rate `5.4%` (was `95%`); TS% coverage `94.8%`; raw-total oracle parity on 100 random ASTs |
| [0020](./0020-nl-transparency-and-undoable-query-state.md) | Natural-Language Transparency & Undoable Query State | Accepted | 2026-12-21 | 11 `NL_TRANSPARENCY_CASES` pass in tests and `pnpm eval`; no player named → `ast: null` / `needs_input` (never a default subject); every AST change is undoable |
| [0021](./0021-accessibility-and-color-semantics.md) | Accessibility & Color Semantics | Accepted | 2026-12-21 | Text tokens ≥ 4.5:1, graphical tokens & hatch ≥ 3:1, CVD-distinct pairs; one token source mirrored in CSS and export; chart text ≥ 12 px at 340 px width |
| [0023](./0023-web-query-session-reducer-and-controller.md) | Web Query Session as a Pure Reducer plus a Request-Guarded Controller | Accepted | 2026-12-21 | Every web query-state transition is one pure reducer action tested in node; all fetches go through one `createRequestGuard`; `App.tsx` is composition only |
