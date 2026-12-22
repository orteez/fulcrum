# Fulcrum Web App Agent Guide

These rules add to the root `AGENTS.md`, which also applies here. The numbers match the root guide.

## Building Patterns

9. **Race-free React queries**
   - Route every async fetch and multi-step NL compile through the `createRequestGuard()` instances owned by `createSessionController` (one for tab queries, a separate one for NL compiles so neither aborts the other) (`apps/web/src/lib/session-controller.ts`, built on `lib/request-guard.ts`). `guard.begin()` bumps a monotonic id, aborts the previous request and returns `{ signal, isCurrent, isStale, shouldReportError }`.
   - Check `req.isStale()` (superseded OR aborted) after every `await` before dispatching a result; settle `loading` only when `req.isCurrent()`; report errors only when `req.shouldReportError(err)` (never `AbortError`, never from a superseded request). Call `guard.abort()` on unmount (`useQuerySession` cleanup). Clear inactive tab results when the AST changes (`query/started` with `clearInactiveFor`).
   - Read the live tab, game and AST from the controller state, never from a closure captured before an `await`. Create the controller once (stable identity) so initial metadata hydration does not re-run on tab/game switches. Add new async flows to the controller and its tests rather than ad-hoc refs in components.

18. **Single design-token source and one meaning per colour**
    - Define every colour and font stack once in `apps/web/src/lib/design-tokens.ts` (`TOKENS`), mirror it in the `:root` of `apps/web/src/styles/index.css`, and import `TOKENS` in components, charts, and `BroadcastExport.ts`. Never write raw hex literals in components or reintroduce retired hexes.
    - `cohortA`/`cohortB` mean cohort identity only; `divPos`/`divNeg`/`zero` mean signed deltas only; `ghost` means expected points only. Style metrics (pace, `3PAr`, `Rim%`) are never valence-coloured (`lib/metric-valence.ts`).
    - Never dim with `opacity` to express state; use outline, hatch, or a token with tested contrast. Colour is never the only cue: pair it with a sign, glyph, dash pattern, or text.

19. **No hover-only interaction**
    - Anything reachable by hover must also be reachable by keyboard focus and by tap: use `tabIndex`, `role`, Enter/Space handlers, `:focus-visible` rings, and an accessible text alternative (zone/pair table, `<title>`/`<desc>`).
    - Size SVG text in screen pixels with `fontUnits`/`useContainerWidth` (`lib/viewbox-text.ts`, minimum 12 px) instead of raw viewBox units, and cap numeric labels on narrow containers.
    - Show shot-mix and other proportion differences in `pp`, never as a bare `%` delta.

21. **Route every AST change through one undoable entry point**
    - In `apps/web`, change the query only through the session's commit path (`ast/committed` in `lib/query-session.ts`, dispatched by `createSessionController`; undo/redo only via `stepHistory`; backed by `lib/ast-history.ts`), so NL submits, presets, chip edits, graph clicks, and URL loads are all undoable, regenerate the NL text via `astToNlText`, and show a toast describing automatic rewrites.
    - Keep `ast`, `tab`, and `game` in the URL via `lib/url-sync.ts`; a malformed `ast` param must show a notice and fall back to the default query.

23. **Web session state is a pure reducer; async lives in the controller (ADR-0023)**
    - All query/session state is one `SessionState` in `apps/web/src/lib/query-session.ts`. Add a transition as a `SessionAction` + reducer case + node test; do not add `useState`/refs for query state in components, and keep each user gesture a single dispatch so no half-applied state is ever rendered.
    - The reducer is pure (no fetches, timers, `window`, or `Date`); derived values belong in selectors (`selectActiveTabQuery`, `selectShareView`, ...). `history/step` must return the identical state object when there is nothing to undo/redo.
    - Fetching, abort, URL hydration order and the NL compile flow live in `lib/session-controller.ts` with an injected `SessionApi` (test races with deferred fakes). `hooks/useQuerySession.ts` only binds lifecycle (subscribe, unmount abort, address-bar sync, keyboard shortcut).
    - Every HTTP call goes through `request<T>()` in `apps/web/src/api/client.ts` (typed `ApiError` with `status`, `body`, `requestId`; `AbortError` propagates untouched); do not call `fetch` directly from components or the controller.

26. **One delta display decision, shared by screen and export**
    - Decide how an A-B delta is shown only through `deltaView` (`apps/web/src/lib/delta-display.ts`): a cohort with no possessions or shot attempts is `n/a` (no number, tone, glyph or interval), a non-`distinguishable` delta is muted, and the headline, hero KPIs, rows, export, fingerprint and chemistry read the same result. Wording of interval bands comes from `seMethod` in the data (`bandWording`), never a hard-coded "assumed-variance".
    - Mute with a dashed outline, hatch, or text label (`noise-muted`, `zoneLook`, `edgeView`), never opacity; `design-tokens.test.ts` scans components for `opacity`/`fill-opacity`.

## Testing & Eval Discipline

6. **Web testing without a DOM**
   - Keep `apps/web` logic in hook-free modules (`src/lib/query-session.ts`, `session-controller.ts`, `request-guard.ts`, `url-sync.ts`, `wowy-toggle.ts`) and test it in node; render presentational components with `react-dom/server` `renderToStaticMarkup` and validate SVG output with `@xmldom/xmldom`. Build fixtures via `apps/web/src/test/fixtures.ts` (real `@fulcrum/core` transforms), and add new async/abort flows to `createRequestGuard` rather than ad-hoc refs.

10. **Contrast is a regression test, not a review comment**
   - `apps/web/src/lib/design-tokens.test.ts` must keep text tokens at least 4.5:1, graphical tokens and the low-sample hatch at least 3:1, cohort/delta pairs CVD-distinct (via `lib/contrast.ts`), CSS `:root` parity with `TOKENS`, and no raw hex literals in components. When adding or changing a colour, extend that test instead of eyeballing it.

11. **Test accessibility structure without a DOM**
   - For every new interactive chart or control, add a `renderToStaticMarkup` test asserting roles, `aria-pressed`/`aria-selected`, `tabindex`, and an accessible name; for SVG, parse with `@xmldom/xmldom` and assert effective font size (at least 12 px at a 340 px container), label caps, and `<title>`/`<desc>`.
   - Add NL cases that must not silently succeed (no subject, ambiguous alias, typo before subject, neutral connector) to `NL_TRANSPARENCY_CASES` so `pnpm eval` fails on regression.
