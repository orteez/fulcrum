# ADR-0012: Stateless Fastify API Contract

- **Status:** Accepted
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering

> **Amended by ADR-0017/0018:** `/api/health` now also reports `dataset.source`/manifest version and runs `SELECT 1` (`503` when DuckDB is unreachable); the AST is parsed once at the edge with schema limits, roster/overlap checks and bounded `issues`; `sqlPreview` is omitted unless `EXPOSE_SQL_PREVIEW=1`.

## Context

The web UI, shared links, scripts, and the eval suite all need the same query capabilities. The API must be easy to self-host behind any proxy, horizontally scalable without shared session storage, and strict about malformed input, since request bodies flow into SQL compilation.

## Decision

Serve a small, stateless HTTP API from `packages/api/src/app.ts` (`buildApp`) using **Fastify** with `@fastify/cors`:

| Route | Methods | Input | Purpose |
| --- | --- | --- | --- |
| `/api/health` | GET | — | Liveness, dataset stats, whether the LLM compiler is enabled |
| `/api/meta` | GET | `?sport=` | Sport plugin metadata, teams, players, presets, dataset stats |
| `/api/nl-to-ast` | GET, POST | `?q=` / `{ query, sport }` | NL → `QueryAST` compile (ADR-0003) |
| `/api/query` | GET, POST | `?ast=` / `QueryAST` | WOWY split result (ADR-0009) |
| `/api/chemistry` | GET, POST | `?ast=` / `QueryAST` | Chemistry graph (ADR-0006) |
| `/api/ribbons` | GET, POST | `?ast=&gameId=` / `QueryAST` or `{ ast, gameId }` | Stint ribbons (ADR-0006) |

- **No server-side state:** each request carries its full query (`QueryAST` body or base64url `ast` param, ADR-0008). The only process state is the read-only DuckDB dataset and precomputed baselines.
- **GET mirrors POST:** every query route accepts a URL-encoded GET form so results are bookmarkable and cacheable by proxies.
- **Validate at the edge, 400 on bad input:** bodies are parsed with Zod (`QueryASTSchema`, `NlRequestSchema`); non-object JSON bodies are rejected before property access. Validation and execution errors return `400` with an `error` message (and Zod `issues` where available), never `500`.
- **Presets live server-side** (`presets.ts`) and ship through `/api/meta`, so the UI has no hard-coded queries.
- **Configuration by environment:** `DATA_DIR`, `STATIC_DIR`, `PORT`, `HOST`, and optional `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` (empty strings normalized to unset, ADR-0007). When `STATIC_DIR` exists, the same process serves the built SPA (ADR-0004).

## Consequences

### Positive
- Any replica can serve any request; scaling is a matter of running more containers with the same data.
- The eval suite and tests exercise the real app via `app.inject` without network setup.
- Input that fails validation never reaches the SQL compiler.

### Trade-offs
- CORS is open (`origin: true`), which is fine for a read-only analytics API on public synthetic data but must be tightened before serving private or licensed data. (addressed in ADR-0015)
- Mapping execution errors to `400` hides genuine server faults behind client-error codes; structured logging should distinguish them if the API is exposed publicly. (addressed in ADR-0015)
- No authentication or rate limiting; these belong in a reverse proxy for now. (addressed in ADR-0015)

## Measurables & Verification

- `pnpm eval` Gate #4 (API End-to-End Audit): `100%` route pass rate and `< 100ms` per call.
- `api.test.ts` covers route contracts, `GET`/`POST /api/query` parity, `400` on invalid ASTs, invalid `ast` tokens, and non-object JSON bodies, and whitespace-only `LLM_API_KEY` disabling the LLM compiler.
