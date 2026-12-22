# ADR-0007: OLAP Correctness Invariants, Connection Isolation & Regression Gates

- **Status:** Accepted (amended by ADR-0023)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** cohort-engine, resource-governance

> **Amendment:** the fetch guard of decision 6 now lives in the session controller (ADR-0023).

## Context

A codebase review following the initial release and ADR-0006 visualization additions surfaced subtle correctness, concurrency, and operational issues across the OLAP layer, NL compiler, Docker config, and multi-tab UI:

- Stint-only range filters (`duration_sec`, `possessions`) crashed event-table queries with HTTP `400`.
- Asymmetric context flags (`b2b`, `rest_adv`, `vs_top10_def`, `vs_top10_off`) were stored only from the offense's perspective, silently skewing defensive ratings in both SQL and the reference oracle.
- ON vs OFF shot splits compared subject-only shots (ON) against full-team shots (OFF), distorting shot-diet deltas, `Rim%`, and Outlier Fingerprint `shotShare`.
- DuckDB `USING SAMPLE` ran before cohort predicates, starving the shot chart overlay of dots.
- Concurrent queries shared a single `DuckDBConnection`, and overlapping browser requests lacked cancellation/sequence guards.
- Docker Compose empty-string env vars (`""`) bypassed `??` defaults for the optional LLM compiler, `w/` failed `\b` word-boundary matching in the NL parser, and `pnpm dev` failed on fresh clones before libraries were built.

## Decision

1. **Dual-perspective stint context flags:** Add optional `defense_context_flags` to `StintSchema`, emit defender-perspective flags in `generator.ts` without perturbing PRNG sequence, filter defense queries and chemistry pairs against `defense_context_flags`, and derive fallback values in `FulcrumQueryRunner.create()` when loading legacy `stints.parquet` files.
2. **Event/stint filter parity:** Materialize missing parent-stint `duration_sec` and `possessions` columns onto `events` during DuckDB boot (and join via `stint_id` in the reference oracle).
3. **Per-query DuckDB connection isolation:** Replace the shared `this.conn` with isolated per-query connections (`runQueryAll`) closed in `finally`.
4. **Deterministic post-filter sampling:** Sample shot chart dots per cohort inside subqueries using `ORDER BY hash(event_id) LIMIT 260`.
5. **ON/OFF population symmetry & `subject_attempts`:** Aggregate team shots on both sides of ON vs OFF splits for zone deltas and `Rim%`, while separately counting `subject_attempts` for player-level `shotShare`.
6. **Alias-safe SQL & hardened API/NL/UI contracts:** Pass validated `tableAlias` directly into the SQL compiler, use numeric chemistry node aliases, normalize `LLM_*` env vars with `.trim() || undefined`, guard non-object `POST /api/ribbons` payloads, fix punctuation boundaries in the NL compiler, and guard React fetches with a monotonic request id + `AbortController` (originally `requestSeqRef` + `activeTabRef` in `App.tsx`; now `createRequestGuard`, see ADR-0023).
7. **Persistent engineering rules (`AGENTS.md`) & expanded gates:** Record reusable building patterns and testing invariants in root `AGENTS.md`, add targeted regression tests across `core`, `engine`, and `api`, and expand the `pnpm eval` "Oracle Accuracy Audit" gate from 12 to 14 oracle cases including `vs_top10_def`, `duration_sec`, and `rimFreq` parity.

## Consequences

### Positive
- Eliminates shared-connection race conditions while keeping p95 OLAP latency well under the 100ms gate (about 19ms when this ADR was written; the gate, not that number, is the contract).
- Preserves backward compatibility with legacy Parquet datasets missing `defense_context_flags` or denormalized event columns.
- Breaks shared SQL/oracle blind spots via independent domain-invariant assertions and permanent `pnpm eval` cases.
- Codifies project building and testing patterns in `AGENTS.md` for future contributors and coding agents.

### Trade-offs
- Opening per-query DuckDB connections adds minor per-call overhead (still well under the 100ms p95 budget; revisit with a small connection pool only if query latency approaches thresholds).
- Storing `defense_context_flags` alongside `context_flags` slightly increases `stints.parquet` size, offset by ZSTD compression.

## Measurables & Verification

- `pnpm eval` gate "OLAP Latency": `p95 < 100ms` with isolated per-query connections.
- `pnpm eval` gate "Oracle Accuracy Audit": `14/14 (100.0%)` exact parity including `vs_top10_def`, `duration_sec`, and `rimFreq`.
- `pnpm eval` gate "ADR Governance Audit": every ADR valid & indexed.
- Unit & regression tests cover concurrency (12 overlapping queries), legacy `stints.parquet` loading, ON/OFF team-shot parity & `shotShare` bounds, 260-dot post-filter sampling, empty/whitespace LLM env vars, malformed JSON bodies, and `w/` NL polarity permutations.
