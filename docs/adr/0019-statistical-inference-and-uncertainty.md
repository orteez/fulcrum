# ADR-0019: Statistical Inference & Uncertainty Model

- **Status:** Accepted (amended by ADR-0024, ADR-0028, ADR-0029)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** statistics

This record describes the current model. It folds in Amendment A (independent statistical review, items A1..A10) and Amendment B (per-dataset calibration, items B1..B3), both 2026-12-21; the identifiers are kept inline and indexed under [Amendment history](#amendment-history). All measured numbers are from the seeded `pnpm eval` run on the synthetic NBA dataset.

## Context

A statistician review (verified by simulation) found that Fulcrum showed numbers with more confidence than the data supports:

- The headline A-B delta had **no interval**; only per-cohort halos existed.
- The Delta Court drew at least one shift vector **99% of the time under a null** (one cohort split at random), because a fixed `0.018` cutoff ignores sample size; zones with zero shots were painted as "scored 0".
- Fingerprint percentiles came from a 24-player league with no sampling-error correction, mixed populations (subject shots vs team shots) between baseline and card, and ranked the subject against a baseline that contained them.
- "Luck" (`actual - expected`) was biased and partly tautological: the generator's expected points came from the same probability model that produced outcomes, turnovers were credited `+0.08` expected points against `0` actual (about `-1` pt/100 bias), clutch lowered only the actual make rate, and `xEfg%` subtracted a `0.78` FT constant while the generator used `0.84` for stars.
- TS% / eFG% intervals were binomial Wald (88-90% real coverage); `sigma = 112` was a constant calibrated to the generator and ignored that stints within a game are not independent; reliability tiers looked at cohort A's possessions only.
- The chemistry graph compared an edge to a baseline that **contains** it (shrinking every delta by `(1 - f)`), reported `defRtg = 0` when there were no defensive possessions, and ribbons silently invented `defPoss = d.possessions || offPoss`.
- Eight deltas were shown at once with no multiplicity awareness; WOWY confounding (opponent mix, score state) was invisible; and the oracle imported the shared `buildCohortMetrics`, so a mirrored metric bug could pass parity.

## Decision

Every displayed A-B comparison must carry an honest interval, and every number must say which population it describes.

1. **Delta intervals (`deltaHalos`).** `computeDeltaInference` (`packages/core/src/transforms/delta-inference.ts`) attaches SE, 95% interval, `z`, p-value, BH-adjusted p and a `distinguishable` flag to each of 8 deltas (NetRtg, OffRtg, DefRtg, Pace, TS%, eFG%, 3PAr, Rim%). Cohorts A and B are **disjoint stint sets** by construction (verified by SQL `COUNT(*)` of `A AND B = 0` for random ASTs on stints, defense stints and events), so variances add. Ratings use the constant fallback `sigma * sqrt(1/nA + 1/nB)` (NBA `sigma = 112`, net `158`; each sport plugin declares its own, ADR-0025); proportions use unpooled two-proportion SEs.
2. **Empty and near-empty cohorts (A1).** A cohort with no possessions has no value: `CohortMetrics.cohortEmpty` and `CohortMetrics.noData` (`offense`, `defense`, `shots`, `zoneShots`) are exposed additively. The numeric fields keep type `number`, so the placeholder `0`s AND the placeholder intervals (e.g. `+/-309` on a cohort NetRtg and `+/-438` on a delta NetRtg from the constant sigma) are never rendered; read the flags first (`AGENTS.md` rule 16 lists the fields that are truly `null`). A delta with no data behind it in either cohort has `DeltaInference.noData = true`, `distinguishable = false`, `z = 0`, `p = pAdj = 1`, is excluded from the BH family (`InferenceSummary.excludedNoData`, `emptyCohorts`, `familySize`) and adds a `warnings` entry. `twoSidedP` and BH treat any non-finite statistic as `p = 1`.
3. **Game clustering (A2).** Stints in one game share pace, opponent and score state, so `sigma/sqrt(n)` understates uncertainty. For each cohort and side the SQL aggregates `SUM(points)`, `SUM(possessions)` by `game_id`; the SE of a rating is the linearised cluster-robust `sqrt(G/(G-1) * sum_g (pts_g - rbar * poss_g)^2) / P` (in pts/100). The **delta** SE pairs the A and B residuals by game, with a per-cohort `G/(G-1)` factor and a geometric-mean cross term, so a game-level shock shared by both cohorts cancels. The interval and p-value use Student `t` with `df = min(gamesA, gamesB) - 1` (`DeltaInference.df`, `tCritical`, `twoSidedPStudentT`; per-cohort halos use `G - 1`). With fewer than `MIN_CLUSTER_GAMES = 8` games in **either** cohort it falls back to the constant sigma and a warning says so. A non-empty cohort in fewer than `MIN_GAMES_TO_FLAG = 3` games is confounded with those games: nothing is flagged (`InferenceSummary.tooFewGames`). On the synthetic generator the design effect is about 1 (stints are independent); it can be well above 1 on real data, and under a simulated shared game effect constant-sigma coverage is 90.5% vs 94.8% clustered.
4. **Proportion and pace intervals (A3).** TS%, eFG%, 3PAr and pace carry **stint-level ratio-estimator sufficient statistics** (`n, sum y, sum x, sum y^2, sum xy, sum x^2` from one conditional SQL aggregation), giving an empirical variance `(n/(n-1)) * sum (y - R x)^2 / (sum x)^2`. Intervals are **Wilson**, clamped to `[0, 1]`, using the effective sample size `p(1-p)/se^2`. Pure proportions without sums (Rim%) use Wilson with `n`. Pace uses **one cluster per paired offense/defense `(game, period, start)` window** (`CohortSqlBuilder.paceWindows`, `y = off + def possessions`, `x = off + def seconds`), never one per stint side, because the two sides share duration and usually possessions; the fallback is `18/sqrt(possessions)`.
5. **Multiplicity (A6, A7).** `distinguishable` is **Benjamini-Hochberg at FDR 5%** across the deltas that have data. NetRtg/OffRtg/DefRtg are algebraically dependent, so BH is approximate and conservative (measured global-null P(any flag) 4.2% at 2,500 trials); NetRtg stays in the family because removing it would buy nothing. `inference` reports `looks` (deltas actually tested), `pAnyFalseFlagUncorrected = 1 - 0.95^looks` (0.337 at 8), `expectedFalseFlagsUncorrected` (0.4 at 8) and sets `uncorrectedFlagsLikely` only when a delta is individually significant at 95% but does not survive BH. Custom metrics have no interval and are not in the family. The UI mutes (never hides) non-distinguishable deltas as "within noise".
6. **Delta Court gating (A9).** Shot-share changes are tested with a pooled two-proportion z-test per zone and zone PPS with a test on the **unshrunk** difference. The Bonferroni family is `2 x zonesTested` (zones with at least `DEFAULT_MIN_ZONE_ATTEMPTS = 30` shots in both cohorts; `significance.familySize`). Vectors are drawn only when at least one endpoint is significant, and zone emphasis follows significance. `ppsDeltaShrunk` shrinks each cohort toward the **league** zone PPS (`K = 20` attempts, computed once per runner; `ppsShrinkTarget`). A zone with zero attempts in a cohort is **NO DATA**: `null` PPS/delta/luck and a dashed neutral fill, never `0`.
7. **One population per metric (`scope`).** Ratings, TS%, eFG%, 3PAr, pace are **team** (on-court) metrics. Rim% and the fingerprint shot-diet shares are **team** shots in ON/OFF splits and **subject** shots in lineup splits; `shotShare` is always **subject**. `QueryResult.metricScopes`, `DeltaInference.scope` and `FingerprintMetricItem.scope` carry this, and the league baseline stores both subject-scope and team on-court shares so baseline, card and strip compare like with like. Which games count as the subject's team is their tenure (ADR-0028).
8. **Fingerprint (A5, A10).** The subject is left out of the baseline, players under 500 on-court possessions are dropped, each cohort value is **empirical-Bayes shrunk** toward the league mean by `tau^2/(tau^2 + se^2)` (`tau^2` = observed league variance, `n - 1`, minus mean sampling variance), tiers come from the shrunk percentile, and extreme tiers are suppressed below 250 cohort possessions. The expected ratings use their own SEs (`X_RATING_SIGMA = 46`, `X_NET_RATING_SIGMA = 65`). When `tau^2` is not identifiable (spread within 5% of sampling noise) the item reports `shrinkage: 'raw_tau_unidentified'`, the raw rank, capped extreme tiers and a caveat. An empty cohort is not ranked (`emptyA` / `emptyB`, percentile `50` as an explicit placeholder, tier `muted`). The baseline is the whole-season unfiltered league; when the AST has any non-empty filter a `warnings` entry says so, and no re-baseline is attempted. The raw rank (`percentileA`) and `zSeA` are kept, and the result carries a `caveat` because a league of 24 (23 after leave-one-out) is a coarse yardstick.
9. **Luck is estimated out of sample (A4).** Expected points come from a cross-fitted model (12 game folds, `applyOutOfSampleExpectedValues` in `packages/engine/src/generator.ts`): a shooter-zone beta-binomial rate (prior strength 20 attempts) around the league zone rate, plus a ridge regression of the cross-fitted residual on the context flags, applied centred and with **no fitted intercept**, **zero** expected value for turnovers and `fta x DEFAULT_LEAGUE_FT_PCT (0.80)` for free throws. `xEfg%` is `(expectedPoints - fta * 0.80) / (2 fga)`, identical to the sum of shot `expected_value`. Lineup chemistry and defender impact are NOT modelled, so they land in "luck": `xDefRtg` is not a defender-adjusted number. Because score-state filters (`garbage_time`, `clutch`, `score_diff`) select on a variable that luck itself drives, results carry a warning under them. What a non-generator model's residual may be called is ADR-0024 Amendment A. The split between RNG and expected values keeps outcomes bit-identical (`GENERATOR_VERSION` `1.2.0`).
10. **Reliability** tiers the **SE of the NetRtg delta** (`<= 6` high, `<= 12` moderate, else noisy, scaled per sport), so the smaller cohort and the clustering both count.
11. **Confounding diagnostics (`balance`).** Possession-weighted shares of each of the sport's `balanceCovariates` (NBA: vs-top-10 defense, garbage time, clutch, playoffs, back-to-back, home, 4th quarter) plus mean score margin are compared with standardised mean differences; `|SMD| >= 0.25` is flagged and warned. A covariate whose flag the dataset never records (`home` on synthetic data) is dropped (ADR-0029). **Structural limit:** the generator rosters 6 players per team, so a team has only 6 distinct 5-man lineups and WOWY contrasts are confounded with specific teammates.
12. **Chemistry and ribbons (A8).** Edge deltas are **on/off against the complement** (the team's possessions without the pair), with `netRtgDeltaSE = 112 * sqrt(1/offW + 1/defW + 1/offWo + 1/defWo)` (per-game pair totals are not scanned, so it stays constant-sigma). Edges under 100 shared possessions are kept but `lowSample`; every edge carries `netRtgDeltaP`, `distinguishable` (BH at FDR 5% across testable edges), `exploratory: true` and `seMethod: 'constant_sigma'`, and `ChemistryGraphData.inference` reports the family. `defRtg`/`netRtg` are `null` (never `0`) with no defensive possessions; node ripples use the same complement. Ribbon segments use the paired stint's **real** defensive possessions.
13. **Oracle independence.** `evaluateQueryWithOracle` does not import the metric layer: it returns `RawTeamTotals` per cohort and side plus shot counts, and `QueryResult.rawTotals` exposes the SQL totals **before** `buildCohortMetrics`. Tests compare all 12 raw fields x A/B x off/def exactly, cross-check `buildCohortMetrics` against an independent reimplementation and run a seeded random-AST property test (100 ASTs).
14. **Constants are calibrated per dataset (B1).** The constant sigmas were measured on the synthetic generator. `pnpm calibrate <dataDir>` measures them from a dataset's own stints (`estimateSigmas`, `packages/core/src/stats/calibration.ts`): per-possession SD of points and of expected points around the pooled rate, `net = sqrt(2) x`, and the pace ratio-estimator SE over paired windows times `sqrt(possessions per side)`. It needs at least 30 games and 1000 stints and writes `CALIBRATION.json` next to the data, tied to the sha256 of `stints.parquet`. A missing, damaged, stale or other-sport file is ignored with a warning (fail closed). A valid file is used by split-card halos, the delta fallback, chemistry and the fingerprint. `pnpm ingest` and reseeding remove it.
15. **Uncalibrated data is shown, never tested (B2).** A dataset that is not synthetic and has no usable calibration is `uncalibrated` (`QueryResult.inferenceBasis`). A number whose SE is a constant sigma keeps its interval but has `DeltaInference.uncalibrated`, `distinguishable = false` and stays outside the BH family; chemistry edges likewise (`familySize 0`); rating and pace fingerprint metrics get the raw rank and no tier; reliability of an untested NetRtg delta is `noisy`. Screen and export read one decision (`deltaView` / `edgeView` state `uncalibrated`) and say why; tabular exports keep delta, SE and interval, leave `z`/`p`/`pAdj` empty and add an `uncalibrated` column.
16. **What stays testable without calibration (B3).** Game-clustered rating SEs, stint-level ratio SEs (TS%, eFG%, 3PAr, pace), Wilson intervals (Rim%) and the Delta Court tests are computed from the loaded data's own values or counts, so they are tested as before.

## Consequences

### Positive
- Every delta shows `+/-` and a "within noise" state; spurious "wins" from simultaneous looks are controlled.
- The Delta Court no longer manufactures arrows from noise (null vector rate 2.8% vs 95% for the old cutoff), and no-data zones are never read as zero.
- "Luck" has no turnover artifact or fitted intercept and warns when conditioned on score.
- Parity tests can no longer pass on a mirrored metric bug.
- Data the constants were not measured on cannot drive a constant-sigma flag.

### Trade-offs
- The fallback `sigma = 112` and pace `18` are calibrated to the synthetic generator. The built-in pace constant is about 17% conservative there (measured 15.4) and is left unchanged so synthetic results do not move; the synthetic hockey generator measures 25.7 against the same 18, so hockey pace intervals are anti-conservative.
- Calibration is one pooled sigma per dataset: no per-player, per-season or design-effect adjustment, so chemistry flags stay exploratory even when calibrated.
- Stint-level share and ratio SEs ignore game-level shocks, which is why 3-5 game cohorts sit at 5-6% any-flag. `MIN_CLUSTER_GAMES` / `MIN_GAMES_TO_FLAG` come from simulation, not from a real league.
- BH on 8 algebraically related deltas is approximate. Custom metrics, zone vectors and fingerprint tiers are not in the family.
- Delta Court z-tests assume shots are independent within a cohort; real shots cluster by stint and shooter. Shrinkage uses a fixed constant chosen for this dataset.
- Cohort B in WOWY remains a complement, not a clean counterfactual; `balance` flags but does not adjust.
- Extra isolated DuckDB statements per query (per-game clusters, balance, pace windows) plus a one-time league zone PPS scan per runner; the `< 100 ms` gate still holds.
- The context-adjusted xPts model treats lineup chemistry and defender impact as luck.

## Measurables & Verification

- `pnpm eval` "Oracle Accuracy Audit" compares **raw totals** (12 fields x A/B x off/def) SQL vs oracle; "Oracle Raw-Total Property Test" runs 100 seeded random ASTs at `100%` parity.
- "Null Simulation & Coverage" gates, with the current measurement in parentheses:
  - BH any-flag under a global null `<= 7%` (4.2%, 2,500 trials) and worst per-metric unadjusted miss `<= 6.5%` (5.2%).
  - Correlated offense/defense windows `<= 8%` / `<= 7%` (5.1% / 6.3%).
  - Concentrated cohorts flag nothing below 3 games, `<= 9%` at 3-5 games, `<= 7%` at 12 (0.0 / 0.0 / 6.3 / 4.9 / 3.5% at 1/2/3/5/12 games).
  - Non-null coverage of the known true delta `>= 93%` (94.6%).
  - Known-shift detection: offRtg `>= 50%` and mean(off, net, eFG%) `>= 60%` (61% and 65%).
  - Pace delta z sd in (0.93, 1.07) (1.00; legacy independent sides 1.39, miss 15.6% vs 5.1%).
  - Delta Court vector rate under a random split `<= 10%` (2.8%; legacy 95%) with power `>= 85%` (90%).
  - TS% interval coverage `>= 93%` (94.8%; legacy binomial 90.9%); game-clustered rating coverage `>= 92%` (94.8%; constant 90.5%).
- "Luck Calibration": pooled shot `|z| < 2.5` over 5 seeds (-1.23), residual-vs-true-skill slope in `[-0.05, 0.3 x zone-only control]` (0.19 vs control 1.65), calibration slope in `(0.8, 1.2)` (0.87), mean shooter `z^2 < 1.5` (0.22), 0 shots whose expected value changes when every outcome of their own game is rewritten, and `stint xPts = shot xPts + 0.8 * FTA`. The generator's true skill appears only in tests and eval.
- "Expected-Rating SE Calibration": pooled xPts SD 45.95 against `X_RATING_SIGMA` 46; empirical/claimed SE of expected net-rating deltas z sd 1.004.
- "Uncertainty Calibration Recovery": against a known truth the estimator errs 1.3% (rating), -0.3% (expected) and 0.5% (pace); null cohort pairs are flagged 5.0% of the time with the measured sigma and 22.1% with the built-in one on data whose spread is 1.4x wider; synthetic NBA measures rating 114.6 (112), expected 46.0 (46), pace 15.4 (18).
- `packages/core/src/__tests__/inference.test.ts`, `packages/core/src/__tests__/calibration.test.ts`, `packages/engine/src/__tests__/inference.test.ts` and `packages/engine/src/__tests__/calibration.test.ts` cover the primitives, simulations, shrinkage, chemistry complement, ribbons, scopes, balance, warnings and calibration gating.

## Amendment history

**Amendment A (2026-12-21)** came from an independent review that reproduced ten defects; each is now part of the Decision.

| ID | Defect fixed | Now in |
| --- | --- | --- |
| A1 | Deltas against an empty cohort were flagged | Decision 2 |
| A2 | Few-game cohorts gave up to 86% false flags under the null | Decision 3 |
| A3 | Pace SE treated paired windows as independent | Decision 4 |
| A4 | Expected points leaked generator truth and a fitted intercept; the gate was circular | Decision 9 |
| A5 | Fingerprint shrinkage erased real extremes of expected ratings | Decision 8 |
| A6 | Null gates were loose and self-confirming | Decision 5, Measurables |
| A7 | The multiplicity warning fired on every query | Decision 5 |
| A8 | Chemistry edges had no multiplicity control | Decision 12 |
| A9 | Delta Court shrank toward a pool containing both cohorts | Decision 6 |
| A10 | Filtered queries were ranked against an unfiltered league without saying so | Decision 8 |

**Amendment B (2026-12-21)**: constants are calibrated per dataset. B1 is Decision 14, B2 is Decision 15, B3 is Decision 16.
