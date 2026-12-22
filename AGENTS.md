# Fulcrum Agent Guide

Project-specific building patterns and testing invariants derived from Fulcrum's OLAP, API, NL compiler, and UI review history. Keep new features and fixes aligned with every rule below.

## Workflow & Verification

- Run `pnpm check` (`build`, `typecheck`, `lint`, `test`, `eval` + `adr:check`) before committing or pushing.
- Build order is `core` -> `engine` -> `ingest` -> `api` -> `web` -> `eval` (`pnpm build`). Only `pnpm dev`, the Docker image and the emitted `dist/` need it: `pnpm test` (vitest alias of `@fulcrum/*` to package `src/`), `pnpm typecheck` (per-package `tsconfig.test.json`: `src` AND tests, `paths` to sibling `src`) and `pnpm eval` (`tsx --tsconfig tsconfig.test.json`) run from source (`ingest` has no `tsconfig.test.json` yet, so its `*.test.ts` files are not type-checked), so a fresh clone needs no build and a stale `dist/` can never make them test old code. Child processes spawned by tests (e.g. `seed-child.ts`) get `TSX_TSCONFIG_PATH` for the same reason.
- Test files are type-checked (`tsconfig.test.json`) but never emitted: `tsconfig.json` excludes `src/**/__tests__/**` so test helpers are not shipped in `dist/` or the Docker image. Add new test files under `src/__tests__/` (or `*.test.ts`).
- `pnpm eval` is hermetic: it seeds its own temp data dir (set `DATA_DIR` only to audit a specific directory, whose manifest must carry this build's `GENERATOR_VERSION`).
- Use `pnpm dev` for local development; it builds `@fulcrum/core` and `@fulcrum/engine` before starting the API and Vite dev server.
- Before changing a critical area, read its entry in `docs/ARCHITECTURE.md` (guarantees, code, ADRs, tests, gates) and the ADRs it lists.
- Track significant architectural changes in `docs/adr/` following `docs/adr/0000-template.md`, register them in `docs/adr/INDEX.md`, and name their critical areas in the `Areas` line and in the area map of `docs/ARCHITECTURE.md` (ADR-0030). When a record changes part of an earlier one, set the earlier `Status` to `Accepted (amended by ADR-XXXX)` in the file and the index, and correct the overtaken sentence where it stands (`pnpm adr:check` enforces sequential IDs, required sections, bidirectional index and area-map parity, status form, that named records exist, and that index and file statuses match).

## Building Patterns

1. **Dual-perspective stint flags & backward-compatible Parquet loading**
   - Store team-asymmetric context flags (`b2b`, `rest_adv`, `vs_top10_def`, `vs_top10_off`) separately per perspective: `context_flags` for offense and `defense_context_flags` for defense in `StintSchema` and `packages/engine/src/generator.ts`.
   - Keep newly added Parquet columns optional in Zod schemas and derive fallbacks in `FulcrumQueryRunner.create()` when loading legacy Parquet files lacking the column.

2. **AST filter column parity across queried tables**
   - Every field exposed in `RangeFilterNodeSchema` (`score_diff`, `period`, `duration_sec`, `possessions`) must exist on every table filtered via `compileFilterNodeToSql` (`stints` and materialized `events`) so arbitrary `AND`/`OR`/`NOT` filters work across `/api/query`, `/api/chemistry`, and `/api/ribbons`.

3. **DuckDB connection isolation**
   - Never share a single `DuckDBConnection` across `Promise.all` or overlapping HTTP requests.
   - Execute queries through `runQueryAll(instance, sql)` in `packages/engine/src/query-runner.ts`, opening a fresh connection per query and closing it in `finally`.

4. **Post-filter deterministic sampling**
   - Never apply DuckDB `USING SAMPLE` directly to a filtered `SELECT` (DuckDB can sample before the `WHERE` filter, starving rare cohorts).
   - Wrap each filtered cohort branch in a subquery using `ORDER BY hash(event_id) LIMIT N`.

5. **Cohort population symmetry**
   - In ON vs OFF splits (`withIds.length === 0 && withoutIds.length === 0`), aggregate **team** shots in both Cohort A and Cohort B so zone deltas and `Rim%` compare apples-to-apples.
   - Track `subject_attempts` separately in zone aggregations so player-level metrics (such as Outlier Fingerprint `shotShare`) remain accurate.

6. **Safe SQL compilation (no regex rewriting)**
   - Pass a validated `tableAlias` argument into `compileFilterNodeToSql` and `compileQueryAstToSql` instead of regex-prefixing generated SQL strings.
   - Use numeric index aliases (`n_${idx}_...`, `e_${idx}_...`) rather than interpolating entity IDs into unquoted SQL column aliases.

7. **Env var & payload normalization**
   - Normalize optional environment variables (`LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`) with `.trim() || undefined` — never rely on `??` alone because Docker Compose `${VAR:-}` passes empty strings (`""`).
   - Guard non-object JSON request bodies (`body !== null && typeof body === 'object'`) before using the `in` operator so malformed payloads return HTTP `400`, never `500`.

8. **NL regex boundaries**
   - Never use `\b` around non-word punctuation (`/`, `&`, `,`). Use `(?<![a-z0-9])...(?![a-z0-9])` boundaries in `packages/core/src/nl/compiler.ts` and ensure `normalizeText` preserves required delimiters (`,`, `&`, `/`).

9. **Race-free React queries**
   - Route every async fetch and multi-step NL compile through the `createRequestGuard()` instances owned by `createSessionController` (one for tab queries, a separate one for NL compiles so neither aborts the other) (`apps/web/src/lib/session-controller.ts`, built on `lib/request-guard.ts`). `guard.begin()` bumps a monotonic id, aborts the previous request and returns `{ signal, isCurrent, isStale, shouldReportError }`.
   - Check `req.isStale()` (superseded OR aborted) after every `await` before dispatching a result; settle `loading` only when `req.isCurrent()`; report errors only when `req.shouldReportError(err)` (never `AbortError`, never from a superseded request). Call `guard.abort()` on unmount (`useQuerySession` cleanup). Clear inactive tab results when the AST changes (`query/started` with `clearInactiveFor`).
   - Read the live tab, game and AST from the controller state, never from a closure captured before an `await`. Create the controller once (stable identity) so initial metadata hydration does not re-run on tab/game switches. Add new async flows to the controller and its tests rather than ad-hoc refs in components.

10. **Self-bootstrapping monorepo scripts**
    - Keep `pnpm dev` compiling workspace library dependencies (`@fulcrum/core`, `@fulcrum/engine`) before launching apps so fresh clones start cleanly.

11. **Atomic, manifest-gated dataset writes**
    - Never write Parquet directly to its final path. Write into a `.seed-<pid>-*` temp dir inside the data dir, `fsync`, rename into place, and write `MANIFEST.json` (sizes + sha256 + schema/generator versions) LAST.
    - Gate readiness on `hasParquetDataset` (valid manifest + matching sizes), never on `existsSync`. Seed only an empty directory (dot-entries ignored) under the `.seed.lock` exclusive lock; never overwrite a non-empty directory without `FORCE_RESEED=1`. Register `SIGTERM`/`SIGINT` handlers BEFORE any long boot work and thread an `AbortSignal` through it.

12. **Bound every untrusted dimension**
    - Schema limits live in `AST_LIMITS` (`query-ast.ts`): filter depth <= 8, <= 100 nodes, <= 30 ids per list. Limit checks must be iterative and run before Zod recurses; never add recursive validation of untrusted JSON.
    - Parse an AST exactly once (API edge). The engine receives a validated AST; it must not re-parse. Reject unknown roster ids and contradictory wowy lists with `400` at the edge.
    - Return Zod failures only via `summarizeZodIssues` (<= 10 `{path,message}`); never serialize `ZodError.issues`, `unionErrors` or raw LLM errors.
    - Run DuckDB work through `QueryGovernor.run` (deadline via `conn.interrupt()`, bounded concurrency + queue, timeout `504`, overload `503` + `Retry-After`); keep per-statement `runQueryAll` connections. Classify DuckDB parser/depth errors once, in `governor.ts`.
    - Cache keys use normalized, resolved inputs (sorted/de-duplicated id sets, resolved ribbon `gameId`) and caches are bounded by entries AND bytes.

13. **Key limiters on the matched route, never the raw URL**
    - Rate limit via `req.routeOptions.url` (post-normalization) in a hook registered AFTER `@fastify/cors`; exempt only the exact `/api/health` route; count unmatched requests. Never test `req.raw.url` / `req.url` prefixes for security decisions (`/%61pi/query` and absolute-form request lines defeat them).
    - Trust `X-Forwarded-For` only through the normalized `TRUST_PROXY` option; keep limiter maps size-bounded.

14. **Logical identities in SQL compilers**
    - An empty `AND` is `TRUE`; an empty `OR` is `FALSE`. Keep the compiler and the reference oracle in agreement and assert the identity with an independent domain test.

15. **Every displayed delta carries an interval (ADR-0019)**
    - Any A−B number shown to a user needs an SE, a 95% interval and a `distinguishable` flag in `QueryResult.deltaHalos`; the UI mutes (never hides) deltas that are "within noise".
    - Use game-clustered SEs for ratings (fall back to constant sigma below 8 games), stint-level ratio-estimator variances plus Wilson (clamped to `[0, 1]`) for proportions, and Benjamini-Hochberg across the displayed family. Never use binomial Wald on TS%/eFG%.
    - Gate visual emphasis (Delta Court vectors, zone colours, fingerprint extreme tiers) on a significance test or a sample floor, not on a fixed magnitude cutoff.

16. **No data is not zero**
    - A cohort with zero attempts/possessions has no value. Read the flag FIRST (`CohortMetrics.cohortEmpty` / `CohortMetrics.noData.{offense,defense,shots,zoneShots}`, `DeltaInference.noData`, `deltaCourt.zones[].noData`) and never render the number: render neutral/dashed or "n/a" (rule 26, `deltaView`). Never invent a fallback such as `defPoss = d.possessions || offPoss`.
    - Only some fields are truly `null` when there is no data: zone `withPps` / `withoutPps` / `ppsDelta` / `ppsDeltaShrunk` / `with(out)XPps` / `with(out)Efg` / `with(out)XEfg` / `luckDelta*`, per-metric `halos[x].expected` and `.luckDelta` (pace, `3PAr`, `Rim%`), `DeltaInference.df`, and the ribbon segment `defRtg` / `netRtg`. Everything else keeps its `number` type and carries a placeholder `0` (`CohortMetrics` rates and ratings, `deltaHalos[x].delta`, `z`, `se`).
    - The interval of an empty cohort is a placeholder too (e.g. a constant-sigma `+/-309` on a cohort NetRtg, `+/-438` on a delta NetRtg, `ciLow`/`ciHigh` symmetric around `0`): it states the prior, not a measurement. It is never shown, never counted as "within noise", and never fed to a chart; the types stay `number` (nulling them would be a breaking API change), so the `noData` flag is the contract.
    - Edges/zones with too little data are flagged (`lowSample`) and kept, not silently dropped.

17. **One population per metric, labelled in data**
    - Baseline, card and strip must read the same population; label it with `scope: 'subject' | 'team'` (`QueryResult.metricScopes`, `FingerprintMetricItem.scope`). Rim%/shot-diet is `team` in ON/OFF splits and `subject` in lineup splits; TS%/eFG%/3PAr are always `team`.
    - Compare a unit (pair, player) to the complement (`team without it`), never to a baseline that contains it. Leave the subject out of any league baseline they are ranked against.
    - Expected points ("luck") must not be built from the generator's true talent or include artifacts (turnovers expect 0; free throws use `fta x league prior`); filters on score state must raise a `warnings` entry.

18. **Single design-token source and one meaning per colour**
    - Define every colour and font stack once in `apps/web/src/lib/design-tokens.ts` (`TOKENS`), mirror it in the `:root` of `apps/web/src/styles/index.css`, and import `TOKENS` in components, charts, and `BroadcastExport.ts`. Never write raw hex literals in components or reintroduce retired hexes.
    - `cohortA`/`cohortB` mean cohort identity only; `divPos`/`divNeg`/`zero` mean signed deltas only; `ghost` means expected points only. Style metrics (pace, `3PAr`, `Rim%`) are never valence-coloured (`lib/metric-valence.ts`).
    - Never dim with `opacity` to express state; use outline, hatch, or a token with tested contrast. Colour is never the only cue: pair it with a sign, glyph, dash pattern, or text.

19. **No hover-only interaction**
    - Anything reachable by hover must also be reachable by keyboard focus and by tap: use `tabIndex`, `role`, Enter/Space handlers, `:focus-visible` rings, and an accessible text alternative (zone/pair table, `<title>`/`<desc>`).
    - Size SVG text in screen pixels with `fontUnits`/`useContainerWidth` (`lib/viewbox-text.ts`, minimum 12 px) instead of raw viewBox units, and cap numeric labels on narrow containers.
    - Show shot-mix and other proportion differences in `pp`, never as a bare `%` delta.

20. **Never silently default the NL subject, and make every parse visible**
    - `compileNaturalLanguageToAst` must return `ast: null` with `state: 'needs_input'` when no player is recognized or an alias is ambiguous; never fall back to a hard-coded or first-roster player, and never resolve a shared alias by array order.
    - Surface the categorical `state` (`clear` / `check_parse` / `needs_input`), unmatched words, assumptions, and defaults in the "Parsed as" panel. Do not reintroduce a numeric `confidence`. Neutral connectors and typo-near-misses must warn or ask, not guess.

21. **Route every AST change through one undoable entry point**
    - In `apps/web`, change the query only through the session's commit path (`ast/committed` in `lib/query-session.ts`, dispatched by `createSessionController`; undo/redo only via `stepHistory`; backed by `lib/ast-history.ts`), so NL submits, presets, chip edits, graph clicks, and URL loads are all undoable, regenerate the NL text via `astToNlText`, and show a toast describing automatic rewrites.
    - Keep `ast`, `tab`, and `game` in the URL via `lib/url-sync.ts`; a malformed `ast` param must show a notice and fall back to the default query.

22. **Module boundaries: runner modules & sport-agnostic core (ADR-0022)**
    - Keep `FulcrumQueryRunner` to lifecycle, cache and governor; put endpoint logic in `packages/engine/src/runner/{query,chemistry,ribbons}.ts`, SQL generation in `cohort-sql.ts` (`CohortSqlBuilder`), and resolve plugin/subject/team only via `resolveContext`. Throw `UnknownEntityError` (never a bare `Error`) for unknown ids; `classifyError` is its only HTTP mapping.
    - Use `ratingPer100` / `paceFromTotals` and `regulationDurationSec(plugin)` instead of re-deriving ratings or `2880`/`720`.
    - Put every NBA-specific name (flag phrasings, golden cases, zones, `rimFreq`-style metric vars) in `packages/core/src/nba/` or the `SportPlugin`; generic core reads it from the plugin (`sport-boundary.test.ts` enforces this).

23. **Web session state is a pure reducer; async lives in the controller (ADR-0023)**
    - All query/session state is one `SessionState` in `apps/web/src/lib/query-session.ts`. Add a transition as a `SessionAction` + reducer case + node test; do not add `useState`/refs for query state in components, and keep each user gesture a single dispatch so no half-applied state is ever rendered.
    - The reducer is pure (no fetches, timers, `window`, or `Date`); derived values belong in selectors (`selectActiveTabQuery`, `selectShareView`, ...). `history/step` must return the identical state object when there is nothing to undo/redo.
    - Fetching, abort, URL hydration order and the NL compile flow live in `lib/session-controller.ts` with an injected `SessionApi` (test races with deferred fakes). `hooks/useQuerySession.ts` only binds lifecycle (subscribe, unmount abort, address-bar sync, keyboard shortcut).
    - Every HTTP call goes through `request<T>()` in `apps/web/src/api/client.ts` (typed `ApiError` with `status`, `body`, `requestId`; `AbortError` propagates untouched); do not call `fetch` directly from components or the controller.

24. **Every limit fails fast, every wait is bounded, every cancel reaches DuckDB (ADR-0017/0018 amendments)**
    - Parse numeric env/options with one policy: blank/unset = default, anything else invalid or non-positive = startup error naming the variable (`resolvePositiveInt`, `parsePositiveInt`); never `?? default` on a bad value.
    - Bound every wait: queue wait (`MAX_QUEUE_WAIT_MS`), lock wait, health probes (cached `SELECT 1`). Pass the request's `AbortSignal` into `executeQuery`/`executeChemistryQuery`/`executeRibbonQuery`; `QueryGovernor.run` must interrupt every connection in scope however the request ends.
    - Identify lock owners by `{pid, host, nonce, token}` plus a heartbeat, never by pid/host alone (pid 1 and the hostname survive a container restart); take over stale locks atomically and release only a lock whose token is yours. Auto-wipe only when the seed marker is present AND the manifest is absent.
    - Never trust a hop count or `X-Forwarded-For` blindly: reject bare `TRUST_PROXY=true`, key limiters on `rateLimitKey` (IPv6 `/64`), and never log or echo caller-controlled free text (`sport`, query strings).

25. **Empty or concentrated cohorts are never inferred on, and luck is out of sample (ADR-0019 Amendment A)**
    - A delta whose cohort has no data (`CohortMetrics.noData` / `DeltaInference.noData`) is never `distinguishable`, never in the BH family, and warns; non-finite `z` means `p = 1`; the fingerprint never ranks an empty cohort (`emptyA` / `emptyB`). Placeholder `0`s (and placeholder intervals) keep their `number` type, so read the flags before treating them as values (rule 16 lists which fields are truly `null`).
    - Clustered delta SEs need `MIN_CLUSTER_GAMES` games in EACH cohort (else constant sigma), use Student `t` with `G - 1` df, and nothing is flagged below `MIN_GAMES_TO_FLAG` games. Cluster pace per paired offense/defense window, never per stint side.
    - Expected points / luck come only from information out of sample for the shot (cross-fitted, no fitted intercept, no generator truth); the generator's true talent may appear only in tests and `pnpm eval` to prove its absence. Statistical gates need a deterministic simulation with a known truth and a legacy-bug control that the simulation must still catch.

26. **One delta display decision, shared by screen and export**
    - Decide how an A-B delta is shown only through `deltaView` (`apps/web/src/lib/delta-display.ts`): a cohort with no possessions or shot attempts is `n/a` (no number, tone, glyph or interval), a non-`distinguishable` delta is muted, and the headline, hero KPIs, rows, export, fingerprint and chemistry read the same result. Wording of interval bands comes from `seMethod` in the data (`bandWording`), never a hard-coded "assumed-variance".
    - Mute with a dashed outline, hatch, or text label (`noise-muted`, `zoneLook`, `edgeView`), never opacity; `design-tokens.test.ts` scans components for `opacity`/`fill-opacity`.

27. **A constant measured elsewhere never raises a flag (ADR-0019 B1/B2)**
    - A number whose SE is a constant sigma (rating fallback, chemistry, fingerprint rating/pace) is tested only if the constant holds for the loaded data: synthetic, or a valid `CALIBRATION.json` for these exact stints and sport. Otherwise it keeps its interval, is marked `uncalibrated`, is never `distinguishable` and stays outside the BH family. A new consumer of a constant sigma takes the dataset's sigmas and honours this; screen and export read it through `deltaView` / `edgeView`. Missing, stale or damaged calibration fails closed.
28. **Data this build did not generate is validated, and real data is never replaced (ADR-0024)**
    - New sources implement `DatasetAdapter` in `packages/ingest`; publish only through `writeIngestedDataset` (ADR-0017 protocol, ingest marker, `MANIFEST.json` last). An interrupted ingest must never fall through to synthetic auto-seed.
    - Any column, id or invariant a query relies on gets a check in `packages/engine/src/dataset-validate.ts` plus a mutated-copy test; expected values come from a `ShotQualityModel` that never reads the shot's own fold.
29. **Performance and scale claims cite a measurement (ADR-0026)**
    - Any statement about latency, memory or "scales to N" in docs, ADRs or reviews must cite a number from `pnpm eval:scale` (`packages/eval/src/scale-bench.ts`, thresholds in `packages/eval/scale-thresholds.json`) with its hardware and load average; do not add scaling infrastructure (load modes, partitioning, a server engine) without a benchmark showing the bottleneck it removes.
30. **The public contract is generated, exports are honest, metrics labels are bounded (ADR-0027)**
    - Request schemas in `packages/api/src/openapi.ts` come from the Zod schemas the routes use (`request-schemas.ts`); result schemas are hand-maintained and must validate against real responses of every endpoint (`contract.test.ts`, `API Contract Audit` gate). A new route must appear in the spec or the coverage test fails.
    - Every exported delta row carries `se`, `ci95Low`, `ci95High`, `distinguishable`, `noData`; no-data cohorts/deltas are empty cells or null (never `0`), scopes and warnings travel with the rows, and Parquet is written only inside `runner.runGoverned`. Export is an expensive route: strict limiter bucket and a row cap.
    - Metrics `route` labels come from `req.routeOptions.url` intersected with the registered route set (`unmatched`/`static` otherwise); never label by raw URL, query string, id or any client text.
31. **Sport differences are plugin declarations (ADR-0025)**
    - Zones, shot event types, scoring unit, shot-diet groups, balance covariates, score-state flags, sigmas and NL period phrasings come from the `SportPlugin`; no such literal in generic core, `engine/src/runner/` or `sql-compiler.ts`. The reference oracle keeps its own literals.
    - Keep basketball generator rows and payloads unchanged when adding a sport, and run oracle parity plus random-AST tests for every sport.

32. **Cohorts follow the player's tenure, not their roster team (ADR-0028)**
    - `players.teamId` is the current team only; it is never evidence of which games a player played. Every query, chemistry, ribbon and shot predicate (ON and OFF) requires the analysed team AND its tenure games from `runner/tenure.ts`; the reference oracle derives tenure separately. A player may never be in both teams' lineups in one game (`player_two_teams`).
33. **A flag the dataset never records is unknown, not false (ADR-0029)**
    - A flag declared `requiresRecording` that appears on no stint makes every filter naming it match nothing, under `value: false` and `NOT` too, with a warning; it is dropped from balance covariates and not offered by `/api/meta`. Declare `requiresRecording` on any new flag that some sources cannot supply.

## Testing & Eval Discipline

1. **Break shared-assumption oracle blind spots**
   - When SQL and the TypeScript reference oracle share a domain convention, parity tests alone will not catch a mirrored bug. Pair oracle parity assertions with independent domain-invariant checks on raw data and computed outputs (e.g., Denver defensive stints vs BOS/OKC carry `vs_top10_def` while vs GSW do not, and `defPossessions > 0`).

2. **Matrix-test filters across all endpoints**
   - Test stint-level range filters (`duration_sec`, `possessions`) and asymmetric context flags (`b2b`, `vs_top10_def`) across `executeQuery`, `executeChemistryQuery`, `executeRibbonQuery`, and their HTTP routes.

3. **Assert exact cardinalities & realistic value bounds**
   - Check exact dot sample counts (`260` when eligible shots exceed `260`), `rimFreq`, `totalWithShots`/`totalWithoutShots` vs `zoneCounts`, and realistic bounds (`0 < shotShare < 0.5` for Cohort A and `0` for Cohort B in ON/OFF splits) instead of only checking `length > 0`.

4. **Test operational failure modes explicitly**
   - Cover overlapping concurrent queries (`Promise.all` across 12 mixed `query`/`chemistry`/`ribbons` calls), legacy Parquet files (`SELECT * EXCLUDE (defense_context_flags)`), empty/whitespace LLM config (`""`, `"   "`), malformed non-object JSON bodies, and NL clause permutations (`w/o A and w/ B`, `w/o A, w/ B`, `w/o A & B`).

5. **Promote bug classes into `pnpm eval`**
   - When fixing a systemic bug class, add permanent cases and assertions to `packages/eval/src/run-eval.ts` so future regressions fail `pnpm check`.
   - Every eval latency gate goes through `measureLatencyP95` (`packages/eval/src/latency.ts`): discarded warm-up, p95 over repeated samples, one bounded retry. Never gate on one sample's `max`. Functional tests (vitest) must not assert tight wall-clock bounds; use generous sanity bounds (seconds), because the real latency gate is `pnpm eval`, run serially. Prove a new latency gate still fails by slowing `runQueryAll` on a throwaway copy.
   - The NL gate requires EVERY golden case exact (`NL_EXPECTED_FAILURES` in `run-eval.ts` is the only exception list, empty by default and a reviewed change).
   - Mutation-check new gates on a throwaway copy outside the repo (e.g. `/tmp`): the constant, fold count, multiplicity correction or golden you protect must flip the gate to FAIL. Never mutate the working tree.
6. **Web testing without a DOM**
   - Keep `apps/web` logic in hook-free modules (`src/lib/query-session.ts`, `session-controller.ts`, `request-guard.ts`, `url-sync.ts`, `wowy-toggle.ts`) and test it in node; render presentational components with `react-dom/server` `renderToStaticMarkup` and validate SVG output with `@xmldom/xmldom`. Build fixtures via `apps/web/src/test/fixtures.ts` (real `@fulcrum/core` transforms), and add new async/abort flows to `createRequestGuard` rather than ad-hoc refs.

7. **Prove crash and abuse fixes with real reproductions**
   - Test seed integrity with real child processes (`SIGTERM`/`SIGKILL` mid-seed via `packages/engine/src/__tests__/fixtures/seed-child.ts`) and with `scripts/docker-smoke.sh` (hardened container, SIGTERM during seed).
   - For limiter/limit fixes, assert the original bypass spellings (`//api/x`, `/%61pi/x`, absolute-form), 100k-deep bodies, 11.5KB nested invalid bodies (response < 4KB, <= 10 issues) and 300 junk `gameId`s (one cache entry) in tests and in the `Integrity & Governance Audit` eval gate.

8. **The oracle compares raw totals**
   - `oracle-independence.test.ts` enforces by import graph that `reference-oracle.ts` and `oracle-helpers.ts` import no SQL compiler, runner module, DuckDB, cohort SQL builder or runtime value from the metric layer (only types from `@fulcrum/core`).
   - `evaluateQueryWithOracle` must stay independent of `buildCohortMetrics`: parity is asserted on `RawTeamTotals` (all 12 fields x cohort x side) against `QueryResult.rawTotals`, and the metric layer is cross-checked by a separate textbook reimplementation in tests (`oracle-helpers.ts`).
   - Keep the seeded random-AST property test (`generateRandomAsts`) and its eval gate green when adding filter fields or cohort semantics.

9. **Prove statistical claims by simulation**
   - New intervals, tests or gates need a deterministic simulation (`packages/core/src/nba/simulations.ts`): null false-alarm rate (random split of one cohort), power (a seeded KNOWN shift must be flagged at a minimum rate: `simulateKnownShiftDetection`; a null-only gate passes a never-flag or Bonferroni regression), and coverage (>= 93% for 95% intervals), asserted in unit tests and in `pnpm eval`.
   - Rating-SE constants (`RATING_SIGMA`, `X_RATING_SIGMA`, `X_NET_RATING_SIGMA`, `PACE_SIGMA_PER_SQRT_POSS`) are measured, not free: tests assert their LITERAL values and `simulateXRatingSeCalibration` checks them against generator stints (unit test + eval gate). Re-measure before changing one.
   - The synthetic dataset is pinned by a canonical content digest (`datasetContentDigest`, `GOLDEN_DATASET_DIGEST` in `packages/engine/src/content-digest.ts`; ADR-0010). A generator change must bump `GENERATOR_VERSION` and update the golden in the same commit.

10. **Contrast is a regression test, not a review comment**
   - `apps/web/src/lib/design-tokens.test.ts` must keep text tokens at least 4.5:1, graphical tokens and the low-sample hatch at least 3:1, cohort/delta pairs CVD-distinct (via `lib/contrast.ts`), CSS `:root` parity with `TOKENS`, and no raw hex literals in components. When adding or changing a colour, extend that test instead of eyeballing it.

11. **Test accessibility structure without a DOM**
   - For every new interactive chart or control, add a `renderToStaticMarkup` test asserting roles, `aria-pressed`/`aria-selected`, `tabindex`, and an accessible name; for SVG, parse with `@xmldom/xmldom` and assert effective font size (at least 12 px at a 340 px container), label caps, and `<title>`/`<desc>`.
   - Add NL cases that must not silently succeed (no subject, ambiguous alias, typo before subject, neutral connector) to `NL_TRANSPARENCY_CASES` so `pnpm eval` fails on regression.
