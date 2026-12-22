# ADR-0021: Accessibility & Color Semantics

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering
- **Areas:** web

> **Amendment (2026-12-21, web review fixes):** State is never expressed with `opacity` or `fill-opacity` (AGENTS rule 18). Within-noise deltas and `n/a` use a dashed outline (`--zero`) plus the words "within noise"/"n/a" on the secondary text token (`.noise-muted`); within-noise court zones use a solid wash mixed toward `zero` (`mutedZoneFill`, >= 3:1 on the court, tested) with a dotted outline; low-sample ribbon stints and games use the hatch pattern instead of `possessionFade`; chemistry edges that are low-sample, within noise or `n/a` are dashed neutral lines (shape cue) and node NetRtg is an absolute value in the neutral text token; `.court-zone:hover` outlines instead of dimming. One decision feeds screen and export: `lib/delta-display.ts` (`deltaView`: `no_data` -> `n/a`, `within_noise`, `distinguishable`) and `lib/court-shared.ts` (`zoneLook`); the export prints `±` and "within noise" and no longer uses fill-opacity. Hover-only facts are also visible text: interval details table (z, BH p, SE, method, population), fingerprint scope/caveat/suppressed lines, chemistry edges focusable with the same detail sentence, and a keyboard focus or tap clears a stale hover on the court (`lib/zone-focus.ts`). `useContainerWidth` uses a callback ref so a remounted surface is observed again. `[hidden]` always wins over author `display`.

## Context

The first UI used several hue families for more than one meaning (teal/red for both "good/bad" and "WITH/W-O", gold for both luck and emphasis), dimmed things with `opacity` (which silently lowers contrast), relied on hover for chart detail, sized SVG text in viewBox units (so labels shrank below legibility on phones), used low-contrast muted text, and encoded sign or cohort by colour alone. Pace and shot-mix styles were coloured as if higher were better. The Broadcast export reused none of the on-screen tokens, so the two could drift apart.

## Decision

- **One token source.** `apps/web/src/lib/design-tokens.ts` is the single definition of every colour and font stack; the `:root` block of `styles/index.css` mirrors it and `design-tokens.test.ts` fails on any mismatch. Components, charts, and `BroadcastExport.ts` import `TOKENS`; raw hex literals in components and the retired hex values are rejected by the same test.
- **One meaning per hue.** `cohortA` (blue) and `cohortB` (orange) mean cohort identity only. `divPos` / `divNeg` / `zero` are one diverging scale for signed deltas only, with `zero` the single shared neutral. `ghost` (gold) means expected points / luck only. Neutral-style metrics (pace, 3PAr, Rim%) are never valence-coloured (`lib/metric-valence.ts`); "unusual" differs from "elite/weak".
- **Colour is never the only cue.** Deltas print a sign plus a direction glyph; WITH is solid and W/O is dashed with the words "WITH" / "W/O"; low-sample zones use a two-tone hatch with at least 3:1 contrast; the cohort match in ribbons is an outline, not an opacity change; parse state has a glyph and text.
- **Contrast is tested.** `lib/contrast.ts` computes WCAG ratios, blends, and simulates protan/deutan/tritan vision. The token test requires text tokens at least 4.5:1 on every surface they sit on, graphical tokens (edges, rings, hatch) at least 3:1, and minimum CVD distance between cohortA/cohortB and between divPos/divNeg. `text-muted` was raised to pass.
- **No hover-only interaction.** Every datum reachable by hover is reachable by keyboard focus and tap: court zones, chemistry nodes, ribbon stints and games, and fingerprint cells are focusable (`tabindex`, `role="button"`, Enter/Space), with `:focus-visible` rings and an equivalent text view (zone table, pair table). SVGs carry `<title>`/`<desc>`.
- **Structure.** A skip link and a `main` landmark, a real WAI-ARIA tablist with roving tabindex and `tabpanel`s (`ViewTabs`), `aria-busy` while loading, polite live regions for results and toasts, and `prefers-reduced-motion` support.
- **Legible on mobile.** Chart text is sized in screen pixels through `lib/viewbox-text.ts` (`fontUnits`, minimum 12 px) and a measured container width; zone labels shrink to at most 4-6 numeric labels; below 720 px panels stack, tap targets are at least 44 px, and the layout toggle is hidden.
- **Honest numbers.** Shot-mix differences are shown as percentage points (`pp`), not `%`; halo rows share one uniform scale with ticks and clip arrows when an interval leaves the axis, and are captioned "assumed-variance 95% band"; ribbons add a pace axis, a shared domain, possession fade, and an overtime-aware clock from plugin constants (`regulationPeriods`, `overtimePeriodDurationSec`).
- **Export parity.** `lib/court-shared.ts` supplies zone geometry, colours, and labels to both the screen court and `BroadcastExport.ts`, which now includes a legend, an "A minus B" definition, n and reliability per group, hatch, interval and z when present, separate xPts and Luck columns, neutral pace, and system font stacks only (no embedded web fonts, no tooling footer).

## Consequences

### Positive
- A colour has one meaning everywhere; changing a token updates the app, charts, and export together, and tests catch drift.
- Keyboard-only, touch, low-vision, and colour-blind users can reach the same facts as a mouse user.
- Contrast and CVD regressions fail `pnpm check` instead of surviving review.

### Trade-offs
- The palette changed (new blue/orange cohort colours, raised text-muted); screenshots and external decks need regenerating.
- Contrast and CVD simulation are numeric checks; they do not replace a manual audit with real assistive technology, a real browser, or the PNG font fallback on other machines.
- Pixel-sized SVG text means re-rendering when the container resizes (`useContainerWidth`), and numeric zone labels are capped, so some small zones show values only in the table.
- Hatch and outline encodings are heavier visually than opacity; accepted for legibility.

## Measurables & Verification

- `design-tokens.test.ts`: text tokens at least 4.5:1, graphical tokens at least 3:1, hatch pair at least 3:1, CVD deltaE at least 10 for cohort and diverging pairs, CSS `:root` parity with `TOKENS`, no retired hex in `index.css` or components, no raw hex literals in components.
- `contrast.test.ts` pins the WCAG, blend, and CVD math against known values.
- `WowyDeltaCourt.test.tsx`: every SVG text is at least 12 effective px at a 340 px container, at most 6 numeric zone labels, zones are focusable, deltas end in `pp` and never a bare `%`, `<title>` / `<desc>` present.
- `ViewTabs.test.tsx`: tablist roles, exactly one `aria-selected="true"`, roving `tabindex`. `FilterChipBar.test.tsx`: WITH / W-O `aria-pressed`. `ChemistryGraph.test.tsx` and `StintRibbons.test.tsx`: focusable nodes and stints, legends, overtime label, outline.
- `BroadcastExport.test.ts`: legend, A-minus-B definition, n and reliability per group, hatch, xPts and Luck columns, no DuckDB text, no web-font references, 1600x900 well-formed XML.
