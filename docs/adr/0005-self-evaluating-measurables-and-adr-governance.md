# ADR-0005: Self-Evaluating Measurables & Automated ADR Governance

- **Status:** Accepted (amended by ADR-0030)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** delivery

> **Amendment (ADR-0030):** every record also declares its critical areas, checked against the map in `docs/ARCHITECTURE.md`, and the path scan covers all of `docs/` plus the root contributor guides.

## Context

Fast agentic iteration risks silent regressions in OLAP latency, SQL-to-domain accuracy, NL compilation fidelity, and drifting architectural documentation if checks are manual or disconnected from the build.

## Decision

Maintain a first-class `@fulcrum/eval` workspace package (`pnpm eval`) executed inside `pnpm check` that emits structured machine-readable measurables (`eval-report.json`) and fails with a non-zero exit code if any gate drops below threshold.

Enforce Architecture Decision Records (`docs/adr/`) with an automated validator (`pnpm adr:check`, also run as the "ADR Governance Audit" eval gate) verifying:
- Sequential 4-digit IDs (`0001..000N`) with no gaps or duplicates
- Required metadata (`Status`, `Date`) and required sections (`Context`, `Decision`, `Consequences`, `Measurables & Verification`)
- Bidirectional parity between files in `docs/adr/` and links inside `docs/adr/INDEX.md`
- A `Status` of `Proposed`, `Accepted`, `Accepted (amended by ADR-XXXX, …)`, `Deprecated` or `Superseded by ADR-XXXX`; every record named there exists and is not the record itself, and the `INDEX.md` Status column equals the file (added 2026-12-21)
- Every concrete backticked `packages/...` or `apps/...` path mentioned in an ADR or in `INDEX.md` exists in the repository (globs, placeholders such as `<name>`, and lines that say a file was removed/deleted/renamed are skipped), so records cannot silently point at files that no longer exist (added 2026-12-21)

## Consequences

### Positive
- Every pull request and agent iteration produces comparable quantitative metrics alongside up-to-date architectural rationale.

### Trade-offs
- Adding a new ADR requires updating `docs/adr/INDEX.md` in the same commit; `pnpm adr:check` catches omissions immediately.

## Measurables & Verification

- `pnpm adr:check` exits `0` with `100%` ADR index coverage and zero formatting violations.
- `pnpm check` runs `build && typecheck && lint && test && eval` and must exit `0` before commit/push.

## Amendment (2026-12-21): gate hardening from a mutation-testing review

An independent review mutated the code and found gates that stayed green. The harness now guarantees:

- **ADR path check also covers guide docs.** The concrete `packages/...` / `apps/...` path scan runs over `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `README.md` and `.github/copilot-instructions.md` as well as ADRs (it found `AGENTS.md` citing a simulations file in the wrong directory).
- **NL gate is exact.** Every golden case must parse exactly (`nlExact === total`); the only exception list is `NL_EXPECTED_FAILURES` in `run-eval.ts` (empty by default; a listed case that starts passing also fails, so the list cannot go stale). The former `>= 95%` ratio let one wrong golden parse pass.
- **Power, not only false alarms.** "Null Simulation & Coverage" includes a seeded known-shift scenario (`simulateKnownShiftDetection`): BH must flag a real +8/-5 point make-probability shift at offRtg >= 50% and mean(off, net, eFG%) >= 60%. Bonferroni in place of BH measures 41% / 53% and fails; a never-flag regression fails too.
- **Calibrated constants.** "Expected-Rating SE Calibration" checks `X_RATING_SIGMA` against the pooled SD of generator expected points (within 3%) and `X_NET_RATING_SIGMA` against the empirical SD of expected-net-rating differences between disjoint cohorts (ratio in (0.95, 1.05)); tests also pin the literal values (46/65/18, 112/158).
- **Dataset content golden** (ADR-0010 amendment).
- **Latency gates are statistics, not samples.** All latency gates use `measureLatencyP95` (`packages/eval/src/latency.ts`): warm-up discarded, p95 over repeated samples, one bounded retry. Functional vitest tests carry only generous sanity bounds. An artificially slowed `runQueryAll` (+100 ms) still fails the OLAP, API and chemistry/ribbons gates.
- **Hermetic eval.** `pnpm eval` seeds a temp data dir unless `DATA_DIR` is set.
- **Oracle independence is enforced** by an import-graph test (`packages/engine/src/__tests__/oracle-independence.test.ts`).
