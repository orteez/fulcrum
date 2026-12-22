# ADR-0008: Versioned QueryAST as the Single Source of Query State

- **Status:** Accepted (amended by ADR-0018, ADR-0020, ADR-0029)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** query-contract

> **Amendments:** ADR-0018 added schema limits (depth 8, 100 filter nodes, 30 ids per list); ADR-0020 routes every UI change through one undoable commit and keeps `tab` and `game` in the URL too; ADR-0029 added the additive `season` filter node (`version` stays 1).

## Context

Fulcrum exposes the same analytical question through several surfaces: natural-language input, interactive filter chips, the Power-User AST Workbench, Chemistry Graph node clicks, presets, shareable links, and the HTTP API. If each surface kept its own query representation, they would drift apart: a chip toggle could disagree with the URL, a shared link could reproduce a different cohort, and the SQL compiler would need to accept several input shapes.

## Decision

Represent every query as one typed, versioned `QueryAST` defined with Zod in `packages/core/src/ast/query-ast.ts`, and make it the only state that drives results.

- **Shape:** `version: 1`, `sport`, `subjectPlayerId`, `wowy: { withIds, withoutIds }`, an optional recursive `filter` tree, `minPossessions` (0–5000, default 100), up to 6 `customMetrics`, and optional `meta` (`title`, `nlQuery`).
- **Filter tree:** a closed union of `group` (`AND`/`OR`), `not`, `lineup` (`has_all` / `has_any` / `not_has_any` on `team` or `opponent`), `context` (flag + boolean), `range` (`score_diff`, `period`, `duration_sec`, `possessions`), and `date_range` (ISO `YYYY-MM-DD`). Entity IDs and flags are regex-restricted (`^[a-z0-9_-]+$`) at the schema boundary, before any SQL compilation.
- **URL encoding:** `encodeAstToUrlParam` / `decodeAstFromUrlParam` in `url-codec.ts` serialize the validated AST as JSON → UTF-8 → base64url (`?ast=...`). Decoding is fail-closed: malformed tokens or schema failures return `null`, never a partial AST. The codec works in both browsers and Node.js.
- **Bidirectional chip projection:** `chips.ts` projects the AST into removable/flippable `FilterChip`s by flattening a top-level `AND` group, and chip actions (`toggleWithWithoutPlayer`, `cycleContextFlag`, `removeChipById`, `setMinPossessions`, …) return a new AST. Chips never hold independent state.
- **UI flow:** every UI mutation produces a new AST, which is written to the URL with `history.replaceState` and then executed. On load, `?ast=` takes priority over the first preset.
- **Schema evolution:** breaking changes increment the `version` literal. Additive fields must be optional or defaulted so existing links keep decoding.

## Consequences

### Positive
- Every result is reproducible from a single URL; links, bookmarks, presets, and API calls share one contract.
- NL compilers (ADR-0003) only have to emit a valid AST; they never touch SQL or statistics.
- One validation point (`QueryASTSchema`) guards the API, the URL codec, and the SQL compiler against injection-shaped identifiers.

### Trade-offs
- Long filter trees produce long URLs; base64url adds ~33% over raw JSON. Acceptable for current query sizes; a compressed codec version can be added behind `version: 2` if needed.
- Chips edit only a flat top-level `AND`; nested `OR`/`NOT` subtrees appear as a single `custom_filter` chip and are edited in the AST Workbench.

## Measurables & Verification

- `pnpm eval` gate "NL → AST Compiler & Codec": `100%` Zod validity and `100%` lossless URL codec round-trip across all golden NL cases.
- `core.test.ts` covers lossless codec round-trips and AST → filter chip projection.
- `api.test.ts` asserts `GET /api/query?ast=not-valid` and injection-shaped `subjectPlayerId` payloads both return `400`.
