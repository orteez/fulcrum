# Evaluation, performance and CI

## Evaluation gates (`pnpm eval`)

`pnpm eval` writes `eval-report.json` and exits non-zero if any gate fails. It is hermetic: it seeds its own temp data directory (set `DATA_DIR` to audit another one) and resolves `@fulcrum/*` from source. The authoritative thresholds live in `packages/eval/src/run-eval.ts` (each gate prints its own threshold in the scorecard); this list mirrors them.

**Latency policy.** Every latency gate is a p95 over repeated samples after a discarded warm-up, with one bounded retry of a failing attempt (`packages/eval/src/latency.ts`); no gate depends on one sample's `max`. A slowed query still fails them (an artificial +100 ms per DuckDB statement fails the OLAP, API and chemistry/ribbons gates in both attempts). Functional tests carry only generous sanity bounds.

- **OLAP Latency**: 50 diverse WOWY + context queries x 3 passes (150 samples, 5-query warm-up) - gate: `p95 < 100ms`
- **Query Result Cache**: warm vs cold latency over the 50 benchmark queries - gate: warm `p95 < 10ms`, `< cold p50 / 5`, and `100%` exact cache hits
- **Oracle Accuracy Audit**: 14 complex queries comparing DuckDB SQL vs the brute-force TypeScript oracle on raw team totals (12 fields x cohort x side, including `vs_top10_def`, `duration_sec`, `rimFreq`) - gate: `100%` exact parity
- **Oracle Raw-Total Property Test**: 100 seeded random valid ASTs, SQL vs oracle on `RawTeamTotals` before the metric layer - gate: `100%` exact
- **Null Simulation & Coverage** (ADR-0019): Delta Court vectors under a random split `<= 10%` (power `>= 85%`); BH any-flag under the null `<= 7%` with per-metric miss `<= 6.5%` (2500 trials); correlated offense/defense windows `<= 8%` / `<= 7%`; concentrated cohorts `0%` below 3 games, `<= 9%` at 3-5, `<= 7%` at 12; non-null interval coverage `>= 93%`; **BH power on a seeded known shift** (+8/-5 points of make probability): offRtg flagged `>= 50%` and mean(off, net, eFG%) `>= 60%` (Bonferroni in place of BH measures 41% / 53% and fails, as does a never-flag regression); pace `z` sd in `(0.93, 1.07)` with the legacy independent-sides SE still caught (`> 1.2`); TS% coverage `>= 93%`, Wilson `>= 93%`, game-cluster coverage `>= 92%`
- **Luck Calibration**: out-of-sample expected points over 5 seeds - gate: `|pooled z| < 2.5`, true-skill residual slope within `[-0.05, 0.3 x zone-only control]`, calibration slope in `(0.8, 1.2)`, shooter `z^2 < 1.5`, zero own-game leakage, stint xPts = shot xPts + `0.8 x FTA`
- **Expected-Rating SE Calibration**: the SE constants (`X_RATING_SIGMA 46`, `X_NET_RATING_SIGMA 65`, `PACE_SIGMA_PER_SQRT_POSS 18`) against generator stints - gate: pooled per-possession SD within `3%` of 46, and the empirical SD of expected-net-rating differences between disjoint cohorts over the claimed `65 / sqrt(poss)` in `(0.95, 1.05)`
- **Uncertainty Calibration Recovery** (ADR-0019): the `pnpm calibrate` estimator against a known truth - gate: rating and expected-rating sigma within `3%`, pace within `4%`; null false-flag rate in `(3%, 7%)` with the measured sigma and `> 10%` with the built-in one as a control
- **Dataset Content Golden** (ADR-0010): canonical sha256 of the seeded dataset (`generateNbaDataset(168 games, seed 20260421)`) equals the pinned `GOLDEN_DATASET_DIGEST`, `GENERATOR_VERSION` equals the golden's, and the evaluated data directory's manifest was written by this generator version
- **NL -> AST Compiler & URL Codec**: every one of the 31 golden queries must parse **exactly** (`nlExact === total`; the only exception is an explicit, reviewed `NL_EXPECTED_FAILURES` allowlist in `run-eval.ts`, empty by default), plus `100%` Zod-valid and lossless codec round trip and all 11 NL transparency cases (ADR-0020)
- **API End-to-End Audit**: Fastify route tests (incl. 400/500 split and request ids) on an uncached runner, 4 passes - gate: `100%` pass on every pass and `p95 < 100ms`
- **ADR Governance Audit**: sequential ADRs, metadata, sections, `INDEX.md` parity, agreement between each ADR's `Areas` line and the critical-area map in [ARCHITECTURE.md](ARCHITECTURE.md), and every concrete `packages/...` / `apps/...` path in an ADR, a file in `docs/` or a root guide exists (ADR-0005, ADR-0030) - gate: `100%`
- **Chemistry & Ribbons Audit**: `/api/chemistry` and `/api/ribbons` latency and pair oracle parity - gate: `p95 < 100ms` (10 samples after warm-up) and exact match
- **Real-data Ingestion Audit**: ingest the fabricated fixture, raw-total oracle parity, validator rejects damaged copies (ADR-0024) — gate: `100%`
- **Traded Player Identity Audit** (ADR-0028): on a traded-player fixture, ON + OFF equals the team's possessions in the tenure games, card FGA equals court shots, and oracle parity - gate: `100%`
- **API Contract Audit** (ADR-0027): OpenAPI coverage and response shapes, export round trip and no-data honesty, metrics cardinality - gate: `100%`
- **Second Sport (hockey) Audit** (ADR-0025): golden NL cases and raw-total oracle parity on the hockey dataset - gate: `100%`
- **Integrity & Governance Audit**: dataset integrity, AST/body limits, bounded errors, cache cardinality and limiter-bypass invariants (ADR-0017, ADR-0018) - gate: `100%` of invariants hold

