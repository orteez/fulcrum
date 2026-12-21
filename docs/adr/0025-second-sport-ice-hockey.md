# ADR-0025: A Second Sport (Ice Hockey) Behind the SportPlugin Boundary

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering

## Context

ADR-0001 and ADR-0022 claim a sport-agnostic core, but only one sport existed, so the claim was untested. Basketball was still hard-wired into the shot-diet SQL (`shot_zone = 'rim'`), the balance covariates, the shot event types, the scoring unit behind TS% / eFG%, the constant-sigma fallbacks, NL period parsing and the random-AST property test.

## Decision

Add ice hockey (5 skaters + goalie, three 20-minute periods plus sudden-death overtime, fictional teams and players) and move each leak it hit behind a `SportPlugin` declaration.

- **Sport module** `packages/core/src/hockey/`: plugin, roster, NL context and period rules, golden NL cases. Registered like `packages/core/src/nba/`.
- **New plugin declarations:** `shotEventTypes`, `scoringUnit` (basketball 2, hockey 1), `keyZone`, `zoneGroups` (fingerprint shot-diet columns), `balanceCovariates`, `scoreStateFlags`, `ratingSigmas`, `nlPeriodRules`, `fuzz`. NBA values reproduce the previous behaviour.
- **Canonical schemas unchanged** apart from one new `event_type`, `shot`. Hockey maps points to goals, `fga`/`fgm` to shot attempts/goals, `tov` to giveaways, `expected_value` to cross-fitted xG; 3-point and free-throw columns are 0. A possession is one attacking-zone possession.
- **Additive payload:** `CohortMetrics.keyZoneShare`. `rimFreq` remains and carries the same value (for hockey: the inner-slot share).
- **Data:** `packages/engine/src/hockey-generator.ts` (own seed, 60 games) writes through `packages/engine/src/parquet-writer.ts`, shared with the NBA generator, and records `sport: "hockey"` in `MANIFEST.json`. `SPORT=hockey pnpm seed` creates it. NBA rows are unchanged.
- **Sport resolution:** the engine takes the sport from the manifest, else the teams; an AST naming another sport is an `UnknownEntityError` (`400`).
- **Web:** a sport without a half court shows "Zone map not available" and the zone table.
- **Oracle:** `packages/engine/src/reference-oracle.ts` keeps its own literals for shot event types and key zones.

## Consequences

### Positive
- The boundary test now covers every plugin plus the engine `runner/` modules and SQL compiler.
- Query, chemistry, ribbons, meta and NL run on a hockey data directory with the same SQL and oracle.

### Trade-offs
- **Not end to end in the web UI.** The web client defaults to `sport=nba`. The API still defaults `/api/meta` and NL to `nba` (pass `sport=hockey`), accepts a meta/NL sport that differs from the dataset's, and has no hockey presets. It should default to `runner.sport` and reject mismatches.
- `AUTO_SEED` always seeds basketball, the seed step does not notice that an existing basketball-default request found another sport's data, and `DatasetManifest` does not yet type `sport`.
- **Still basketball-only:** the basketball generator and simulations, court drawing (including the broadcast export, which draws basketball markings), split-card and export labels (Rim%, 3PAr, TS%), fingerprint base labels, web NL text regeneration (`apps/web/src/lib/ast-text.ts`, `apps/web/src/lib/nl-view.ts`), API presets.
- Hockey `ratingSigmas` were measured on the synthetic data; the constant-sigma fallback and the hockey intervals have no dedicated simulation (coverage is proven for basketball only). Sample floors (zone attempts, pair possessions, fingerprint possessions, reliability tiers on possession counts) keep their basketball values.
- No power plays or short-handed play; overtime is 5 on 5. Synthetic numbers are not real hockey statistics.
- Core transforms called without a plugin fall back to the default sport's declarations.

## Measurables & Verification

- `packages/core/src/__tests__/sport-boundary.test.ts`: all plugins' contract, hockey golden NL cases, no sport vocabulary in generic core or engine endpoint/SQL code.
- `packages/engine/src/__tests__/hockey.test.ts`: determinism, manifest, domain invariants, raw-total oracle parity on 100 random ASTs, filters across query / chemistry / ribbons, sport mismatch.
- `packages/api/src/__tests__/hockey.test.ts`: the API booted on a hockey dataset.
- `pnpm eval`: "Second Sport (hockey) Audit" (`packages/eval/src/gates/second-sport.ts`).
