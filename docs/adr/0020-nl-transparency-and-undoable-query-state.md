# ADR-0020: Natural-Language Transparency & Undoable Query State

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering
- **Areas:** query-contract, web

> **Amendment (2026-12-21, web review fixes):** NL compile now has its own request guard (`nlGuard`), separate from the tab-query guard: a non-committing parse (`ast: null`, `needs_input`) no longer aborts the in-flight tab query and a tab switch no longer discards an NL compile; a chip, preset or undo edit aborts a pending compile so it cannot overwrite the newer edit. `SessionState` gains `nlPending` (NL compile) next to `loading` (tab query); `selectBusy` combines them. A failed tab query clears that tab's slot, results echo the AST they were computed for and Export is enabled only when `selectExportableResult` finds that AST equal to the one on screen (canonical, order-insensitive compare in `lib/result-freshness.ts`), with a stale badge while it is loading. Range inputs in the advanced editor commit on blur/Enter from a validated local draft (one undo step per edit, `lib/range-draft.ts`); the toast pause is keyed to the toast id and focus returns to the invoking element on dismiss; range/date/custom chips are plain labels; JSON apply errors are a three-issue summary (`lib/ast-json.ts`); the `+ Teammate` popover shares `usePopover` with SyntaxHelp (Escape, outside click, focus).

## Context

ADR-0003 and ADR-0008 made the deterministic NL compiler and the `QueryAST` the source of truth, but the UI still hid how a sentence was understood. The compiler returned a numeric `confidence` that was effectively a guess, silently fell back to a default subject (`nikola_jokic` / first roster player) when no player was recognized, resolved shared aliases (two players called "Murray") by array order, treated a bare connector ("Jokic Murray") as WITH without saying so, and dropped misspelled names. Edits made by chip clicks or graph clicks rewrote the query with no way back, the text box drifted away from the AST, and a copied URL did not remember the active tab or game. A wrong parse produced a confident-looking chart about the wrong player.

## Decision

- **Categorical parse state, no fake percentage.** `compileNaturalLanguageToAst` returns `state: 'clear' | 'check_parse' | 'needs_input'` plus `words` (each `matched | glue | unmatched`), `unmatched`, `suggestions`, `defaultsUsed`, `assumptions`, and `warnings`. `confidence` is removed from `NlCompileResult`.
- **Never silently default the subject.** With no recognized player the result is `ast: null`, `state: 'needs_input'`, `needs: 'needs_subject'`; the API returns it with `200` and the UI shows a prompt instead of running a query. The `nikola_jokic` and `players[0]` fallbacks no longer exist. A misspelled name before the first recognized mention also yields `needs_subject`, so a teammate can never become the subject by accident.
- **Ambiguity is a question, not a guess.** The alias index is grouped by normalized alias; an alias shared by several players yields `needs: 'ambiguous_player'` with candidates and `applyNlSuggestion` rewrites the text for a one-click choice. Edit-distance typo suggestions (`possible_typo`) are offered the same way.
- **Assumptions are visible.** A neutral connector or an "and" with no earlier explicit cue records an `assumptions` entry (for example "Murray treated as WITH") and a warning, which sets `check_parse`.
- **"Parsed as" panel.** `ParsedAsPanel` shows the parse state with glyph and text (not colour alone), the AST as chips (subject, WITH/W-O, filters, minimum possessions with a `default` marker), the user's words with unmatched ones underlined and announced to screen readers, warnings, and "Did you mean" buttons.
- **Undoable query state.** All AST changes (NL submit, preset, chip edit, graph click, URL load) go through one commit path (`ast/committed` in `lib/query-session.ts`, dispatched by `createSessionController`; ADR-0023) backed by the pure `lib/ast-history.ts` (immutable undo/redo stack). A polite-live-region toast describes automatic rewrites (`describeAstChange`) with an Undo button; Ctrl/Cmd+Z and Shift+Ctrl/Cmd+Z work everywhere except inside text fields. The NL text box is regenerated from the AST (`astToNlText`) so text and chips cannot disagree; filters natural language cannot express are called out.
- **Shareable view state.** `lib/url-sync.ts` encodes `ast`, `tab`, and `game`; a malformed `ast` param shows a dismissible notice and falls back to the default query instead of failing silently. A top-level Share button copies the full URL with visible success/failure feedback and a select-to-copy fallback.
- **Discoverability.** Chips carry a visible WITH / W-O toggle (`aria-pressed`), a "?" popover lists syntax examples, first-run presets are prominent, and metadata load failures offer a retry.
- **Async rules unchanged.** Every new async path uses the existing `createRequestGuard` (monotonic id + `AbortController`; ADR-0013).

## Consequences

### Positive
- A user can always see which player, teammates, and filters will run, and which words were ignored, before trusting a chart.
- Wrong parses cost one click (Undo / suggestion) instead of a re-typed query.
- No query ever runs for a subject the user did not name.
- Links reproduce the exact view (query, tab, game).

### Trade-offs
- `NlCompileResult` is a breaking shape change (no `confidence`, `ast` may be `null`); all in-repo consumers (API, web, eval) were updated, external callers must handle `ast: null`.
- Asking about ambiguous aliases adds a click where the old behaviour guessed; this is intentional and only affects genuinely shared aliases.
- Typo suggestions use edit distance over name tokens and can offer irrelevant names for very short inputs; they are only suggestions and never auto-applied.
- The LLM path validates returned player ids against the roster and falls back to the deterministic compiler when they are unknown, so LLM output cannot bypass the subject rule.

## Measurables & Verification

- `NL_TRANSPARENCY_CASES` (11 cases in `packages/core/src/nba/golden-cases.ts`) are asserted in `core.test.ts` and as an `pnpm eval` gate: `state`, `needs`, `unmatched`, `defaultsUsed`, `assumptions`, and exact id lists for every case, including no-player (`ast: null`), ambiguous "Murray", typo-before-subject, and neutral-connector warnings.
- Every golden NL case requires `state === 'clear'` with no unmatched words.
- `api.test.ts`: `POST /api/nl-to-ast` with no player returns `ast: null`, `state: 'needs_input'`, `needs: 'needs_subject'`.
- `ast-history.test.ts`, `ast-text.test.ts`, `url-sync.test.ts`, `share.test.ts`, `nl-view.test.ts`, and `ParsedAsPanel.test.tsx` / `FilterChipBar.test.tsx` / `QueryBar.test.tsx` run in node without a DOM (`AGENTS.md`).
- `grep -rn "nikola_jokic" packages/core/src/nl/compiler.ts` returns no matches (no hard-coded fallback subject).
