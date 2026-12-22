# ADR-0002: Embedded DuckDB + Parquet OLAP & Reference Oracle

- **Status:** Accepted (amended by ADR-0019, ADR-0026)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** cohort-engine

> **Amendment (2026-12-21):** the oracle imports only types from `@fulcrum/core`, never SQL or the metric layer (`buildCohortMetrics`), and parity is asserted on raw team totals (ADR-0019). It still re-implements the same domain conventions as the SQL (flag perspectives, `score_diff` inversion, expected-points inputs), so a convention both sides get wrong would pass parity; independent domain-invariant tests cover that gap (`AGENTS.md`, Testing rule 1). The import boundary is enforced by `packages/engine/src/__tests__/oracle-independence.test.ts` (import-graph guard, in the style of `sport-boundary.test.ts`).

> **Amendment (ADR-0026):** the "eventually partition by season or graduate to ClickHouse" trade-off below was unmeasured. ADR-0026 gives the measurements and the triggers for moving.

## Context

Arbitrary WOWY lineup queries (`hasAll(lineup, [A, B]) AND NOT hasAny(lineup, [C])`) combined with nested boolean context filters require sub-100ms latency without forcing self-hosters to operate a distributed ClickHouse cluster on day one.

## Decision

Store durable datasets as ZSTD-compressed **Parquet** files (`teams.parquet`, `players.parquet`, `stints.parquet`, `events.parquet`) and execute queries through embedded **DuckDB** (`@duckdb/node-api` v2). On boot, Parquet tables are materialized into DuckDB's columnar memory store and queried with native list predicates (`list_has_all`, `list_has_any`, `list_has`).

Maintain an independent, brute-force TypeScript **Reference Oracle** (`packages/engine/src/reference-oracle.ts`) sharing zero SQL code to mathematically verify DuckDB SQL output, including symmetric `score_diff` inversion for defensive stints.

## Consequences

### Positive
- p95 latency far inside the 100 ms gate (tens of milliseconds, machine-dependent) on 12k+ stints / 26k+ events with zero external database process.
- Parquet files remain portable to ClickHouse, BigQuery, Trino, or Python notebooks as data scale grows.
- Zero-trust SQL compiler (`sql-compiler.ts`) strictly validates identifiers and numeric bounds, preventing SQL injection.

### Trade-offs
- In-memory materialization increases startup RAM proportionally to dataset size; multi-season / league-wide deployments will eventually partition by season or graduate to ClickHouse behind the same `FulcrumQueryRunner` interface.

## Measurables & Verification

- `pnpm eval` gate "OLAP Latency": `p95 < 100ms` across 50 diverse WOWY + context queries.
- `pnpm eval` gate "Oracle Accuracy Audit": `14/14 (100.0%)` cases with exact raw-total parity (12 fields x cohort x side, tolerance `1e-6`; ADR-0007, ADR-0019).
