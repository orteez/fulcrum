# ADR-0011: pnpm Monorepo with Layered Package Boundaries

- **Status:** Accepted
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering

## Context

Fulcrum's schemas, AST, NL compiler, and chart transforms must run in both the browser and Node.js, while the OLAP engine depends on native DuckDB bindings that cannot be bundled into a web app. Without explicit boundaries, a browser import could pull in `@duckdb/node-api`, or the engine could start depending on UI code.

## Decision

Use a **pnpm workspace** (`pnpm-workspace.yaml`: `packages/*`, `apps/*`) with a strict, one-directional dependency graph:

```
@fulcrum/core   (isomorphic; only runtime dependency: zod)
   ↑        ↑
@fulcrum/engine (Node-only; @duckdb/node-api)      @fulcrum/web (React 19, D3, Vite)
   ↑
@fulcrum/api    (Fastify; engine + core)
   ↑
@fulcrum/eval   (measurables; api + engine + core)
```

- `@fulcrum/core` must stay free of Node built-ins and native modules so the web app can import it directly.
- `@fulcrum/web` depends only on `@fulcrum/core` and talks to the engine over HTTP.
- Libraries are compiled with `tsc` to `dist/` and consumed through `exports` (`types` + `import`). The root `build` script builds `core` → `engine` → `api` → `web` → `eval` in order, and `dev` builds `core` and `engine` before starting the API and Vite, so a fresh clone works (ADR-0007).
- Shared strict compiler settings live in `tsconfig.base.json` (`strict`, `noUncheckedIndexedAccess`, `isolatedModules`, `NodeNext`). One root `eslint.config.mjs` and one `vitest.config.ts` cover all packages.
- `pnpm check` is the single pre-commit gate: `build && typecheck && lint && test && eval` (the eval run includes the ADR governance gate).

## Consequences

### Positive
- Browser bundles never include native or Node-only code; the boundary is enforced by package dependencies, not convention.
- Pure logic in `core` (schemas, AST, NL compiler, chart transforms, metric layer, inference) is reused by the API, web and eval, so each chart/metric transform has one implementation. The SQL aggregation and the reference oracle deliberately remain two independent implementations of the raw cohort totals (ADR-0002).
- One lockfile and one command (`pnpm check`) verify the whole system.

### Trade-offs
- Libraries resolve from `dist/`, so library edits need a rebuild before dependents see them. `pnpm dev` builds once at startup, not on every change.
- Adding a new sport-specific or Node-only helper requires deciding its package up front; putting it in `core` is disallowed if it needs Node APIs.

## Measurables & Verification

- `pnpm build` and `pnpm typecheck` succeed across all 5 workspace packages.
- `@fulcrum/core/package.json` lists only `zod` as a runtime dependency; `@fulcrum/web/package.json` lists no `@fulcrum/engine` or `@fulcrum/api` dependency.
- `pnpm dev` starts successfully on a fresh clone with no prior build.