Unit-level companions (vitest): `oracle-independence.test.ts` (the oracle and `oracle-helpers.ts` import no SQL compiler, runner, DuckDB or metric layer), `dataset-golden.test.ts` (content digest and SE calibration), and literal-value assertions for the rating-SE constants.

## Performance and scale

Measured with `pnpm eval:scale` (not part of `pnpm check`; see [ADR-0026](adr/0026-measured-scale-benchmark-and-scaling-decision.md) for hardware, DuckDB settings and the full tables). Defaults: DuckDB 1 GB / 4 threads, 8 query slots.

| Scale | Stints | Load | DuckDB RAM | Cold query p50 / p95 | Cold chemistry p50 / p95 | Cold 12-parallel mixed p95 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1x | 12k | 0.18 s | 22 MiB | 23 / 29 ms | 8 / 10 ms | 0.16 s |
| 10x | 121k | 0.70 s | 177 MiB | 80 / 126 ms | 20 / 27 ms | 0.61 s |
| league (30 teams, 17-man rosters) | 94k | 0.77 s | 134 MiB | 47 / 71 ms | 13 / 16 ms | 0.32 s |
| 50x | 605k | 2.6 s | 658 MiB | 323 / 505 ms | 45 / 56 ms | 2.6 s |

Repeated (cached) queries have a p95 of a few ms or less. Cold query latency still grows linearly with rows. Run it yourself:

```bash
pnpm eval:scale                                          # 1x, 10x and league, checked against packages/eval/scale-thresholds.json
SCALE_MULTIPLIERS=1,10,50 SCALE_REUSE_DATA=1 pnpm eval:scale   # bigger run, dataset kept for re-runs
```

A nightly job (`.github/workflows/nightly-scale.yml`) runs 1x, 10x and the league scenario and uploads `scale-report.json`.

## CI

GitHub Actions (`.github/workflows/ci.yml`) runs on every pull request and on pushes to `main`:

- **`check`**: Node 22 + the pnpm version pinned in `package.json` (`packageManager`), `pnpm install --frozen-lockfile`, then `pnpm check` (build, typecheck, lint, test, eval, ADR governance). `eval-report.json` is uploaded as a build artifact on every run.
- **`docker-smoke`**: builds the `Dockerfile`, starts the container with the hardened production flags (read-only root, `cap-drop ALL`, named volume), proves `SIGTERM` during the first-boot seed leaves a recoverable empty data dir, proves `SIGKILL` during the seed followed by `docker start` of the same container (same hostname, node as pid 1) recovers from the dead seeder's lock instead of waiting behind it, then waits for `GET /api/health`, then verifies `GET /` and `POST /api/query` return `200` and tears the container down.

Run the Docker smoke test locally (requires Docker; first boot generates the Parquet dataset, so allow a minute or two):

```bash
scripts/docker-smoke.sh
```

Set `SKIP_BUILD=1` to reuse an existing `IMAGE_TAG` (default `fulcrum:smoke`), or `WAIT_TIMEOUT=<seconds>` to adjust the health wait. See [ADR-0014](adr/0014-continuous-integration-and-docker-smoke.md).
