# ADR-0015: API Error Semantics & Edge Hardening

- **Status:** Accepted
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering

> **Superseded in part by ADR-0018:** the rate limiter now keys on the matched route (not the raw URL), carries CORS headers on 429, is size-bounded, has a stricter `/api/nl-to-ast` bucket and `TRUST_PROXY`; Zod issues are flattened to <= 10 `{path,message}`; timeouts map to `504`, a full queue to `503` + `Retry-After`.

## Context

ADR-0012 left three documented trade-offs in the stateless Fastify API: every execution error was mapped to `400` (hiding genuine server faults and leaving them unlogged), CORS was unconditionally open (`origin: true`), and there was no body-size cap or rate limiting. Before the API is exposed beyond a trusted reverse proxy, clients must be able to tell "your request is wrong" from "our engine failed", operators must see the real failure, and the process must resist trivially oversized or abusive traffic without adding dependencies.

## Decision

Harden `packages/api` with a single error-classification path and three opt-in edge controls. All env vars are normalized with `.trim() || undefined` (ADR-0007); malformed numeric/level values fail fast at startup instead of silently disabling a control.

1. **Typed error semantics** (`errors.ts`, `app.ts`)
   - Routes no longer wrap engine calls in `try/catch -> 400`. They throw `BadRequestError` (subclass of `ApiError`) for client faults and let everything else propagate to one `setErrorHandler`.
   - `classifyError` maps by **class/status, never message text**: `ApiError` and `ZodError` -> `400` (with Zod `issues`); Fastify-originated 4xx (malformed JSON, `413`, `415`) keep their status; anything else -> `500` with body `{ "error": "Internal Server Error", "requestId": "<id>" }`.
   - Client-correctable engine preconditions that previously surfaced as engine `Error`s (unknown `subjectPlayerId`, unknown sport plugin) are checked at the API edge before DuckDB is touched, so they remain `400`.
   - `500`s are logged at `error` level via the request logger with the full error (message, stack, SQL) and are never echoed to the client. 4xx are logged at `info`.
2. **Request correlation:** every response (including `400/413/429/500`) carries `x-request-id`. A caller-supplied `x-request-id` is honored only if it matches `^[A-Za-z0-9._-]{1,64}$`; otherwise a UUID is minted. The id is also the Fastify log `reqId`.
3. **Logging:** Fastify's logger is enabled; level from `LOG_LEVEL` (`fatal|error|warn|info|debug|trace|silent`). Default is `info`, or `silent` when `NODE_ENV=test`/`VITEST` is set.
4. **CORS allowlist:** `CORS_ORIGINS` is a comma-separated list of exact origins. Listed origins get `Access-Control-Allow-Origin`; others get no CORS headers (the browser blocks the response; the server still processes the request, so CORS is not an access control). **Unset, blank, or containing `*` keeps the previous permissive behavior (reflect any origin)** for the public synthetic-data default.
5. **Body limit:** `bodyLimit` defaults to `256 KiB` (`BODY_LIMIT_BYTES` to override); larger POST bodies return `413`. Legitimate `QueryAST` payloads are well under 10 KiB.
6. **Rate limiting:** a dependency-free in-process fixed-window limiter (`rate-limit.ts`) keyed on `req.ip`, enabled by `RATE_LIMIT_PER_MIN` (`0`/unset = disabled). It applies to `/api/*` except `/api/health`, returns `429` with `Retry-After` (whole seconds to window reset) and sweeps expired windows at most once per window so memory is bounded by active clients.

## Consequences

### Positive
- Clients and monitors can distinguish `4xx` (fix the request) from `5xx` (page someone); engine failures are no longer misreported as bad input.
- No stack traces, SQL, or file paths reach clients; operators correlate a client-reported `requestId` to the logged error.
- Edge controls are opt-in with unchanged defaults, so existing self-hosted deployments and the web app keep working.
- No new runtime dependencies.

### Trade-offs
- The API-edge precondition checks (known subject, known sport) duplicate two checks the engine also performs; a new engine-side *client* error would surface as `500` until a matching check or typed error is added. Engine-level typed errors would be the cleaner long-term fix but are out of scope here (`packages/engine` unchanged).
- The rate limiter is per process and per `req.ip`: behind a reverse proxy without Fastify `trustProxy`, all clients share the proxy's IP, and with N replicas the effective ceiling is N x the limit. Strict quotas and authentication still belong in the proxy/gateway.
- CORS allowlisting only governs browsers; it is not authentication. Serving private or licensed data still requires an auth layer.
- Fixed windows permit up to 2x the limit in a burst straddling a window boundary; acceptable for abuse protection.

## Measurables & Verification

- `packages/api/src/__tests__/api.test.ts` covers: `400` vs `500` split (runner stubbed to throw across `query`/`chemistry`/`ribbons`, asserting no `SELECT`/path/stack leakage and that the error is logged), `413` (default and configured limits), `429` + `Retry-After` with `/api/health` exempt and limiter disabled by default, CORS allowlist vs permissive default, `x-request-id` minting/echo/sanitizing, `classifyError` by class, and env normalization (`""`, `"   "`) / malformed-value rejection.
- The `pnpm eval` "API End-to-End Audit" gate additionally asserts an unknown-subject query returns `400` and that responses carry `x-request-id` (still `100%` pass, `< 100ms` per call).
