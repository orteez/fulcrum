# ADR-0005: Self-Evaluating Measurables & Automated ADR Governance

- **Status:** Accepted
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering

## Context

Fast agentic iteration risks silent regressions in OLAP latency, SQL-to-domain accuracy, NL compilation fidelity, and drifting architectural documentation if checks are manual or disconnected from the build.

## Decision

Maintain a first-class `@fulcrum/eval` workspace package (`pnpm eval`) executed inside `pnpm check` that emits structured machine-readable measurables (`eval-report.json`) and fails with a non-zero exit code if any gate drops below threshold.

Enforce Architecture Decision Records (`docs/adr/`) with an automated validator (`pnpm adr:check`, also run as the "ADR Governance Audit" eval gate) verifying:
- Sequential 4-digit IDs (`0001..000N`) with no gaps or duplicates
- Required metadata (`Status`, `Date`) and required sections (`Context`, `Decision`, `Consequences`, `Measurables & Verification`)
- Bidirectional parity between files in `docs/adr/` and links inside `docs/adr/INDEX.md`
- Every concrete backticked `packages/...` or `apps/...` path mentioned in an ADR or in `INDEX.md` exists in the repository (globs, placeholders such as `<name>`, and lines that say a file was removed/deleted/renamed are skipped), so records cannot silently point at files that no longer exist (added 2026-12-21)

## Consequences

### Positive
- Every pull request and agent iteration produces comparable quantitative metrics alongside up-to-date architectural rationale.

### Trade-offs
- Adding a new ADR requires updating `docs/adr/INDEX.md` in the same commit; `pnpm adr:check` catches omissions immediately.

## Measurables & Verification

- `pnpm adr:check` exits `0` with `100%` ADR index coverage and zero formatting violations.
- `pnpm check` runs `build && typecheck && lint && test && eval` and must exit `0` before commit/push.
