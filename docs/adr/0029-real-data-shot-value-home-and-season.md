# ADR-0029: Real Data: Recorded Shot Value, Home/Away and Season Filter

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering
- **Areas:** query-contract, cohort-engine, real-data

## Context

Three gaps only show on real NBA data. Zones came from coordinates alone, so a made three logged at 23.7 ft counted as mid-range while the box score counted a three. Ingest knew `home_team_id` and dropped it. Stints carried `season` but no query could select one, and league baselines pooled seasons silently. Ingest also added schedule flags (`playoffs`, `b2b`, `rest_adv`, `vs_top10_*`) to stints only, so a shot chart filtered on one of them was empty.

## Decision

1. **The recorded value wins.** `SportPlugin.classifyZone(x, y, isThree?)`: when the recorded value contradicts the coordinate zone, the shot moves to a corner or above-the-break three, or to mid-range. Coordinates are stored unchanged. Ingest passes the value and warns with the number of shots moved. For data ingest did not build, the validator reports `shot_value_zone_mismatch` (event types and their values are the plugin's `shotValueTypes`) and `event_flags_mismatch`. Both are warnings: the dataset still serves and nothing is rewritten.
2. **`home` context flag**, per perspective (`context_flags` for the offense, `defense_context_flags` for the defense), with NL phrasings, chips and a balance covariate. Shot events copy their stint's offense flags, all schedule flags included.
3. **Unrecorded is not false.** A flag declared `requiresRecording` that appears on no stint of the dataset makes any filter naming it match nothing, under `value: false` and `not` too, with a warning naming it. The balance covariate is dropped and `/api/meta` does not offer the flag. The synthetic NBA generator has no home flag; its rows and golden digest are unchanged.
4. **Season filter** is an additive filter node, `{ type: 'season', seasons: [...] }` (ADR-0008: `version` stays 1), composable under AND/OR/NOT. The SQL compiler and the reference oracle implement it separately. NL understands consecutive-year labels (`2025-26`, `excluding 2024-25`), not relative ones (`last season`, which is reported as not understood).
5. **Pooled baselines are labelled.** With more than one season in the dataset, every query result warns that league percentiles and zone priors pool all of them. They are not re-scoped per query.

## Consequences

### Positive
- Zone charts, rim/three shares and the box score agree on real feeds; home/road and season splits are queryable and checked against the oracle.

### Trade-offs
- A wrong recorded value now moves a shot (a mis-keyed three at the rim becomes a corner or arc three). The ingest warning gives the count, not each shot.
- Datasets ingested before this change have no `home` flag, coordinate-only zones and unflagged shot events until re-ingested. Boot re-verifies their checksums, not their contents, so nothing warns about the zones or events.
- "Recorded" is judged over the whole dataset: a source where only some games carry `home` reads the rest as road games.
- Neutral-site games count as home for the listed home team.
- Season labels in other spellings can be filtered through the AST but not typed in NL.

## Measurables & Verification

- `packages/engine/src/__tests__/coverage.test.ts`: oracle raw-total parity on 60 random ASTs over a two-season home/away dataset and the plain one; season and home partitions add up; chemistry, ribbons and shots filtered; unrecorded flag matches nothing under both polarities.
- `packages/core/src/__tests__/real-data-filters.test.ts`: zone settling, URL codec, chips, season NL edge cases; 5 golden NL cases in `pnpm eval`.
- `packages/ingest/src/__tests__/ingest.test.ts`: per-perspective flags on stints and shots, zones against recorded points, mutated copies for both validator codes.
- `pnpm eval` gate "Real-data Ingestion Audit": home and season oracle cases, zone/value agreement.
