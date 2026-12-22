# ADR-0023: Web Query Session as a Pure Reducer plus a Request-Guarded Controller

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering
- **Areas:** web

> **Amendment (2026-12-21, web review fixes):** The controller owns two guards: `guard` for tab queries and `nlGuard` for NL compiles (see the ADR-0020 amendment), and `dispose()` aborts both. `SessionState` adds `nlPending` and `errorRequestId` (the API `x-request-id`, shown in the error banner); `query/failed` carries the failed `tab` and clears its result slot. New selectors: `selectBusy`, `selectActiveResultStale`, `selectExportableResult`. `api/client.ts` `request<T>()` turns a 200 with an unreadable (non-JSON) body into a typed `ApiError` instead of a `SyntaxError`.

## Context

`apps/web/src/App.tsx` had grown into a 600-line component that owned 18 `useState` slots, seven refs (the request guard plus render-synced `astRef`, `activeTabRef`, `selectedGameRef`, `metaRef`, `historyRef`, `toastIdRef`), every fetch, the NL compile flow, undo/redo, URL hydration and the keyboard shortcut. The rules that keep it correct (ADR-0013 race protection, ADR-0020 single undoable entry point, ADR-0008 URL state) were enforced only by the discipline of whoever edited the component, and none of the transitions could be unit-tested without a DOM. Several transitions were also spread over multiple `setState` calls (for example a preset click set telemetry, welcome, parse, history, ast, nl text and toast separately), so an intermediate render could observe a half-applied change.

## Decision

Split the session into three layers, two of them hook-free:

1. **`apps/web/src/lib/query-session.ts` (pure).** One immutable `SessionState` (meta, ast, nl text, last parse, per-tab results, active tab, selected game, loading/error, URL notice, welcome, toast, undo history, telemetry), a closed `SessionAction` union and a pure `sessionReducer`. Every user-visible transition is exactly one action: `ast/committed` (the single entry point for chips, chemistry clicks, NL results and presets; records history, regenerates the NL text, clears or keeps the parse, toasts implicit rewrites), `history/step` (undo/redo; returns the identical state object when there is nothing to step), `query/started|succeeded|failed|settled`, `nl/started|parsed|failed|settled`, `meta/*`, `tab/switched`, `game/selected`. `planHydration` turns metadata plus the URL (`?ast=&tab=&game=`) into one hydration plan. Selectors (`selectActiveTabQuery`, `selectShareView`, `selectCohortLabels`, `selectTabPlaceholder`, ...) derive everything else.
2. **`apps/web/src/lib/session-controller.ts` (async, no React).** `createSessionController({ api, getSearch })` applies the reducer synchronously (so effects always read the newest state), notifies subscribers and runs every fetch through one `createRequestGuard` (ADR-0013): `begin()` per request, `isStale()` before every dispatch, `isCurrent()` before settling `loading`, `shouldReportError()` for errors, `abort()` on dispose. The network surface is injected (`SessionApi`), so races are tested with deferred fakes in node. Undo/redo keep one entry point (`stepHistory`), used by the buttons, the toast and the keyboard shortcut (ADR-0020).
3. **`apps/web/src/hooks/useQuerySession.ts` (React binding).** Creates the controller once, subscribes with `useSyncExternalStore`, and owns only browser lifecycle: initial metadata hydration, abort on unmount, address-bar sync via `buildShareUrl`, and the Ctrl/Cmd+Z shortcut. `App.tsx` is composition: it selects, memoizes derived values and renders; its only local state is the presentational layout mode.

Behaviour is unchanged. Components keep their props; `createRequestGuard`, `ast-history` and `url-sync` are reused as they were.

## Consequences

### Positive
- All query state transitions are reachable from one file and testable in node with plain objects; a new transition is an action, a reducer case and a test, not another ref.
- Each user gesture is one dispatch, so React never renders a half-applied change (for example an AST committed without its history entry).
- The race protection lives next to the fetch calls it protects, and the unmount/abort path, superseded-response path and NL-ambiguity path are covered by deterministic tests instead of by code review.
- `App.tsx` shrinks from about 600 to under 300 lines, most of it JSX.

### Trade-offs
- Two more modules and a small store implementation to maintain instead of `useState`; the store is about 40 lines and only supports one subscription model (`useSyncExternalStore`).
- The controller applies actions eagerly, outside React's render phase. That is intentional (effects need the post-change state synchronously) but means reducer code must stay pure and side-effect free.
- The hook-level browser effects (URL `replaceState`, keyboard listener) remain untested without a DOM; they are thin wrappers over tested pure functions (`buildShareUrl`, `historyShortcut`).

## Measurables & Verification

- `apps/web/src/lib/query-session.test.ts` covers hydration planning (preset, valid URL, malformed URL, nothing to load), per-tab result clearing, source-specific commit semantics, history step identity, subject-change game reset and every selector.
- `apps/web/src/lib/session-controller.test.ts` covers superseded responses arriving late, abort on supersede and on dispose, error reporting only from the newest request, NL ambiguity running no query, NL supersession, undo/redo re-querying exactly once, and subscription semantics.
- `apps/web/src/api/client.test.ts` covers the shared `request<T>()` helper and its typed `ApiError` (`status`, parsed `body`, `x-request-id`), with `AbortError` passed through untouched.
- `pnpm check` (build, typecheck, lint, test, eval) passes; `AGENTS.md` building rule 23 records the convention.
