# ADR-0026: Measured Scale Benchmark & Scaling Decision

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering
- **Areas:** resource-governance

## Context

ADR-0002 promises that multi-season / league-wide deployments will "eventually partition by season or graduate to ClickHouse", but it was written without a single measurement beyond the default 12k-stint dataset: the `OLAP Latency` eval gate only runs at 1x, and the README only notes that seeding takes ~100s at 9x. There were no query, RAM or load numbers for larger data, so neither "we are fine to 50x" nor "we must move to a server engine" was a claim anyone could check.

## Decision

1. Add a **measured scale benchmark**, `pnpm eval:scale` (`packages/eval/src/scale-bench.ts`, pure report and threshold logic in `scale-report.ts`, query mix in `scale-workload.ts`). It is deliberately not part of `pnpm check` (seeding 50x takes ~10 minutes).
   - For each multiplier in `SCALE_MULTIPLIERS` (default `1,10`; `1,10,50` for the numbers below) it generates a deterministic dataset with the existing `writeDatasetToParquet({ games: 168 * N })` (no generator change was needed: the `games` option already scales the season without reordering RNG calls, so 1x output is untouched), then loads it with `FulcrumQueryRunner.create` and drives it through the production `QueryGovernor`.
   - Generation and serving run in separate child processes, so the serving process's RSS is not polluted by the generator's JS heap and a DuckDB out-of-memory cannot kill the orchestrator.
   - Measured per scale: rows, Parquet bytes, generate time, load time, RSS and `duckdb_memory()` after load, peak RSS, and p50/p95/max client-side latency for `query` (the 50 ASTs of the eval latency gate), `chemistry` and `ribbons` (17 ASTs each) and a mixed concurrent workload (12 parallel calls: 6 query, 3 chemistry, 3 ribbons), each **cold** (cache cleared) and **warm** (cache hit), plus counts of errors, timeouts (504) and overloads (503).
   - Knobs: `SCALE_MULTIPLIERS`, `SCALE_ITERATIONS` (3), `SCALE_DUCKDB_MEMORY_LIMIT`, `SCALE_DUCKDB_THREADS`, `SCALE_TIMEOUT_MS`, `SCALE_DATA_DIR`, `SCALE_REUSE_DATA=1` (local iteration), `SCALE_THRESHOLDS=off`. Output: `scale-report.json` and `scale-report.md` at the repo root (gitignored), including the machine's load average, because other jobs share developer machines.
2. Check results against `packages/eval/scale-thresholds.json` (upper bounds per multiplier, roughly 4-6x the numbers below) and run it nightly in `.github/workflows/nightly-scale.yml` (1x and 10x, report uploaded as an artifact, exit code non-zero on a violation).
3. **No scaling mode is implemented** (see "Decision on a scaling mode"). Performance and scale claims in docs and reviews must cite a measurement from this benchmark (`AGENTS.md` rule 29).

## Measurements

Hardware: AMD Ryzen 5 PRO 6650U, 12 logical CPUs (`nproc` = 12), 30 GiB RAM, Linux 7.2, Node v26.13.1, **DuckDB v2.0.1** (`@duckdb/node-api` 2.0.1-r.2). DuckDB limits: the production defaults (`memory_limit` 1GB, `threads` `min(4, cores)` = 4, 8 concurrent slots, 64 queue, 10 s deadline, 5 s queue wait). 3 iterations. The machine was shared with other agents running builds and tests; load average while the 50x run was measured climbed from about 1.9 to 9 (1-minute), so treat latencies as upper-ish bounds with noise of tens of percent.

| Scale | Stints | Events | Parquet | Generate | Load | RSS after load | Peak RSS | DuckDB memory |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1x | 12,096 | 26,735 | 0.5 MiB | 8.9 s | 0.14 s | 178 MiB | 463 MiB | 22 MiB |
| 10x | 120,960 | 266,925 | 4.7 MiB | 88.7 s | 0.45 s | 342 MiB | 575 MiB | 177 MiB |
| 50x | 604,800 | 1,336,069 | 23.1 MiB | 575 s | 1.05 s | 980 MiB | 1,278 MiB | 865 MiB |

Latency, p50 / p95 / max in ms (client-side, through the governor):

| Scale | query cold | query warm | chemistry cold | ribbons cold | mixed x12 cold | mixed x12 warm |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1x | 27.8 / 38.0 / 49.7 | 0.5 / 0.8 / 3.8 | 32.6 / 37.4 / 40.1 | 11.5 / 14.7 / 25.9 | 201 / 458 / 466 | 1.2 / 4.1 / 4.8 |
| 10x | 151 / 276 / 323 | 0.7 / 1.2 / 2.6 | 255 / 368 / 419 | 36.0 / 49.5 / 61.9 | 1,068 / 1,478 / 1,510 | 1.2 / 4.3 / 5.2 |
| 50x | 713 / 1,418 / 1,951 | 0.6 / 0.7 / 2.4 | 639 / 871 / 1,033 | 106 / 167 / 167 | 5,366 / 6,659 / 7,657 | 4.8 / 1,122 / 1,694 |

