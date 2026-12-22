# ADR-0024: Real-data Ingestion & External Dataset Validation

- **Status:** Accepted (amended by ADR-0028, ADR-0029)
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering
- **Areas:** real-data

## Context

All served data was synthetic. ADR-0017 classifies Parquet files without a manifest as `external` and served them trusted by file magic alone: nothing checked their columns, ids or lineups, and nothing could build them. Real play-by-play also has no `events.expected_value`.

## Decision

1. **`packages/ingest`** holds a `DatasetAdapter` interface parameterised by `SportPlugin` (teams, players, games, stints, events in the core schemas, Zod-checked), a stint builder (`packages/ingest/src/stint-builder.ts`), a reference adapter for a documented NBA CSV layout (`packages/ingest/src/adapters/nba-csv.ts`), an adapter for a published NBA feed (`nba-live`, Amendment B) and a fabricated fixture. No network access and no scraping.
2. **Attribution rules.** Lineups are constant per stint; each window yields one row per offensive side. Simultaneous substitutions apply as a net change. A free throw following substitutions at the same clock stays with the previous lineup when the shooter was on it. Possessions are counted where they end (turnover, make without and-one, made last free throw, miss not rebounded by the shooting team).
3. **Flags.** `home` from `home_team_id` (ADR-0029); `playoffs` from game type; `b2b` / `rest_adv` from game dates; `clutch` / `garbage_time` from clock and margin at stint start (stints are cut at the 5:00 and 7:00 marks); `vs_top10_def` / `vs_top10_off` from season ratings over the ingested games, omitted when the league has no more than 10 teams.
4. **`ShotQualityModel`** fills expected values. The default, `league-zone-prior`, is the league make rate per zone cross-fitted by game fold and shrunk to a neutral prior. It never reads the shot's own fold (ADR-0019 Amendment A, `AGENTS.md` rule 25).
5. **`pnpm ingest <adapter> <src> [--out DATA_DIR] [--force]`** follows ADR-0017: private `.seed-*` temp dir, `fsync`, validation of the temp dir, rename, `MANIFEST.json` last (`source: 'ingested'`, sport, adapter name and version, source digest, model), under the seed lock. The commit is bracketed by `.ingest-in-progress`, not the seed marker: a crash mid-commit boots as `ingest-interrupted` and is refused, so synthetic data never silently replaces real data.
6. **`validateExternalDataset`** (`packages/engine/src/dataset-validate.ts`) returns structured issues: columns, NULLs, duplicate and unsafe ids, orphans, lineup size, overlapping stints (error above 50% of the shorter stint, warning above 25%), events inconsistent with or outside their stint, negative or non-finite numbers, dates, unknown flags and zones, and a Zod sample. `ensureDataset` refuses an `external` dataset with errors unless `EXTERNAL_DATASET_UNSAFE_SKIP_VALIDATION=1`; warnings reach `/api/health?detail=1`. An `ingested` dataset is re-verified by size and sha256 at boot.
7. **No hot reload.** The runner materialises tables and caches results in memory (ADR-0016), so data and cache stay consistent until restart. Restart the server after ingesting.

## Consequences

### Positive
- Real data has a checked path in, with provenance, and a bad external dataset fails at boot with a list of reasons instead of serving wrong numbers.

