# Fulcrum — GitHub Copilot Instructions

Read [AGENTS.md](../AGENTS.md) in full before making any changes. It is the canonical instruction set shared by all AI coding agents in this repository.

## Non-negotiable rules (quick summary)

- **Gate:** `pnpm check` (build, typecheck, lint, test, eval + `adr:check`) must pass before committing.
- **DuckDB:** never share a connection across overlapping queries; use `runQueryAll` (fresh connection per query, closed in `finally`).
- **SQL:** no regex rewriting of generated SQL; pass a validated `tableAlias`; numeric aliases, never interpolated entity IDs. No `USING SAMPLE` on filtered selects.
- **Env vars:** normalize with `.trim() || undefined`; guard non-object JSON bodies so they return 400, never 500.
- **Tests:** pair oracle parity with independent domain invariants, assert exact counts, and add each fixed bug class to `packages/eval/src/run-eval.ts`.
- **ADRs:** follow `docs/adr/0000-template.md` and register each in `docs/adr/INDEX.md` and under its areas in `docs/ARCHITECTURE.md`.
