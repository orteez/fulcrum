# ADR-0024: Real-data Ingestion & External Dataset Validation

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering

## Context

All served data was synthetic. ADR-0017 classifies Parquet files without a manifest as `external` and served them trusted by file magic alone: nothing checked their columns, ids or lineups, and nothing could build them. Real play-by-play also has no `events.expected_value`.

## Decision

1. **`packages/ingest`** holds a `DatasetAdapter` interface parameterised by `SportPlugin` (teams, players, games, stints, events in the core schemas, Zod-checked), a stint builder (`packages/ingest/src/stint-builder.ts`), one reference adapter for a documented NBA CSV layout (`packages/ingest/src/adapters/nba-csv.ts`) and a fabricated fixture. No network access and no scraping.
2. **Attribution rules.** Lineups are constant per stint; each window yields one row per offensive side. Simultaneous substitutions apply as a net change. A free throw following substitutions at the same clock stays with the previous lineup when the shooter was on it. Possessions are counted where they end (turnover, make without and-one, made last free throw, miss not rebounded by the shooting team).
3. **Flags.** `playoffs` from game type; `b2b` / `rest_adv` from game dates; `clutch` / `garbage_time` from clock and margin at stint start (stints are cut at the 5:00 and 7:00 marks); `vs_top10_def` / `vs_top10_off` from season ratings over the ingested games, omitted when the league has no more than 10 teams.
4. **`ShotQualityModel`** fills expected values. The default, `league-zone-prior`, is the league make rate per zone cross-fitted by game fold and shrunk to a neutral prior. It never reads the shot's own fold (ADR-0019 rule 25).
5. **`pnpm ingest <adapter> <src> [--out DATA_DIR] [--force]`** follows ADR-0017: private `.seed-*` temp dir, `fsync`, validation of the temp dir, rename, `MANIFEST.json` last (`source: 'ingested'`, sport, adapter name and version, source digest, model), under the seed lock. The commit is bracketed by `.ingest-in-progress`, not the seed marker: a crash mid-commit boots as `ingest-interrupted` and is refused, so synthetic data never silently replaces real data.
6. **`validateExternalDataset`** (`packages/engine/src/dataset-validate.ts`) returns structured issues: columns, NULLs, duplicate and unsafe ids, orphans, lineup size, overlapping stints (error above 50% of the shorter stint, warning above 25%), events inconsistent with or outside their stint, negative or non-finite numbers, dates, unknown flags and zones, and a Zod sample. `ensureDataset` refuses an `external` dataset with errors unless `EXTERNAL_DATASET_UNSAFE_SKIP_VALIDATION=1`; warnings reach `/api/health?detail=1`. An `ingested` dataset is re-verified by size and sha256 at boot.
7. **No hot reload.** The runner materialises tables and caches results in memory (ADR-0016), so data and cache stay consistent until restart. Restart the server after ingesting.

## Consequences

### Positive
- Real data has a checked path in, with provenance, and a bad external dataset fails at boot with a list of reasons instead of serving wrong numbers.

### Trade-offs (limits)
- The reference layout is not any vendor's feed; a real feed needs its own adapter. There are no foul rows, so technical and flagrant free throws that retain possession count a possession, and a foul drawn at the same clock just after a substitution can be credited to the previous lineup.
- Rest flags see only games present in the source; a partial season under-reports `b2b`.
- `vs_top10_*` is in-sample: a game contributes to the rating that flags it.
- The default shot model has no shooter talent or context, so both appear as "luck". Intervals and reliability constants in ADR-0019 were calibrated on synthetic data and have not been re-calibrated on real data.
- A player carries one `teamId`; trades surface as `lineup_team_mismatch` warnings and the player is analysed on that one team. (Superseded for cohorts by ADR-0028: each team's games are restricted to the player's tenure.)
- The whole source is held in memory and inserted row batches; very large multi-season inputs are untested.
- ~~Engine boot-time league baselines and the fingerprint still assume NBA zone ids.~~ (Corrected, see the amendment.)
- Overlap below 25% is tolerated (clock rounding, and the synthetic generator's own stints overlap by up to 20%).
- The container image does not ship the ingest CLI; ingest on a host and mount the data directory.

## Amendment (2026-12-21)

- The limit about NBA zone ids was stale: since ADR-0025 the baselines and fingerprint build their zone columns from the plugin's `zoneGroups` and shot event types (`runner/baseline-loader.ts`).
- ADR-0029: ingest settles zones by the recorded shot value, emits `home`, and copies schedule flags onto shot events; the validator adds `shot_value_zone_mismatch` and `event_flags_mismatch` warnings. Re-ingest older datasets to get these.
- Remaining limit: league baselines and zone priors pool every season in the dataset (results warn).

## Measurables & Verification

- `packages/ingest/src/__tests__/stint-builder.test.ts`: period-start, simultaneous and dead-ball substitutions, possession counting, overtime, flags.
- `packages/ingest/src/__tests__/ingest.test.ts`: box-score totals, manifest and boot, out-of-sample shot values, one mutation per validator code, and real `SIGKILL` before and during the commit.
- `pnpm eval` gate "Real-data Ingestion Audit" (`packages/eval/src/gates/ingest.ts`): 24 oracle raw-total cases on the ingested fixture and rejection of damaged copies.

## Amendment A (2026-12-21): what "luck" may be called

The default `league-zone-prior` model ignores the shooter, so actual minus expected on ingested data contains shooting talent, and nothing in a result said so.

- `ShotQualityModel.shooterTalent` declares whether a model knows the shooter; the manifest's `shotQualityModel` records it. The basis comes from that record, not from the source name: declared true is `shooter_adjusted`; declared false, or a manifest naming `league-zone-prior` without the field, is `league_average`; any other undeclared name, or no model at all on non-synthetic data (an `external` dataset), is `unknown`. Only a synthetic manifest without a model means the generator's cross-fitted shooter-zone-context model.
- Only `shooter_adjusted` is labelled "luck". Otherwise results carry a warning, and the split card, fingerprint, Delta Court inspector, broadcast export and export warnings say "shooting above league expectation" (or "above expectation" when unknown). API field names (`luckOffDelta`, `luck*`) are unchanged.
- The calibration limit noted under Trade-offs is addressed by ADR-0019 Amendment B (`pnpm calibrate`).

