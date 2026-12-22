# ADR-0004: Cloud-Agnostic Single-Container Docker Self-Hosting

- **Status:** Accepted (amended by ADR-0017, ADR-0018)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** delivery

> **Amended by ADR-0017/0018:** the image now installs production dependencies only, runs read-only with a named data volume, a 120s health `start-period`, and `pnpm seed`/`node packages/engine/dist/seed.js` as the production init step; compose passes the full governance env surface and binds to loopback by default.

## Context

The platform owner explicitly opted out of cloud vendor lock-in (e.g., Firebase/GCP managed services) in favor of portable self-hosting on any container runtime.

## Decision

Package Fulcrum as a multi-stage `node:22-bookworm-slim` Docker image running as non-root user `node`. In production, Fastify serves both the stateless `/api/*` endpoints and the compiled Vite SPA (`STATIC_DIR`) on port `3001`, auto-seeding ZSTD Parquet files when `DATA_DIR` is empty.

Expose idempotent `GET` equivalents for both `/api/query?ast=...` and `/api/nl-to-ast?q=...` alongside `POST` routes so queries are CDN/proxy-cacheable and bookmarkable.

## Consequences

### Positive
- Single command (`docker compose up --build`) runs the entire stack locally, on a VPS, or on Kubernetes/Fly.io/Railway with zero code changes.
- Non-root runtime and targeted `chown -R node:node /app/data` keep rebuilds fast (`< 1s` permission layer).

### Trade-offs
- Native `@duckdb/node-api` bindings require a glibc-based Linux image (`bookworm-slim` rather than Alpine musl).

## Measurables & Verification

- `docker build -t fulcrum:local .` exits `0`.
- Smoke container passes `GET /api/health` (`200 OK`), `GET /` (`200 OK`), and `POST /api/query` (`200 OK`, `< 100ms`).
