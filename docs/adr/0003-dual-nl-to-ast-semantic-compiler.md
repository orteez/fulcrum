# ADR-0003: Dual NL → Typed AST Semantic Compiler

- **Status:** Accepted
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering

## Context

Allowing an LLM to compute sports statistics directly leads to hallucinated ratings and unverifiable samples. Conversely, requiring power users to write raw SQL alienates non-technical analysts.

## Decision

Restrict natural-language translation strictly to **semantic compilation**: translating user prose into a typed, Zod-validated, URL-serializable `QueryAST` (JSON). Statistics are exclusively computed by the OLAP engine.

Provide a dual-mode compiler in `packages/core/src/nl/compiler.ts`:

1. **Deterministic alias-aware compiler** (default): zero latency, zero API key required, handles player nicknames, `w/` / `w/o`, context flags, numeric thresholds, score differential ranges, periods, and dates.
2. **Optional OpenAI-compatible LLM adapter**: enabled only when `LLM_API_KEY` is configured; validates LLM JSON output through `QueryASTSchema` and automatically falls back to the deterministic compiler on error or timeout.

Custom user metric expressions use a safe recursive-descent arithmetic parser over whitelisted identifiers (never `eval()` or `new Function()`).

## Consequences

### Positive
- Every query is auditable, shareable via base64url `?ast=...`, and projected bidirectionally into interactive filter chips and the Power-User AST Workbench.
- Self-hosters get full NL query capability offline with zero external LLM cost.

### Trade-offs
- Deterministic grammar covers common basketball phrasing; ambiguous multi-clause sentences rely on the optional LLM adapter.

## Measurables & Verification

- `pnpm eval` gate "NL → AST Compiler & Codec": `>= 95%` exact AST match on 26 golden cases, `100%` Zod schema validity, `100%` lossless URL codec round-trip, and (ADR-0020) all `NL_TRANSPARENCY_CASES`.
- Custom metric unit tests in `core.test.ts` verify malicious identifiers (`process.exit(1)`) are rejected.
