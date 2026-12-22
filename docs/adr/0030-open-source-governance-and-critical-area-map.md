# ADR-0030: Open-Source Governance & the Critical-Area Map

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering
- **Areas:** delivery

## Context

The repository was public but had no license, so nobody outside had the right to use it, and no contribution or vulnerability-reporting instructions. A newcomer also had 29 decision records and no way to tell which ones govern the code they are about to change. `INDEX.md` orders records by number, not by subject. Reading the records against the code turned up eight with statements that a later change had overtaken (for example, ADR-0016 still said an invalid cache size falls back to the default, while the code refuses to start).

## Decision

1. **License: MIT**, for code and documentation. It does not cover data. Contributions are accepted under the same license, with no contributor agreement.
2. **Real data stays out of the repository.** Fixtures are fabricated. The bundled dataset is synthetic and labelled as such (ADR-0010).
3. **One critical-area map**, `docs/ARCHITECTURE.md`. Ten areas, each with what it guarantees, how it fails, its code, records, tests and gates.
4. **Every record declares its areas** in an `Areas` metadata line. `pnpm adr:check` requires the line, rejects unknown areas, and fails unless each area's `ADRs` line in the map lists exactly the records that declare it. This amends ADR-0005.
5. **The path check covers all of `docs/`** and the root contributor guides, so moved files cannot leave dead references in them.
6. **An overtaken statement is corrected where it stands**, and the record's `Status` names the record that changed it. A note at the top alone is not enough when the body still says the opposite.
7. **Vulnerabilities are reported privately** through GitHub's private vulnerability reporting (`SECURITY.md`).
8. The README is a front page. Reference material lives in `docs/`.

## Consequences

### Positive
- Others may use, change and redistribute the project.
- A contributor can go from a file to the decisions and tests that protect it, and the link between records and areas cannot drift unnoticed.

### Trade-offs
- A new record needs its area added in two places; the check names the one that is missing.
- The check proves that records and map agree, not that either is complete. A new source file outside every listed path is not reported, and the test and gate names in the map are only checked where they are paths.
- MIT has no explicit patent grant.
- Private reporting is a repository setting that the check cannot see. An owner has to enable it.

## Measurables & Verification

- `pnpm adr:check` and the `pnpm eval` gate "ADR Governance Audit" pass with every record mapped.
- `packages/eval/src/adr-validator.test.ts` proves the check fails on a missing `Areas` line, an unknown area, a record missing from the map, a record listed under an area it does not declare, a missing map, and a dead path in `docs/`.
