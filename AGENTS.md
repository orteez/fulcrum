# Fulcrum Agent Guide

Project-specific building patterns and testing invariants derived from Fulcrum's OLAP, API, NL compiler, and UI review history. Keep new features and fixes aligned with every rule below.

## Workflow & Verification

- Run `pnpm check` (`build`, `typecheck`, `lint`, `test`, `eval` + `adr:check`) before committing or pushing.
- Use `pnpm dev` for local development; it builds `@fulcrum/core` and `@fulcrum/engine` before starting the API and Vite dev server.
- Track significant architectural changes in `docs/adr/` following `docs/adr/0000-template.md` and register them in `docs/adr/INDEX.md` (`pnpm adr:check` enforces sequential IDs, required sections, and bidirectional index parity).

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
   - Guard async fetches and multi-step NL compiles in `apps/web/src/App.tsx` with a monotonic `requestSeqRef`, `AbortController` (including unmount cleanup), and `activeTabRef` to read the live tab after async compilation.
   - Check `requestSeqRef.current !== reqId || signal.aborted` before every `setState` (including `setLoading(false)`), ignore `AbortError`, and clear inactive tab state when the active AST changes.
   - Keep `runTabQueries` dependencies stable so initial metadata hydration does not re-run on tab/game switches.

10. **Self-bootstrapping monorepo scripts**
    - Keep `pnpm dev` compiling workspace library dependencies (`@fulcrum/core`, `@fulcrum/engine`) before launching apps so fresh clones start cleanly.

11. **Single design-token source and one meaning per colour**
    - Define every colour and font stack once in `apps/web/src/lib/design-tokens.ts` (`TOKENS`), mirror it in the `:root` of `apps/web/src/styles/index.css`, and import `TOKENS` in components, charts, and `BroadcastExport.ts`. Never write raw hex literals in components or reintroduce retired hexes.
    - `cohortA`/`cohortB` mean cohort identity only; `divPos`/`divNeg`/`zero` mean signed deltas only; `ghost` means expected points only. Style metrics (pace, `3PAr`, `Rim%`) are never valence-coloured (`lib/metric-valence.ts`).
    - Never dim with `opacity` to express state; use outline, hatch, or a token with tested contrast. Colour is never the only cue: pair it with a sign, glyph, dash pattern, or text.

12. **No hover-only interaction**
    - Anything reachable by hover must also be reachable by keyboard focus and by tap: use `tabIndex`, `role`, Enter/Space handlers, `:focus-visible` rings, and an accessible text alternative (zone/pair table, `<title>`/`<desc>`).
    - Size SVG text in screen pixels with `fontUnits`/`useContainerWidth` (`lib/viewbox-text.ts`, minimum 12 px) instead of raw viewBox units, and cap numeric labels on narrow containers.
    - Show shot-mix and other proportion differences in `pp`, never as a bare `%` delta.

13. **Never silently default the NL subject, and make every parse visible**
    - `compileNaturalLanguageToAst` must return `ast: null` with `state: 'needs_input'` when no player is recognized or an alias is ambiguous; never fall back to a hard-coded or first-roster player, and never resolve a shared alias by array order.
    - Surface the categorical `state` (`clear` / `check_parse` / `needs_input`), unmatched words, assumptions, and defaults in the "Parsed as" panel. Do not reintroduce a numeric `confidence`. Neutral connectors and typo-near-misses must warn or ask, not guess.

14. **Route every AST change through one undoable entry point**
    - In `apps/web/src/App.tsx`, change the query only through `commitAst` (backed by `lib/ast-history.ts`), so NL submits, presets, chip edits, graph clicks, and URL loads are all undoable, regenerate the NL text via `astToNlText`, and show a toast describing automatic rewrites.
    - Keep `ast`, `tab`, and `game` in the URL via `lib/url-sync.ts`; a malformed `ast` param must show a notice and fall back to the default query.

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
6. **Web testing without a DOM**
   - Keep `apps/web` logic in hook-free modules (`src/lib/request-guard.ts`, `url-sync.ts`, `wowy-toggle.ts`) and test it in node; render presentational components with `react-dom/server` `renderToStaticMarkup` and validate SVG output with `@xmldom/xmldom`. Build fixtures via `apps/web/src/test/fixtures.ts` (real `@fulcrum/core` transforms), and add new async/abort flows to `createRequestGuard` rather than ad-hoc refs.

7. **Contrast is a regression test, not a review comment**
   - `apps/web/src/lib/design-tokens.test.ts` must keep text tokens at least 4.5:1, graphical tokens and the low-sample hatch at least 3:1, cohort/delta pairs CVD-distinct (via `lib/contrast.ts`), CSS `:root` parity with `TOKENS`, and no raw hex literals in components. When adding or changing a colour, extend that test instead of eyeballing it.

8. **Test accessibility structure without a DOM**
   - For every new interactive chart or control, add a `renderToStaticMarkup` test asserting roles, `aria-pressed`/`aria-selected`, `tabindex`, and an accessible name; for SVG, parse with `@xmldom/xmldom` and assert effective font size (at least 12 px at a 340 px container), label caps, and `<title>`/`<desc>`.
   - Add NL cases that must not silently succeed (no subject, ambiguous alias, typo before subject, neutral connector) to `NL_TRANSPARENCY_CASES` so `pnpm eval` fails on regression.
