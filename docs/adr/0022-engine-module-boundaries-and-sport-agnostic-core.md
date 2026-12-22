# ADR-0022: Engine Module Boundaries & Sport-Agnostic Core

- **Status:** Accepted (amended by ADR-0025)
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering
- **Areas:** cohort-engine, sport-boundary

> **Amendment (ADR-0025):** adding ice hockey settled two of the trade-offs below: balance covariates and period phrasings are now declared by the sport plugin.

## Context

Two structural problems had accumulated while the behaviour-focused ADRs (0007, 0016-0019) landed:

- `packages/engine/src/query-runner.ts` had grown to ~1,300 lines. One class held dataset loading, league baselines, the three endpoint computations (`query`, `chemistry`, `ribbons`), SQL string assembly, caching and governance. The subject / team / plugin resolution, the "rating" (`pts / poss * 100`) and "pace" formulas, and the `Unknown ...` errors were each copy-pasted two or three times, so a fix in one endpoint could silently miss another.
- `@fulcrum/core` is documented as sport-agnostic (ADR-0001), but the generic code paths still named the NBA: context-flag regexes inside the NL compiler, a `"sport": "nba"` literal in the LLM prompt, `rimFreq` in the generic custom-metric whitelist, `2880` / `720` game-length literals in the metric layer and engine, the NBA plugin as a hard-wired import of the plugin registry and of the inference simulations, the golden NL cases exported from the generic `nl/` folder, and `NBAPlugin` imported straight into web components. Unknown players surfaced as bare `Error`s that the API had to pre-empt with duplicate checks.

## Decision

1. **Engine module boundaries** (`packages/engine/src/runner/`). `FulcrumQueryRunner` keeps only lifecycle, the shared result cache, the governor and the public `execute*` API. Everything else is a module with one job:
   - `dataset-loader.ts` - materializes Parquet into DuckDB tables, including the legacy-column upgrades of AGENTS.md rule 1, and reads roster metadata.
   - `baseline-loader.ts` (`BaselineLoader`) - boot-time league baselines (player percentile populations) and the per-team ribbon game windows used to canonicalise cache keys (ADR-0018).
   - `context.ts` (`EntityIndex`, `resolveContext`) - the ONE place that resolves sport plugin, subject player, subject team and roster from a validated AST, shared by `query`, `chemistry` and `ribbons`.
   - `cohort-sql.ts` (`CohortSqlBuilder`, `buildChemistrySql`) - all cohort SQL generation. It consumes `compileQueryAstToSql` output (validated aliases, no regex rewriting) and emits statements; it never executes them.
   - `query.ts`, `chemistry.ts`, `ribbons.ts` - one pure `compute*` function per endpoint, taking `EndpointDeps` (entity index, an isolated-connection `queryAll`, league baselines). Every statement still goes through `runQueryAll` on its own connection (ADR-0007); `QueryGovernor` and `ResultCache` semantics are untouched.
   - `aggregates.ts`, `util.ts`, `constants.ts` - row coercion, totals and ratio-sum mapping, shared constants.
2. **One rating, one pace.** `ratingPer100` and `paceFromTotals` (`packages/core/src/stats/rates.ts`) are the only definitions used by the metric layer, the chemistry graph, league baselines and ribbons. Game length is always `regulationDurationSec(plugin)`; the independent reference oracle deliberately keeps its own arithmetic (AGENTS.md testing rule 1).
3. **Sport-agnostic core boundary.** Everything NBA-specific lives in `packages/core/src/nba/` (plugin, NL phrasings, golden NL cases, Monte-Carlo simulations over NBA zones) and registers itself via `registerSportPlugin`. Generic code reads sport data from `SportPlugin`: `nlContextRules` (flag phrasings, negated first), `nlExampleQuery`, `customMetricVars` (sport-specific metric variables such as `rimFreq`, on top of `GENERIC_METRIC_VARS`), and `periodDurationSec` / `regulationPeriods`. `buildCohortMetrics` takes `regulationSec` explicitly. The LLM prompt embeds `plugin.id`. `DEFAULT_SPORT_ID` is the single named default for requests that omit `sport`. `evaluateCustomMetricExpression` whitelists only the own keys of the supplied variable bag. `@fulcrum/core` still re-exports the NBA module from its root for existing consumers; web components resolve the plugin through the registry (`getSportPlugin(sport)`).
4. **One typed unknown-entity error.** `UnknownEntityError` (`packages/engine/src/errors.ts`) is thrown by `resolveContext` and by the API's own edge validation. `classifyError` is the single mapping point: `kind: 'player'` -> `400` with the id-bearing message; `kind: 'team'` (a known player whose team is missing - a dataset fault) -> logged `500`. No code matches on message text.
5. **Enforcement.** `packages/core/src/__tests__/sport-boundary.test.ts` scans every generic core source file and fails on an import of the NBA module, an `NBAPlugin` / `NBA_*` / NBA-player reference, a `2880` / `720` literal or a hard-coded `"sport": "nba"`.

## Consequences

### Positive
- A new endpoint is a new `compute*` module plus a SQL builder method; context resolution, error typing and rating/pace cannot drift between endpoints.
- A second sport needs a `nba/`-style folder and a `registerSportPlugin` call, not edits to the compiler, the metric layer or the engine.
- Outputs are unchanged: a 240-result snapshot (60 random ASTs x query / chemistry / ribbons / ribbons-with-game) is byte-identical to the pre-refactor output on a single DuckDB thread.

### Trade-offs
- The root export of `@fulcrum/core` still includes the NBA module (and a deprecated `GOLDEN_NL_CASES` alias) so `apps/web` lib code and tests keep compiling; removing it is a follow-up once the web `NBAPlugin` imports under `apps/web/src/lib/` are migrated.
- Balance diagnostics named NBA context flags when this was written; they are now the plugin's `balanceCovariates` (ADR-0025).
- `CohortMetrics.rimFreq` remains a field of the generic cohort metrics (only the custom-metric whitelist was made plugin-driven).
- Quarter and half parsing assumed four regulation periods; phrasings now come from the plugin's `nlPeriodRules` (ADR-0025).
- More files and a `deps` indirection per endpoint; mitigated by each module being a plain function with explicit inputs.

## Measurables & Verification

- `pnpm test`: `sport-boundary.test.ts` (generic core free of NBA names, game-length literals and prompt literals; plugin-driven NL phrasings, example hint, LLM prompt and metric variables with a second fake sport) and `runner-modules.test.ts` (context resolution and typed errors, ribbon cache-key canonicalisation, cohort SQL shapes incl. post-filter sampling and numeric chemistry aliases).
- `pnpm test`: unchanged oracle parity (`engine.test.ts`, `inference.test.ts`: 100 random ASTs, raw totals exact) and `classifyError` mapping (`UnknownEntityError` player -> `400`, team -> `500`).
- `pnpm eval`: all existing gates (latency, cache, oracle, NL golden cases, API end-to-end) pass unchanged.