Outcomes: 1x and 10x had 0 errors, 0 timeouts, 0 overloads. At 50x the mixed cold workload shed **20 requests with 503** (a queued request waited more than `MAX_QUEUE_WAIT_MS`), 0 timeouts, 0 errors; the 20 shed calls are also what produce the 50x "warm" p95 of 1.1 s (they were not cached by the cold pass and executed on the warm pass).

Sensitivity run (10x and 50x, `DUCKDB_THREADS=12`, `memory_limit=4GB`, load average up to 18): query cold p50 150 ms / 753 ms and p95 252 ms / 1,309 ms, i.e. no improvement over 4 threads. Peak DuckDB memory was unchanged (864 MiB at 50x), so the limit, not the thread count, is the headroom to watch (see below). The extra threads did not shorten a single statement; the cost is per-statement work, not parallelism available to a statement.

A micro-probe (not committed) of one WOWY-shaped stints aggregate and one events aggregate over a materialised table versus a `read_parquet` view gave 97 / 16 ms (table) vs 94 / 24 ms (view) at 10x and 159 / 36 ms vs 180 / 73 ms at 50x on the loaded machine: views never beat tables and are up to 2x slower on `events`.

## Where it breaks down

- **Load time and `CREATE TABLE AS` are not the problem.** Loading takes 1.05 s at 50x; the full dataset is 23 MiB of ZSTD Parquet.
- **Per-query scan cost is the binding limit, and it is linear in rows.** Cold query p50 is 28 / 151 / 713 ms at 1 / 10 / 50x (about 14 ms per x). The 100 ms p95 gate that holds at 1x (38 ms) would fail at roughly 3x (about 36,000 stints). Cold chemistry follows the same line; ribbons (one game) grow far more slowly. Caching (warm p95 under 1.3 ms at every scale) masks this for repeated queries only.
- **Concurrency amplifies it.** Twelve cold calls over 8 slots: mixed p95 is 458 ms at 1x, 1.5 s at 10x and 6.7 s at 50x; at 50x the 5 s queue-wait guard begins to shed (503), which is the governor doing its job rather than a bug.
- **RAM is the next wall, at about 55x with the default 1 GB `DUCKDB_MEMORY_LIMIT`.** DuckDB held 865 MiB at 50x (about 17 MiB per x, all in-memory table storage, which cannot spill). A 1 GB limit leaves about 15% headroom there; `mem_limit: 3g` in `docker-compose.yml` (1 GiB DuckDB + 512 MiB tmpfs + Node) should be raised together with `DUCKDB_MEMORY_LIMIT` well before that.
- **Seeding is the operational bottleneck**: 8.9 s -> 88.7 s -> 575 s (slightly super-linear, dominated by generating JS objects and building SQL `INSERT` strings, not by DuckDB). The data is synthetic; a real ingest would bypass this path (and `dataset.ts` / the generator are outside this ADR's scope).
- Game ids are zero-padded to four digits (`nba_2526_0001`), so the benchmark refuses multipliers above 59x (9,999 games) where lexical ordering would change which game is "latest".

## Decision on a scaling mode

Not justified, so none is built:

- Loading from Parquet views (`DATASET_LOAD_MODE=view`) would cut resident memory but the probe shows it never makes queries faster and makes `events` scans up to 2x slower; query latency, not RAM or load time, is what fails first (about 3x versus about 55x).
- Sorting / partitioning by `game_date` or zone maps would not help: the benchmark filters by lineup membership (`list_has_all` over list columns) and context flags, not by date, so no row group can be skipped. Indexes do not apply to list predicates. (**Corrected** by the 2026-12-21 amendment: this considered date only; clustering by team does help.)
- More threads did not help (sensitivity run).
- The real fixes are different in kind: pre-aggregated per-(game, lineup) rollups consulted by the SQL builder (a change to `cohort-sql.ts`, outside this ADR), or a server engine. Neither is warranted by a dataset that today is 12k stints.

## When to move to a server engine (ClickHouse or similar)

Re-evaluate, with a fresh `eval:scale` run, when any of these holds on the target hardware: (a) the real dataset exceeds about 10x (120k stints) and cold p95 for the interactive endpoints exceeds the 100 ms gate after the rollup option above; (b) the in-memory footprint approaches 60% of the container `DUCKDB_MEMORY_LIMIT` (about 30x at the default 1 GB); (c) more than one season of play-by-play must be queried at once with concurrent users such that the 12-parallel mixed workload sheds 503 at the production slot count. Parquet remains portable to ClickHouse behind the `FulcrumQueryRunner` interface (ADR-0002, ADR-0022).

## Consequences

### Positive
- ADR-0002's "eventually" now has numbers and explicit triggers; the 100 ms interactive claim is bounded to about 3x of the default dataset instead of being implied to hold forever.
- A nightly job catches performance or memory regressions at 1x and 10x without slowing `pnpm check`.
- No speculative infrastructure was added; the generator, loader and runner are unchanged.

### Trade-offs
- Thresholds are generous multiples of measurements taken on a noisy shared machine, so they catch order-of-magnitude regressions, not 20% drifts; tighten them from nightly artifacts.
- GitHub runners differ from the measurement machine; the first nightly runs may need threshold tuning.
- 50x takes about 10 minutes to generate and is a manual run (`SCALE_MULTIPLIERS=1,10,50 SCALE_REUSE_DATA=1 pnpm eval:scale`), not part of the nightly job.

## Measurables & Verification

- `pnpm eval:scale` writes `scale-report.json` / `scale-report.md` and exits non-zero on a violation of `packages/eval/scale-thresholds.json`.
- `packages/eval/src/scale-report.test.ts` covers percentiles, env parsing, threshold checking (exceeded, unmeasured, failed run, unknown metric) and Markdown rendering in node; `packages/eval/src/scale-smoke.test.ts` runs a real 1x, one-iteration benchmark inside `pnpm test`.
- `.github/workflows/nightly-scale.yml` runs the 1x and 10x benchmark on a schedule and on demand and uploads the report artifact.

## Amendment (2026-12-21): team clustering, lineup-grouped chemistry, league-shaped scenario

The benchmark above only adds games to 4 teams with 6-man rosters. A real league has 30 teams, so one team is a small slice of the tables, and 17-man rosters, so chemistry has 136 player pairs instead of 15. `eval:scale` now also runs a **league** scenario (`packages/eval/src/scale-league.ts`; `SCALE_LEAGUE=off` skips it) with its own `league` entry in `scale-thresholds.json`: 1,312 games, 94,464 stints, 30 teams, 510 players. It re-labels generator output (teams and 5-man lineups drawn from up to 400 per team, every rostered player on court, benchmark subjects unchanged); generator rows, box-score numbers and the golden dataset digest are untouched.

Two changes followed from it:

1. **Both fact tables are clustered by team at load** (`dataset-loader.ts`: stints by `offense_team_id, game_date, ...`, events by `team_id, game_date, ...`). Load time rather than write time, so ingested, external and legacy Parquet benefit without being rewritten. This corrects the claim above that sorting would not help: it only considered date. Query and ribbon SQL did not change, so their difference below is the row order (cohort SQL already carries the ADR-0028 team predicate in both columns). We did not profile why DuckDB is faster on it.
2. **Chemistry aggregates by lineup** (`GROUP BY offense_ids` / `defense_ids`) and folds node and pair sums in TypeScript, replacing one conditional SQL column per player and pair; the ADR-0028 tenure predicate stays on all three statements. On the same 1x, 10x and league data, random ASTs (200 / 40 / 40) gave byte-identical chemistry responses before and after; query and ribbon numbers differed only in floating-point summation order (relative difference under 5e-12).

### Measurements

Same hardware as above (AMD Ryzen 5 PRO 6650U, 12 logical CPUs, 30 GiB RAM, Linux 7.2, Node v26.13.1, DuckDB v2.0.1, production defaults, 3 iterations), machine otherwise idle: 1-minute load average 0.8-1.8 at the start of each run, at most 4.8 at the end (the benchmark's own work). "Before" is the same tree with only `dataset-loader.ts`, `cohort-sql.ts` and `chemistry.ts` reverted. 1x, 10x and league ran twice each, alternating before and after; a cell with a range covers both runs. 50x ran once each. Cold, p50 / p95 in ms (p95 only for the mixed workload).

| Scale | query before | query after | chemistry before | chemistry after | mixed x12 p95 before | mixed x12 p95 after |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1x | 28 / 37 | 23-24 / 29-38 | 31 / 35-37 | 8 / 10 | 222-235 | 154-162 |
| 10x | 142-144 / 225-228 | 79-80 / 123-126 | 227 / 261-266 | 20 / 25-27 | 1,373-1,414 | 605-607 |
| league | 87-88 / 132-134 | 47 / 70-71 | 1,009-1,010 / 1,043-1,048 | 13 / 16-17 | 1,930-1,938 | 316-317 |
| 50x | 653 / 1,052 | 323 / 505 | 631 / 854 | 45 / 56 | 5,448 | 2,642 |

Ribbons p50 / p95: league 24 / 34-35 before, 24-25 / 31-32 after; 10x 38 / 52-53 before, 31 / 42 after. 1x, 10x and league had 0 errors, timeouts and overloads; 50x shed 4 requests with 503 before and none after.

Cost of sorting at load:

| Scale | load s before / after | RSS after load MiB before / after | DuckDB MiB before / after |
| ---: | ---: | ---: | ---: |
| 10x | 0.50 / 0.70 | 387-390 / 490-540 | 177 / 177 |
| league | 0.61-0.62 / 0.77-0.78 | 378-404 / 439-440 | 135 / 134 |
| 50x | 1.53 / 2.57 | 1,111 / 960 | 865 / 658 |

The 50x set still loads under the default 1 GB DuckDB limit.

### What this changes

The decision not to build a scaling mode stands. Cold query cost still grows with rows. The `league` thresholds fail on both "before" runs (chemistry p95 1.0 s against a 200 ms bound) and pass on both "after" runs.
