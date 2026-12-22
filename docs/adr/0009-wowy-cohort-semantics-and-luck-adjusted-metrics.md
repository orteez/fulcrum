# ADR-0009: WOWY Cohort Semantics, Luck-Adjusted Metrics & Confidence Halos

- **Status:** Accepted (amended by ADR-0019, ADR-0028)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** cohort-engine, statistics

## Context

With/without-you (WOWY) splits are easy to misread. Two failure modes dominate public lineup analysis: comparing cohorts drawn from different populations (so the delta measures the population, not the teammate), and treating small-sample shooting variance as a real effect. Fulcrum needs a fixed, documented definition of both cohorts and a built-in way to separate shot-making luck from process.

## Decision

**Complementary cohorts within the subject's minutes.** `compileQueryAstToSql` in `packages/engine/src/sql-compiler.ts` always builds a Cohort A and a Cohort B for offense stints, defense stints, and shot events:

| `wowy` input | Cohort A | Cohort B |
| --- | --- | --- |
| no with / no without | subject ON (team's stints) | subject OFF (same team) |
| `withIds` only | subject ON with all `withIds` | subject ON without all `withIds` |
| `withoutIds` only | subject ON with none of `withoutIds` | subject ON with any of `withoutIds` |
| both | subject ON, with all, without any | all other subject-ON minutes |

Lineup splits compare the subject's own shots in both cohorts. The plain ON/OFF split compares team shots in both cohorts (see ADR-0007). The `ast.filter` tree applies identically to both cohorts, and `minPossessions` gates both.

**Expected-value companions for every rating.** Each stint and shot event carries `expected_points` / `expected_value` (shot-zone make probability × shot value). `buildCohortMetrics` in `packages/core/src/transforms/split-card.ts` reports `xOffRtg`, `xDefRtg`, `xNetRtg`, `xTsPct`, and `xEfgPct` next to the actual values, plus `luckOffDelta` and `luckNetDelta` (actual − expected). The Delta Court reports per-zone `luckDeltaWith` / `luckDeltaWithout` (actual PPS − expected PPS).

**Confidence halos and reliability tiers.** `computeConfidenceHalo` attaches a 95% interval to each metric: ratings use σ ≈ 112 pts/100 per possession (net rating √2 × 112 ≈ 158) with √N decay; proportions use the binomial 1.96·√(p(1−p)/n) with p clamped to [0.05, 0.95]; pace uses a games-equivalent decay. `classifyReliability` labels samples `high` (≥ 350 possessions), `moderate` (≥ 120), or `noisy`.

## Consequences

### Positive
- Each split answers one well-defined question, and the UI labels (`w/ X`, `w/o X`, `Other <subject> min`) say which.
- Users see when a NetRtg swing is mostly shot-making variance (large luck delta, wide halo) rather than a lineup effect.

### Trade-offs
- The variance constants are league-wide approximations, not per-player estimates; halos are guidance, not formal hypothesis tests.
- Cohort B in the "both" case mixes several lineup states. This is deliberate (it is the complement), but it is not a clean single counterfactual.

## Measurables & Verification

- `pnpm eval` gate "Oracle Accuracy Audit": the SQL's raw cohort totals (possessions, points, expected points, shot counts, per side) match the TypeScript oracle's `RawTeamTotals` (tolerance `1e-6`, ADR-0019). `offRtg`, `defRtg`, `xOffRtg`, `tsPct` and `rimFreq` are then derived once by `buildCohortMetrics` from those totals and checked against a textbook reimplementation in tests, not against the oracle.
- `engine.test.ts` asserts ON/OFF zone-count totals equal the oracle's exactly, `rimFreq` parity, and `0 < shotShare < 0.5` for Cohort A (`0` for Cohort B).
- `core.test.ts` covers Delta Court shift vectors and Confidence Halo computation.

## Amended by ADR-0019

[ADR-0019](./0019-statistical-inference-and-uncertainty.md) supersedes the "Confidence halos and reliability tiers" paragraph above: A-B deltas now carry game-clustered SEs, Wilson/empirical intervals and Benjamini-Hochberg flags; reliability tiers use the NetRtg delta SE; expected points are calibrated (no turnover artifact, FT prior) and, per ADR-0019 Amendment A4, estimated out of sample (cross-fitted shooter-zone-context model, no fitted intercept, generator version 1.2.0) and `xEfgPct` uses `expectedPoints - fta * 0.80`; and the oracle compares raw totals instead of importing `buildCohortMetrics`. The cohort split in the table above is unchanged.

## Amended by ADR-0028

"Subject ON" and "subject OFF" above are both restricted to the analysed team and to the games of the subject's tenure with it ([ADR-0028](./0028-player-team-season-identity.md)), in SQL, shot events and the oracle.
