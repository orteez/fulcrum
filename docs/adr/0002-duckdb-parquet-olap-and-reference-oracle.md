# ADR-0002: Embedded DuckDB + Parquet OLAP & Reference Oracle

- **Status:** Accepted
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering

## Context

Arbitrary WOWY lineup queries (`hasAll(lineup, [A, B]) AND NOT hasAny(lineup, [C])`) combined with nested boolean context filters require sub-100ms latency without forcing self-hosters to operate a distributed ClickHouse cluster on day one.

## Decision

Store durable datasets as ZSTD-compressed **Parquet** files (`teams.parquet`, `players.parquet`, `stints.parquet`, `events.parquet`) and execute queries through embedded **DuckDB** (`@duckdb/node-api` v2). On boot, Parquet tables are materialized into DuckDB's columnar memory store and queried with native list predicates (`list_has_all`, `list_has_any`, `list_has`).

Maintain an independent, brute-force TypeScript **Reference Oracle** (`packages/engine/src/reference-oracle.ts`) sharing zero SQL code to mathematically verify DuckDB SQL output, including symmetric `score_diff` inversion for defensive stints.

## Consequences

### Positive
- Sub-50ms p95 latency on 12k+ stints / 26k+ events with zero external database process.
- Parquet files remain portable to ClickHouse, BigQuery, Trino, or Python notebooks as data scale grows.
- Zero-trust SQL compiler (`sql-compiler.ts`) strictly validates identifiers and numeric bounds, preventing SQL injection.

### Trade-offs
- In-memory materialization increases startup RAM proportionally to dataset size; multi-season / league-wide deployments will eventually partition by season or graduate to ClickHouse behind the same `FulcrumQueryRunner` interface.

## Measurables & Verification

- `pnpm eval` Gate #1 (OLAP Latency): `p95 < 100ms` across 50 diverse WOWY + context queries.
- `pnpm eval` Gate #2 (Oracle Accuracy Audit): `12/12 (100.0%)` exact parity within `1e-4` float tolerance.
