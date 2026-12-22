# ADR-0014: Continuous Integration & Docker Smoke Test

- **Status:** Accepted (amended by ADR-0017, ADR-0026)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** delivery

> **Amendments:** the smoke test also runs the hardened container and kills it mid-seed (ADR-0017), and a second workflow, `nightly-scale.yml`, runs the scale benchmark outside `pnpm check` (ADR-0026).

## Context

`AGENTS.md` requires `pnpm check` (build, typecheck, lint, test, eval, plus `adr:check` via the eval ADR gate) before every commit, but nothing enforced it server-side. Separately, ADR-0004 promises that the single-container Docker image serves the API and SPA on `:3001`, yet the `Dockerfile` (multi-stage, runtime copy of selected `dist`/`node_modules` paths) can break without any workspace test failing, for example when a runtime file is missing from the final stage or first-boot Parquet generation fails.

## Decision

Add a GitHub Actions workflow, `.github/workflows/ci.yml`, triggered on `pull_request` and on pushes to `main`, with two independent jobs (the nightly benchmark is separate, ADR-0026):

1. **`check`**: Node 22, pnpm resolved from the `packageManager` field of `package.json` (via `pnpm/action-setup`, no duplicated version), pnpm store cached through `actions/setup-node`, `pnpm install --frozen-lockfile`, then `pnpm check`. `eval-report.json` is uploaded as an artifact with `if: always()` so failing gates stay inspectable.
2. **`docker-smoke`**: runs `scripts/docker-smoke.sh`, which builds the `Dockerfile`, runs the container on a free loopback port, waits for `GET /api/health` to return `200`, asserts `GET /` returns `200` (static SPA) and `POST /api/query` with a minimal valid `QueryAST` (`subjectPlayerId: nikola_jokic`) returns `200`, and always removes the container (dumping its logs on failure).

The smoke logic lives in a standalone script rather than inline YAML so developers can run the identical check locally. The workflow adds no repository dependencies, uses read-only `contents` permission, and cancels superseded runs per ref.

## Consequences

### Positive
- Every PR is gated on the same command developers are required to run locally, so `AGENTS.md` rules are enforced rather than advisory.
- Dockerfile or runtime-image regressions (missing files, broken first-boot seeding, SPA not served) fail CI instead of surfacing at deploy time.
- The smoke script is reproducible locally and parameterised (`IMAGE_TAG`, `HOST_PORT`, `WAIT_TIMEOUT`, `SKIP_BUILD`).

### Trade-offs
- The Docker job performs a full image build plus first-boot dataset generation (about 1.5 minutes locally); it runs in parallel with `check` so wall-clock cost is bounded, and a `WAIT_TIMEOUT` of 180s with a 20-minute job timeout prevents hangs.
- `pnpm eval` latency gates (`p95 < 100ms`) run on shared CI runners and may be noisier than on a developer machine; the uploaded `eval-report.json` provides the evidence for triage.
- The smoke `POST /api/query` checks only the status code, not result values; numerical correctness remains the job of the oracle parity gates in `pnpm eval`.

## Measurables & Verification

- `check` job exit status equals `pnpm check` (build, typecheck, lint, test, `pnpm eval` including the ADR governance gate and `pnpm adr:check` parity).
- `eval-report.json` artifact present on every `check` run, including failures.
- `scripts/docker-smoke.sh` exits `0` only if `/api/health`, `/`, and `POST /api/query` each return `200`; the container is removed on every exit path.

## Amendment (2026-12-21): build-independent tests, type-checked tests, no test code in the image

- `pnpm test` aliases `@fulcrum/*` to package `src/` in `vitest.config.ts`, `pnpm typecheck` uses per-package `tsconfig.test.json` (`paths` to sibling `src/`, test files included), and `pnpm eval` runs through `tsx --tsconfig tsconfig.test.json`. A fresh `git clone` + `pnpm install --frozen-lockfile` + `pnpm test` therefore works without a prior build (previously 35 of 53 test files failed and `tsc` failed with TS7006 until `pnpm build`), and a stale `dist/` can no longer make tests exercise old code. `pnpm check` still builds first, so the emitted `dist/` that the Docker image ships is compiled on every run.
- Test files were never type-checked before (`tsconfig.json` excluded them and vitest strips types); real type errors had accumulated. `tsconfig.test.json` closes that, and `tsconfig.json` now also excludes `src/**/__tests__/**` so `oracle-helpers` and test fixtures are no longer emitted into `dist/` (and the Docker image).
- CI runtime note: `eval` seeds a temp data directory (roughly 10-25 s at the default scale depending on CPU and load) instead of reusing `./data`, which also makes CI independent of any cached dataset.
