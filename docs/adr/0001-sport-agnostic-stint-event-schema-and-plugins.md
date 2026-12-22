# ADR-0001: Sport-Agnostic Stint/Event Schema & Plugin Layer

- **Status:** Accepted (amended by ADR-0022, ADR-0025)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** sport-boundary

> **Amendment (2026-12-21):** as first written, "sport-agnostic" held only for the `Stint`/`SportEvent` schemas and the `QueryAST` filter nodes; basketball vocabulary lived in generic code. [ADR-0022](./0022-engine-module-boundaries-and-sport-agnostic-core.md) and [ADR-0025](./0025-second-sport-ice-hockey.md) moved it behind `SportPlugin` declarations (ADR-0025 also added the `shot` event type) and list what is still basketball-only.

## Context

Fulcrum launches NBA-first but must expand cleanly to NHL, NFL, soccer, and MLB without rewriting its OLAP query compiler, AST contract, or visualization pipeline. Embedding basketball-only columns directly inside the query model would couple storage, API routes, and UI chips to a single sport.

## Decision

Model all analytical records using two universal Zod-validated schemas in `@fulcrum/core`:

- **`Stint`** (`offense_ids[]`, `defense_ids[]`, `duration_sec`, `possessions`, `points`, `expected_points`, `score_diff`, `context_flags[]`)
- **`SportEvent`** (`actor_id`, `event_type`, `x`, `y`, `value`, `expected_value`, `shot_zone`, `offense_ids[]`, `defense_ids[]`, `context_flags[]`)

Encapsulate sport-specific surface geometry, tactical zones, metric formulas, and context flag catalogs inside thin `SportPlugin` modules registered in `packages/core/src/plugins/registry.ts` (starting with `NBAPlugin`).

## Consequences

### Positive
- The storage contracts (`Stint`/`SportEvent`) and the `QueryAST` filter vocabulary (lineup, context flag, range, date range) carry no sport-specific fields, so a second sport's records flow through the same Parquet, filter, SQL and API pipeline. Sport-specific metrics, zones and labels still have to be supplied by a new `SportPlugin` (see the amendment and ADR-0025 for what is still basketball-only).
- Shared TypeScript + Zod contracts enforce strict runtime validation on both browser and Node.js.

### Trade-offs
- Generic naming (`possessions`, `points`, `expected_value`) requires each plugin to supply display labels and tooltips (e.g., mapping `expected_value` to `xPts` for NBA or `xG` for soccer).

## Measurables & Verification

- `packages/core/src/__tests__/core.test.ts` validates `StintSchema`, `SportEventSchema`, zone classification, and plugin lookup.
- `pnpm typecheck` passes with `strict: true` and `noUncheckedIndexedAccess: true` across all workspace packages.
