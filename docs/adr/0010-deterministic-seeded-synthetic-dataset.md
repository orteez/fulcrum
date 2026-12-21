# ADR-0010: Deterministic Seeded Synthetic Dataset

- **Status:** Accepted
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering

## Context

Fulcrum must run end-to-end with zero external data feeds or licensed play-by-play: a fresh clone, a CI job, and a self-hosted container all need the same data. Its correctness gates (oracle parity, latency budgets, exact cardinality assertions) also require identical datasets across runs. And to prove the analytics surface real effects, the data must contain known teammate interactions and shooting luck to recover.

## Decision

Generate the dataset in `packages/engine/src/generator.ts` from a fixed roster (`roster-data.ts`: 4 teams — DEN, BOS, GSW, OKC — and 24 players with simulation profiles) using a seeded **Mulberry32** PRNG.

- **Determinism:** `generateNbaDataset({ games = 168, seed = 20260421 })` produces byte-identical stints and events for the same inputs. New generator features must not add or reorder RNG calls on existing code paths (ADR-0007 added `defense_context_flags` this way).
- **Season structure:** round-robin home/away scheduling; the last ~22% of games are playoffs; 4 periods × 9 two-sided stint segments per game (~12k stints, ~27k shot events). Clutch and garbage-time flags are derived from period, clock, and score margin; rest advantage follows from the two teams' back-to-back draws; top-10 offense/defense flags come from fixed team tiers.
- **Planted causal effects:** `applyTeammateShotDietModifiers` shifts shot-zone weights and make probabilities for specific pairings (e.g., Jokic's rim frequency with Murray), and per-player `luckBias` separates actual from expected make probability. These are the ground truth that WOWY deltas and luck deltas (ADR-0009) are expected to recover.
- **Storage:** `writeDatasetToParquet` writes ZSTD Parquet (`teams`, `players`, `stints`, `events`) through DuckDB. `pnpm seed` writes to `./data` (or `DATA_DIR`), and the API auto-seeds when the data directory is empty (ADR-0004).
- **Real data path:** real feeds must be ingested into the same `Stint` / `SportEvent` schemas (ADR-0001). Nothing downstream of Parquet may depend on generator internals.

## Consequences

### Positive
- Every environment, test, and eval run sees the same numbers, so exact-value assertions and oracle parity are stable.
- Planted effects make the analytics falsifiable: a regression that hides a known chemistry effect shows up as a visible change.
- No licensing, API keys, or network access needed to develop or self-host.

### Trade-offs
- Synthetic numbers are plausible, not real; the UI and README must not present them as actual NBA statistics.
- Changing the seed, game count, or RNG call order changes every downstream value; such changes need test expectation updates and a note in the commit.
- A 4-team league limits opponent-tier variety (e.g., top-10 flags are team-level constants).

## Measurables & Verification

- `pnpm eval` scorecard reports a fixed dataset size (`12,096 stints | 26,735 events | 2025-10-22..2026-06-10`); a change in these numbers signals a generator change.
- `engine.test.ts` generates with an explicit `seed: 20260421` and asserts domain invariants (e.g., Denver defensive stints vs BOS/OKC carry `vs_top10_def`, vs GSW do not).
- The `pnpm eval` "Oracle Accuracy Audit" gate runs against the generated Parquet files.
