# ADR-0006: Chemistry Graph, Stint Ribbons & Outlier Fingerprint Strips

- **Status:** Accepted (amended by ADR-0019, ADR-0028)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** cohort-engine, web

> **Amendments:** ADR-0019 changed the statistics behind these views (empirical-Bayes percentiles with leave-one-out baselines, chemistry deltas against the complement with intervals), and ADR-0028 restricts chemistry teammates and ribbons to the subject's tenure.

## Context

Phase 1 delivered the WOWY Delta Court and Luck-Adjusted Split Card. To fulfill the full visualization roadmap in the Project Brief without cluttering the default viewport or adding latency to standard WOWY queries, we need three additional analytical lenses powered by the same typed `QueryAST`:

1. **Outlier Fingerprint Strips** (compact 16-metric percentile strip muting average stats and spotlighting extremes)
2. **Interactive Chemistry Graph** (force-directed roster network with click-to-toggle WITH/WITHOUT ripple effects)
3. **Stint Ribbons** (game/season horizontal timeline where height = pace, color = NetRtg, paired with stacked lineup continuity bands)

## Decision

- Place all pure data transforms in `@fulcrum/core` (`fingerprint.ts`, `chemistry-graph.ts`, `stint-ribbons.ts`).
- Pre-compute league-wide player percentile baselines once on `FulcrumQueryRunner` startup so `OutlierFingerprintData` attaches to every `QueryResult` in `< 1ms`.
- Add dedicated stateless routes (`GET`/`POST /api/chemistry` and `GET`/`POST /api/ribbons`) and lazy-fetch them from the UI only when their tab is active.
- Run D3 `forceSimulation` deterministically in memory (pre-ticking to convergence) so the Chemistry Graph renders instantaneously with zero jitter or viewport clipping.
- Keep `pnpm eval` verifying latency (`< 100ms`) and brute-force oracle parity for Chemistry pair shared possessions & NetRtg.

## Consequences

### Positive
- Clicking any teammate node in the Chemistry Graph mutates the live URL-synced `QueryAST`, keeping every visual lens strictly synchronized.
- Default tab latency remains unaffected by chemistry or game-timeline queries.

### Trade-offs
- Pre-computing 24-player baselines adds ~20ms to server startup once per boot.

## Measurables & Verification

- The `pnpm eval` gate "Chemistry & Ribbons Audit" verifies `/api/chemistry` and `/api/ribbons` respond in `< 100ms` and match `evaluateChemistryPairWithOracle` exactly.
- Unit tests in `core.test.ts`, `engine.test.ts`, and `api.test.ts` cover percentile polarity inversion (`defRtg`), continuity band merging, and route contracts.
