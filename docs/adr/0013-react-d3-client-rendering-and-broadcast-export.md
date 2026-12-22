# ADR-0013: React-Owned SVG Rendering with D3 as a Math Library & Client-Side Broadcast Export

- **Status:** Accepted (amended by ADR-0021, ADR-0023, ADR-0025)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** web

> **Amendments:** colours and screen/export parity are governed by ADR-0021, the request guard is owned by the session controller (ADR-0023), and a sport without a half court shows a zone table instead of a court (ADR-0025).

## Context

Fulcrum's visual lenses (Delta Court, Split Card, Fingerprint Strip, Chemistry Graph, Stint Ribbons) must stay in sync with a single `QueryAST`, render on desktop and mobile, and export as broadcast-quality graphics. Letting D3 mutate the DOM inside React components produces two owners of the same nodes, which causes stale renders and hard-to-debug updates. Server-side image rendering would add a headless browser or native canvas dependency to the self-hosted container.

## Decision

- **React 19 owns the DOM.** Components in `apps/web/src/components/` render SVG declaratively from props. D3 is used only for computation: scales, color interpolation, and the force simulation in `ChemistryGraph.tsx`, which is pre-ticked to convergence in memory before render (ADR-0006). No component calls `d3.select` on React-managed nodes.
- **Zone geometry and statistics come from `@fulcrum/core`.** Zone paths, centroids, and shift vectors are produced by core transforms (`delta-court.ts`, `stint-ribbons.ts`, etc.) using the sport plugin's zone and surface definitions. The static court markings (outline, paint, arcs) and the viewBox are drawn by the web layer in `apps/web/src/lib/court-shared.ts`: they read the plugin surface where it provides values but still carry NBA constants and fallbacks (a 50 x 40 ft court, `NBA_CORNER_BREAK_Y`), shared by the on-screen court and `BroadcastExport.ts`.
- **Vanilla CSS** (`styles/index.css`) with a desktop **Workbench Mode** and a mobile **Card Mode**; no CSS framework or component library.
- **Lazy tabs and race-free fetching:** chemistry and ribbon data load only when their tab is active; all fetches go through one `createRequestGuard` (monotonic id + `AbortController`; this replaced the original `requestSeqRef` + `activeTabRef` refs from ADR-0007) owned by the session controller of ADR-0023.
- **Client-side broadcast export:** `BroadcastExport.ts` builds a standalone 1600×900 SVG string (XML-escaped text) from the `QueryResult`, offered as a direct SVG download or rasterized to a 2× PNG through an off-screen `<canvas>` in the browser.

## Consequences

### Positive
- One rendering owner removes a class of React/D3 desync bugs; components re-render purely from the current AST result.
- Export needs no server work, so the API container stays free of headless browsers or image libraries.
- Adding a sport reuses the same components with the new plugin's zones; the court markings in `court-shared.ts` would need a per-sport layout first.

### Trade-offs
- Large SVGs (thousands of nodes) re-render through React's reconciler; if datasets grow, dense layers may need `<canvas>` rendering.
- PNG export depends on browser canvas support and fonts available on the viewer's machine; exported typography can vary slightly across systems.
- Pre-ticking the force simulation costs CPU on each chemistry render; acceptable for roster-sized graphs.

## Measurables & Verification

- `pnpm typecheck` and `pnpm build` pass for `@fulcrum/web` (Vite production build with source maps).
- `grep -rn "d3.select" apps/web/src` returns no matches.
- `core.test.ts` covers the transform outputs the components render (zone classification, Delta Court shift vectors, Chemistry Graph roles, continuity band merging, percentile polarity).
