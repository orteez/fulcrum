# Architecture

Fulcrum answers one kind of question: how does a team do in the minutes that match some conditions, compared with the minutes that don't? This page shows how a question becomes an answer, then maps the **critical areas**: the parts where a mistake gives a wrong number, loses data or exposes a server.

## How a question becomes an answer

```
 play-by-play files ──▶ ingest ──┐
 synthetic generator ────────────┼──▶ Parquet + MANIFEST.json ──▶ DuckDB (in memory, loaded at boot)
 your own Parquet ──▶ validator ─┘                                      │
                                                                        │ SQL
 "Jokic w/o Murray" ──▶ NL compiler ──▶ QueryAST ──▶ API edge ──▶ query runner ──▶ metrics + intervals ──▶ web / export
                                          ▲                             ┊
                           chips, URL, presets                 reference oracle (tests and eval only)
```

1. A question, chip click, preset or link becomes a **`QueryAST`**, a small validated JSON document. Nothing else can express a query.
2. The API validates it once, applies limits, and hands it to the query runner.
3. The runner compiles it to SQL for two groups of minutes, A and B, and reads raw totals from DuckDB.
4. `@fulcrum/core` turns the totals into ratings, differences and intervals.
5. The web app and the exports show the same decision about what is signal, noise or missing.

Words used throughout the code:

| Term | Meaning |
| --- | --- |
| Stint | A stretch of a game with the same players on the floor, stored once per offensive side |
| WOWY | "With or without you": comparing minutes with and without given players |
| Cohort A / B | The two groups of minutes being compared |
| Tenure | The games in which a player belonged to a team, inferred from appearances |
| xPts, "luck" | Expected points from shot quality, and actual minus expected |
| Oracle | A slow, independent TypeScript version of the SQL, used to check it |

## Packages

| Package | Responsibility | May import |
| --- | --- | --- |
| `packages/core` | Schemas, `QueryAST`, NL compiler, sport plugins, statistics, chart transforms. Runs in browser and Node | nothing internal |
| `packages/engine` | Dataset files, synthetic generators, DuckDB queries, limits, cache, oracle | core |
| `packages/ingest` | Adapters that turn play-by-play files into a dataset, and the `pnpm ingest` CLI | core, engine |
| `packages/api` | Fastify HTTP API, exports, OpenAPI, metrics, static hosting of the web app | core, engine |
| `packages/eval` | Quality gates, scale benchmark, ADR validator | core, engine, ingest, api |
| `apps/web` | React app; talks to the API over HTTP | core |

## Critical areas

