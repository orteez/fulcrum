# Fulcrum

[![CI](https://github.com/orteez/fulcrum/actions/workflows/ci.yml/badge.svg)](https://github.com/orteez/fulcrum/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Self-hostable basketball lineup analytics. Ask a question such as "Jokic without Murray in the 4th quarter" and Fulcrum compares the minutes that match with the minutes that don't: ratings, shot chart, teammate chemistry and stint timeline. Every difference is shown with its uncertainty, and differences the data cannot support are marked as noise.

It runs as one container with no external services or API keys. The data model also supports other sports; ice hockey works through the API ([ADR-0025](docs/adr/0025-second-sport-ice-hockey.md)).

> **The bundled numbers are synthetic.** They are generated, attached to real player and team names, and are not NBA statistics. No real data ships with the project; you can [load your own](docs/DATA.md).

## Quick start

With Docker:

```bash
docker compose up --build    # then open http://localhost:3001
```

From source, with Node 22 or later and pnpm 10:

```bash
pnpm install
pnpm dev                     # then open http://localhost:5173
```

The first start generates the synthetic dataset, which takes roughly 10-25 seconds.

## What it does

- **Questions in plain English**, compiled by a local, deterministic parser into a query you can see, edit, undo and share as a URL. An LLM is optional and never computes statistics.
- **With/without comparisons**: split card, shot-zone court, percentile strip, chemistry graph and stint timeline.
- **Honest uncertainty**: 95% intervals, correction for multiple comparisons, and "no data" that is never shown as zero.
- **Checked results**: the SQL engine is compared with an independent TypeScript implementation on every CI run.
- **Exports**: CSV, JSON, Parquet, and SVG or PNG cards.

## Documentation

| Read this | For |
| --- | --- |
| [Architecture](docs/ARCHITECTURE.md) | How it fits together, and the critical areas with their code, ADRs and tests |
| [Decision records](docs/adr/INDEX.md) | Why it is built this way |
| [Operations](docs/OPERATIONS.md) | Deploying, configuring and securing a server |
| [Real data](docs/DATA.md) | Ingesting play-by-play or bringing your own Parquet |
| [HTTP API](docs/API.md) | Endpoints and export format |
| [Evaluation](docs/EVALUATION.md) | Quality gates, performance measurements and CI |
| [Contributing](CONTRIBUTING.md) | Setup, workflow and what a pull request needs |

## Development

```bash
pnpm install
pnpm seed        # Idempotent atomic seed of ./data (--force to regenerate)
pnpm adr:check   # Validate ADRs, INDEX.md, the critical-area map and doc paths
pnpm test        # vitest, straight from source: no build needed on a fresh clone
pnpm typecheck   # src AND test files, from source (tsconfig.test.json per package)
pnpm check       # Run build, typecheck, lint, test, and all eval gates
pnpm dev         # Run API (:3001) + Vite dev server (:5173)
```

`pnpm build` (core, engine, ingest, api, web, eval, in that order) is only needed for `pnpm dev`, the Docker image and the emitted `dist/`; tests, type-checking and `pnpm eval` resolve `@fulcrum/*` to package `src/`, so a stale `dist/` can never make them test old code. Test files are type-checked but not emitted to `dist/`.

## Project status

Version 0.1, developed in the open. There are no published packages or releases yet, and the API may change. Known limits are listed under "Trade-offs" in each [decision record](docs/adr/INDEX.md).

## Security

Fulcrum has no authentication; read [Before you expose it](docs/OPERATIONS.md#before-you-expose-it) first. Report vulnerabilities as described in [SECURITY.md](SECURITY.md), not in a public issue.

## License

[MIT](LICENSE). The license covers this project's code and documentation, not any data you load into it.

Fulcrum is an independent project, not affiliated with or endorsed by the NBA, its teams or its players. Names are used only to identify them.
