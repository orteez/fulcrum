# Fulcrum API Agent Guide

These rules add to the root `AGENTS.md`, which also applies here. The numbers match the root guide.

## Building Patterns

13. **Key limiters on the matched route, never the raw URL**
    - Rate limit via `req.routeOptions.url` (post-normalization) in a hook registered AFTER `@fastify/cors`; exempt only the exact `/api/health` route; count unmatched requests. Never test `req.raw.url` / `req.url` prefixes for security decisions (`/%61pi/query` and absolute-form request lines defeat them).
    - Trust `X-Forwarded-For` only through the normalized `TRUST_PROXY` option; keep limiter maps size-bounded.

30. **The public contract is generated, exports are honest, metrics labels are bounded (ADR-0027)**
    - Request schemas in `packages/api/src/openapi.ts` come from the Zod schemas the routes use (`request-schemas.ts`); result schemas are hand-maintained and must validate against real responses of every endpoint (`contract.test.ts`, `API Contract Audit` gate). A new route must appear in the spec or the coverage test fails.
    - Every exported delta row carries `se`, `ci95Low`, `ci95High`, `distinguishable`, `noData`; no-data cohorts/deltas are empty cells or null (never `0`), scopes and warnings travel with the rows, and Parquet is written only inside `runner.runGoverned`. Export is an expensive route: strict limiter bucket and a row cap.
    - Metrics `route` labels come from `req.routeOptions.url` intersected with the registered route set (`unmatched`/`static` otherwise); never label by raw URL, query string, id or any client text.