Each area lists its code, the decision records that govern it, and the tests and `pnpm eval` gates that protect it. If you change code in an area, read its records first; if you change a decision, update the record in the same pull request ([CONTRIBUTING.md](../CONTRIBUTING.md#decision-records)).

The **ADRs** lines are checked. Every record names its areas in an `Areas` line, and `pnpm adr:check` fails if that line and this page disagree ([ADR-0030](adr/0030-open-source-governance-and-critical-area-map.md)).

### Query contract (`query-contract`)

What a question means. A query is one validated `QueryAST`, and it round-trips through a URL without loss. The NL compiler never guesses a player: it asks, or says what it assumed.

- **Goes wrong as:** a confident chart about the wrong player, or a shared link that shows something else.
- **Code:** `packages/core/src/ast`, `packages/core/src/nl`
- **ADRs:** [ADR-0003](adr/0003-dual-nl-to-ast-semantic-compiler.md), [ADR-0008](adr/0008-queryast-as-single-source-of-truth.md), [ADR-0018](adr/0018-resource-governance-and-query-limits.md), [ADR-0020](adr/0020-nl-transparency-and-undoable-query-state.md), [ADR-0029](adr/0029-real-data-shot-value-home-and-season.md)
- **Tests:** `packages/core/src/__tests__/core.test.ts`, `packages/core/src/__tests__/ast-limits.test.ts`, `packages/core/src/__tests__/real-data-filters.test.ts`
- **Gates:** NL → AST Compiler & Codec

### Cohort engine (`cohort-engine`)

Which minutes and shots are counted. Both cohorts cover the same team over the same games, every filter means the same on stints and shots, and the SQL agrees exactly with the oracle.

- **Goes wrong as:** plausible totals for the wrong minutes. The oracle cannot catch a convention that both sides get wrong, so pair it with a test on raw data.
- **Code:** `packages/engine/src/sql-compiler.ts`, `packages/engine/src/query-runner.ts`, `packages/engine/src/runner`, `packages/engine/src/errors.ts`, `packages/engine/src/reference-oracle.ts`
- **ADRs:** [ADR-0002](adr/0002-duckdb-parquet-olap-and-reference-oracle.md), [ADR-0006](adr/0006-advanced-visualizations-chemistry-ribbons-fingerprints.md), [ADR-0007](adr/0007-olap-correctness-connection-isolation-and-regression-gates.md), [ADR-0009](adr/0009-wowy-cohort-semantics-and-luck-adjusted-metrics.md), [ADR-0022](adr/0022-engine-module-boundaries-and-sport-agnostic-core.md), [ADR-0028](adr/0028-player-team-season-identity.md), [ADR-0029](adr/0029-real-data-shot-value-home-and-season.md)
- **Tests:** `packages/engine/src/__tests__/engine.test.ts`, `packages/engine/src/__tests__/tenure.test.ts`, `packages/engine/src/__tests__/coverage.test.ts`, `packages/engine/src/__tests__/oracle-independence.test.ts`
- **Gates:** Oracle Accuracy Audit, Oracle Raw-Total Property Test, Traded Player Identity Audit, Chemistry & Ribbons Audit

### Statistics (`statistics`)

What the numbers can support. Every difference has an interval, a missing value is never zero, expected points never see the shot they are judging, and a constant measured on other data never marks a result as real.

- **Goes wrong as:** noise presented as a finding.
- **Code:** `packages/core/src/stats`, `packages/core/src/transforms`, `packages/engine/src/calibration.ts`, `packages/engine/src/calibrate-cli.ts`
- **ADRs:** [ADR-0009](adr/0009-wowy-cohort-semantics-and-luck-adjusted-metrics.md), [ADR-0019](adr/0019-statistical-inference-and-uncertainty.md)
- **Tests:** `packages/core/src/__tests__/inference.test.ts`, `packages/core/src/__tests__/calibration.test.ts`, `packages/engine/src/__tests__/inference.test.ts`, `packages/engine/src/__tests__/calibration.test.ts`
- **Gates:** Null Simulation & Coverage, Luck Calibration, Expected-Rating SE Calibration, Uncertainty Calibration Recovery

### Dataset lifecycle (`dataset-lifecycle`)

What is on disk. A dataset is complete or absent, never half written. Synthetic data never replaces real data, is always labelled, and is identical on every machine.

- **Goes wrong as:** lost data, a boot loop after a crash, or synthetic numbers taken for real ones.
- **Code:** `packages/core/src/schema`, `packages/engine/src/dataset.ts`, `packages/engine/src/seed.ts`, `packages/engine/src/bootstrap.ts`, `packages/engine/src/generator.ts`, `packages/engine/src/roster-data.ts`, `packages/engine/src/parquet-writer.ts`, `packages/engine/src/content-digest.ts`
- **ADRs:** [ADR-0010](adr/0010-deterministic-seeded-synthetic-dataset.md), [ADR-0017](adr/0017-dataset-integrity-and-atomic-seeding.md)
- **Tests:** `packages/engine/src/__tests__/integrity.test.ts`, `packages/engine/src/__tests__/dataset-golden.test.ts`, `packages/eval/src/data-source.test.ts`
- **Gates:** Dataset Content Golden, Integrity & Governance Audit

### Real data (`real-data`)

How outside data gets in. Files are validated before they are served, games that cannot be reconstructed are reported rather than guessed, and the limits of a source reach the user as warnings.

- **Goes wrong as:** wrong lineups or shot values that look fine in a chart.
- **Code:** `packages/ingest/src`, `packages/engine/src/dataset-validate.ts`
- **ADRs:** [ADR-0024](adr/0024-real-data-ingestion-and-external-dataset-validation.md), [ADR-0028](adr/0028-player-team-season-identity.md), [ADR-0029](adr/0029-real-data-shot-value-home-and-season.md)
- **Tests:** `packages/ingest/src/__tests__/stint-builder.test.ts`, `packages/ingest/src/__tests__/ingest.test.ts`, `packages/ingest/src/__tests__/nba-live.test.ts`
- **Gates:** Real-data Ingestion Audit

### API edge (`api-edge`)

Where untrusted input arrives. Input is bounded before it is parsed, a client's mistake is a `4xx` and ours a logged `5xx`, errors leak no SQL or paths, and rate limits cannot be dodged by spelling a URL differently.

- **Goes wrong as:** a denial of service, a leak, or an export stripped of its caveats.
- **Code:** `packages/api/src`
- **ADRs:** [ADR-0012](adr/0012-stateless-fastify-api-contract.md), [ADR-0015](adr/0015-api-error-semantics-and-edge-hardening.md), [ADR-0018](adr/0018-resource-governance-and-query-limits.md), [ADR-0027](adr/0027-public-api-contract-export-and-observability.md)
- **Tests:** `packages/api/src/__tests__/api.test.ts`, `packages/api/src/__tests__/robustness.test.ts`, `packages/api/src/__tests__/governance.test.ts`, `packages/api/src/__tests__/contract.test.ts`
- **Gates:** API End-to-End Audit, API Contract Audit, Integrity & Governance Audit

### Resource governance (`resource-governance`)

What one request can cost. Every query has a deadline, a slot and its own connection; every wait is bounded; cancelling a request stops its SQL; and the cache never shares a mutable result.

- **Goes wrong as:** one client stalling the server, or one user's result changing another's.
- **Code:** `packages/engine/src/governor.ts`, `packages/engine/src/result-cache.ts`, `packages/eval/src/scale-bench.ts`
- **ADRs:** [ADR-0007](adr/0007-olap-correctness-connection-isolation-and-regression-gates.md), [ADR-0016](adr/0016-query-result-caching.md), [ADR-0018](adr/0018-resource-governance-and-query-limits.md), [ADR-0026](adr/0026-measured-scale-benchmark-and-scaling-decision.md)
- **Tests:** `packages/engine/src/__tests__/governance.test.ts`, `packages/engine/src/__tests__/engine.test.ts`
- **Gates:** OLAP Latency, Query Result Cache, Integrity & Governance Audit; `pnpm eval:scale` nightly

### Web app (`web`)

What the user sees. All query state changes go through one undoable reducer, late responses are dropped, and the screen and the export agree. Nothing depends on colour or hover alone.

- **Goes wrong as:** a chart that does not match the query above it, or one that some people cannot read.
- **Code:** `apps/web/src/lib`, `apps/web/src/components`, `apps/web/src/hooks`, `apps/web/src/api`
- **ADRs:** [ADR-0006](adr/0006-advanced-visualizations-chemistry-ribbons-fingerprints.md), [ADR-0013](adr/0013-react-d3-client-rendering-and-broadcast-export.md), [ADR-0020](adr/0020-nl-transparency-and-undoable-query-state.md), [ADR-0021](adr/0021-accessibility-and-color-semantics.md), [ADR-0023](adr/0023-web-query-session-reducer-and-controller.md)
- **Tests:** `apps/web/src/lib/session-controller.test.ts`, `apps/web/src/lib/query-session.test.ts`, `apps/web/src/lib/delta-display.test.ts`, `apps/web/src/lib/design-tokens.test.ts`
- **Gates:** none; the web app is covered by `pnpm test`

### Sport boundary (`sport-boundary`)

What is basketball and what is not. Zones, flags, shot types and constants come from a `SportPlugin`; generic code never names a sport.

- **Goes wrong as:** basketball rules silently applied to another sport.
- **Code:** `packages/core/src/plugins`, `packages/core/src/nba`, `packages/core/src/hockey`, `packages/engine/src/hockey-generator.ts`
- **ADRs:** [ADR-0001](adr/0001-sport-agnostic-stint-event-schema-and-plugins.md), [ADR-0022](adr/0022-engine-module-boundaries-and-sport-agnostic-core.md), [ADR-0025](adr/0025-second-sport-ice-hockey.md)
- **Tests:** `packages/core/src/__tests__/sport-boundary.test.ts`, `packages/engine/src/__tests__/hockey.test.ts`, `packages/api/src/__tests__/hockey.test.ts`
- **Gates:** Second Sport (hockey) Audit

### Delivery and governance (`delivery`)

How changes reach users. One command checks everything, CI runs that same command, the image runs as an unprivileged user, and decisions stay in step with the code.

- **Goes wrong as:** a green build that ships something broken.
- **Code:** `Dockerfile`, `docker-compose.yml`, `.github/workflows`, `scripts/docker-smoke.sh`, `packages/eval/src/run-eval.ts`, `packages/eval/src/gates`, `packages/eval/src/latency.ts`, `packages/eval/src/adr-validator.ts`
- **ADRs:** [ADR-0004](adr/0004-cloud-agnostic-docker-self-hosting.md), [ADR-0005](adr/0005-self-evaluating-measurables-and-adr-governance.md), [ADR-0011](adr/0011-pnpm-monorepo-package-boundaries.md), [ADR-0014](adr/0014-continuous-integration-and-docker-smoke.md), [ADR-0030](adr/0030-open-source-governance-and-critical-area-map.md)
- **Tests:** `packages/eval/src/adr-validator.test.ts`, `packages/eval/src/latency.test.ts`, `scripts/docker-smoke.sh`
- **Gates:** ADR Governance Audit

## Adding a sport

Ice hockey is the worked example ([ADR-0025](adr/0025-second-sport-ice-hockey.md)): `SPORT=hockey DATA_DIR=/path/to/empty-dir pnpm seed`, then point the API at that directory and pass `sport=hockey` (the web UI is still basketball-first).

1. Create `packages/core/src/<sport>/` with a `SportPlugin` (zones, zone groups, context flags, balance covariates, NL rules, shot event types, scoring unit, rating sigmas), register it, and export it from the core root.
2. Write stints and events in the canonical schemas (a generator or ingest) and record `sport` in `MANIFEST.json`.
3. Never name the sport's zones or flags in generic core or engine code; `sport-boundary.test.ts` fails if you do.
4. Add golden NL cases and run the oracle parity and random-AST tests on the new dataset.
