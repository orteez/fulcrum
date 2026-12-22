# ADR-0010: Deterministic Seeded Synthetic Dataset

- **Status:** Accepted (amended by ADR-0017, ADR-0019, ADR-0024)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** dataset-lifecycle

> **Amendments:** writes are atomic and manifest-gated, and auto-seed only fills an empty or interrupted directory (ADR-0017); expected values are cross-fitted and the generator version is 1.2.0 (ADR-0019); real feeds now have an ingest path (ADR-0024).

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

## Amendment (2026-12-21): content golden, and how to regenerate it intentionally

A mutation review showed that changing `XPTS_FOLDS` from 12 to 3 in `packages/engine/src/generator.ts` rewrote every `expected_value` yet passed every test and gate: manifest checksums only prove a file matches its own manifest, and oracle parity only proves SQL equals the reference over whatever was generated. The dataset is now pinned by content.

- `datasetContentDigest` (`packages/engine/src/content-digest.ts`) is a sha256 over a canonical serialization of all stints and events (rows sorted by primary key, keys sorted, integers verbatim, every other number rounded to 1e-9 so harmless last-bit libm differences do not flip it, while `expected_value` / `expected_points` and any RNG-order change do).
- `GOLDEN_DATASET_DIGEST` (for `generateNbaDataset({ games: 168, seed: 20260421 })`) is asserted by `packages/engine/src/__tests__/dataset-golden.test.ts` and by the `pnpm eval` "Dataset Content Golden" gate, which also verifies that the evaluated data directory's `MANIFEST.json` was written by this build's `GENERATOR_VERSION`. `pnpm eval` seeds its own temp directory unless `DATA_DIR` is set, so a stale local `./data` cannot change an eval result.
- **Regenerating the golden on purpose** (new generator feature, RNG call order, `XPTS_FOLDS`, roster edit): (1) bump `GENERATOR_VERSION` in `packages/engine/src/dataset.ts`; (2) run `pnpm vitest run packages/engine/src/__tests__/dataset-golden.test.ts`, whose failure message prints the new digest; (3) update `GOLDEN_DATASET_DIGEST` and `GOLDEN_DATASET_GENERATOR_VERSION` together in `content-digest.ts`; (4) update the dataset-size numbers above if they moved; (5) say why in the commit. The test also fails if the version was bumped without the golden (or the reverse).
- Mutation check: `XPTS_FOLDS = 3` changes the digest (`bcfc59f5...` vs `2d6519ca...`) and fails both the test and the eval gate.

## Amendment (2026-12-21): provenance is visible, not just documented

The "must not present them as actual NBA statistics" trade-off had no mechanism: the app showed real player and team names with no label. Now `/api/meta` returns `dataSource` (`synthetic` | `external` | `ingested`, from the boot-time dataset check), the web header and the SVG/PNG broadcast card print it as text (`apps/web/src/lib/data-source.ts`), and every CSV/JSON/Parquet export carries it (ADR-0027). The fingerprint caveat names the same source instead of always saying "synthetic league", says "not ranked" when no other player qualifies (items carry `unranked`) and warns below 5 peers. Example presets are served only when every player they name is on the loaded roster; with none, the web runs no query and asks the user to choose a player.

Verified by `packages/eval/src/data-source.test.ts` (all three sources through the real API), `apps/web/src/components/data-source.test.tsx` and the `pnpm eval` "Real-data Ingestion Audit" gate.
