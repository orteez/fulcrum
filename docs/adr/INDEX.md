# Architecture Decision Records (ADR) Index

All significant architectural decisions for **Fulcrum** are tracked here and machine-verified via `pnpm adr:check` (and enforced as Gate #5 in `pnpm eval`).

Use [`0000-template.md`](./0000-template.md) when proposing new ADRs.

| ID | Decision | Status | Date | Key Measurable |
| --- | --- | --- | --- | --- |
| [0001](./0001-sport-agnostic-stint-event-schema-and-plugins.md) | Sport-Agnostic Stint/Event Schema & Plugin Layer | Accepted | 2026-12-20 | Zero sport hardcoding in `QueryAST`; 100% Zod schema validation |
| [0002](./0002-duckdb-parquet-olap-and-reference-oracle.md) | Embedded DuckDB + Parquet OLAP & Reference Oracle | Accepted | 2026-12-20 | WOWY `p95 < 100ms` (43.65ms); 12/12 exact oracle parity |
| [0003](./0003-dual-nl-to-ast-semantic-compiler.md) | Dual NL → Typed AST Semantic Compiler | Accepted | 2026-12-20 | 26/26 golden NL accuracy (≥95% gate); 26/26 URL codec round-trip |
| [0004](./0004-cloud-agnostic-docker-self-hosting.md) | Cloud-Agnostic Single-Container Docker Self-Hosting | Accepted | 2026-12-20 | Zero vendor lock-in; `docker compose up --build` serves API + SPA on `:3001` |
| [0005](./0005-self-evaluating-measurables-and-adr-governance.md) | Self-Evaluating Measurables & Automated ADR Governance | Accepted | 2026-12-20 | `pnpm check` enforces build, typecheck, lint, test, eval, and ADR index integrity |
| [0006](./0006-advanced-visualizations-chemistry-ribbons-fingerprints.md) | Chemistry Graph, Stint Ribbons & Outlier Fingerprint Strips | Accepted | 2026-12-20 | Chemistry & Ribbons OLAP `< 100ms`; pair oracle 100% parity; 16-metric percentile strip |
| [0007](./0007-olap-correctness-connection-isolation-and-regression-gates.md) | OLAP Correctness Invariants, Connection Isolation & Regression Gates | Accepted | 2026-12-20 | Per-query DuckDB isolation `p95 < 100ms`; `14/14` oracle parity; `AGENTS.md` + regression gates |