### Trade-offs (limits)
- The reference layout is not any vendor's feed; a feed other than the one `nba-live` reads needs its own adapter. In the reference layout there are no foul rows, so technical and flagrant free throws that retain possession count a possession, and a foul drawn at the same clock just after a substitution can be credited to the previous lineup.
- Rest flags see only games present in the source; a partial season under-reports `b2b`.
- `vs_top10_*` is in-sample: a game contributes to the rating that flags it.
- The default shot model has no shooter talent or context, so both appear as "luck". The constant sigmas in ADR-0019 were measured on synthetic data: until `pnpm calibrate` has measured a dataset, numbers resting on them are shown but never flagged (ADR-0019 B1, B2).
- A player carries one `teamId`, their current team. Cohorts are restricted to the tenure inferred from appearances (ADR-0028), so games between two teams' appearances are dropped, a previous team cannot be selected, and trades still surface as `lineup_team_mismatch` warnings.
- `home` counts as recorded for the whole dataset if any game has it, and neutral-site games count for the listed home team (ADR-0029).
- The whole source is held in memory and inserted row batches; very large multi-season inputs are untested.
- League baselines and zone priors pool every season in the dataset (results warn).
- Overlap below 25% is tolerated (clock rounding, and the synthetic generator's own stints overlap by up to 20%).
- The container image does not ship the ingest CLI; ingest on a host and mount the data directory. (The calibration CLI is part of the engine, so the image has it.)

## Amendment (2026-12-21)

- An earlier limit saying baselines and the fingerprint assume NBA zone ids was stale: since ADR-0025 they build zone columns from the plugin's `zoneGroups` and shot event types (`packages/engine/src/runner/baseline-loader.ts`).
- ADR-0029: ingest settles zones by the recorded shot value, emits `home`, and copies schedule flags onto shot events; the validator adds `shot_value_zone_mismatch` and `event_flags_mismatch` warnings. Re-ingest older datasets to get these.
- ADR-0028: the validator adds a `player_two_teams` error.

## Measurables & Verification

- `packages/ingest/src/__tests__/stint-builder.test.ts`: period-start, simultaneous and dead-ball substitutions, possession counting, overtime, flags.
- `packages/ingest/src/__tests__/ingest.test.ts`: box-score totals, manifest and boot, out-of-sample shot values, one mutation per validator code, and real `SIGKILL` before and during the commit.
- `pnpm eval` gate "Real-data Ingestion Audit" (`packages/eval/src/gates/ingest.ts`): 36 oracle raw-total cases on the ingested fixture and rejection of damaged copies.

## Amendment A (2026-12-21): what "luck" may be called

The default `league-zone-prior` model ignores the shooter, so actual minus expected on ingested data contains shooting talent, and nothing in a result said so.

- `ShotQualityModel.shooterTalent` declares whether a model knows the shooter; the manifest's `shotQualityModel` records it. The basis comes from that record, not from the source name: declared true is `shooter_adjusted`; declared false, or a manifest naming `league-zone-prior` without the field, is `league_average`; any other undeclared name, or no model at all on non-synthetic data (an `external` dataset), is `unknown`. Only a synthetic manifest without a model means the generator's cross-fitted shooter-zone-context model.
- Only `shooter_adjusted` is labelled "luck". Otherwise results carry a warning, and the split card, fingerprint, Delta Court inspector, broadcast export and export warnings say "shooting above league expectation" (or "above expectation" when unknown). API field names (`luckOffDelta`, `luck*`) are unchanged.
- The calibration limit noted under Trade-offs is addressed by ADR-0019 Amendment B (`pnpm calibrate`).


## Amendment B (2026-12-21): an adapter for the NBA live feed

The only adapter read a documented layout that no publisher ships. `nba-live` (`packages/ingest/src/adapters/nba-live.ts`) reads `cdnnba_*.csv` plus `shotdetail_*.csv` in the layout of github.com/shufinskiy/nba_data. It reads local files only; no data is committed (tests fabricate their feed).

- **Inferred lineups.** The feed has no period-start lineups: a player started unless their first sign in the period is being substituted in; one with no sign carries over. Technical fouls and free throws are not signs.
- **Attribution.** A team turnover is given to a player on the floor (totals are per lineup, and only shots become events). The feed's `heave` rows, which name no player, are not field-goal attempts.
- **Rejection.** A game the stint builder rejects is skipped with a warning and still counts for rest days; more than 5% rejected fails the ingest. Each built game is compared with the feed's final score and mismatches warn.
- **Measured** on 2025-26 (2026-12-21): 1283 of 1290 games, 87690 stints, 228134 shots, no score mismatches; about 75 s wall clock and 1.6 GB peak memory on a developer workstation.
- **Limits.** No positions or jersey numbers. An inferred lineup can be wrong when a player plays a whole stretch without a row, and the score check cannot detect it.
