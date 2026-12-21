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

7. **Prove crash and abuse fixes with real reproductions**
   - Test seed integrity with real child processes (`SIGTERM`/`SIGKILL` mid-seed via `packages/engine/src/__tests__/fixtures/seed-child.ts`) and with `scripts/docker-smoke.sh` (hardened container, SIGTERM during seed).
   - For limiter/limit fixes, assert the original bypass spellings (`//api/x`, `/%61pi/x`, absolute-form), 100k-deep bodies, 11.5KB nested invalid bodies (response < 4KB, <= 10 issues) and 300 junk `gameId`s (one cache entry) in tests and in the `Integrity & Governance Audit` eval gate.
