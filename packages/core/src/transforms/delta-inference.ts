import { DEFAULT_SPORT_ID } from '../ast/query-ast.js';
import { getSportPlugin } from '../plugins/registry.js';
import type { BalanceCovariateDef, RatingSigmas } from '../plugins/sport-plugin.js';
import type { FilterNode, QueryAST } from '../ast/query-ast.js';
import { benjaminiHochberg, tCritical, twoSidedP, twoSidedPStudentT, Z_95 } from '../stats/inference.js';
import {
  classifyDeltaReliability,
  clusteredDelta,
  cohortGameCount,
  MIN_CLUSTER_GAMES,
  MIN_GAMES_TO_FLAG,
  NET_RATING_SIGMA,
  RATING_SIGMA,
  type CohortMetrics,
  type GameClusterRow,
  type MetricScope,
  type ReliabilityTier,
  type SeMethod,
} from './split-card.js';
import { luckWording, SYNTHETIC_BASIS, type InferenceBasis } from '../stats/provenance.js';

/** Metrics that get a displayed A - B delta interval (the multiplicity family). */
export const DELTA_METRIC_IDS = [
  'netRtg',
  'offRtg',
  'defRtg',
  'pace',
  'tsPct',
  'efgPct',
  'threeFreq',
  'rimFreq',
] as const;
export type DeltaMetricId = (typeof DELTA_METRIC_IDS)[number];

export interface DeltaInference {
  metric: DeltaMetricId;
  /** A - B in the metric's native units (pts/100, possessions/48, or a 0..1 share). */
  delta: number;
  /** Standard error of the delta. */
  se: number;
  /** Unadjusted 95% interval for the delta (clamped to [-1, 1] for shares). */
  ciLow: number;
  ciHigh: number;
  z: number;
  /** Two-sided unadjusted p-value (Student t with `df` when the SE is game-clustered, else normal). */
  p: number;
  /** Benjamini-Hochberg adjusted p-value (q-value) across the displayed family. */
  pAdj: number;
  /** BH-significant at q = 0.05 across the displayed family: the only "real difference" flag. */
  distinguishable: boolean;
  seMethod: SeMethod;
  scope: MetricScope;
  /**
   * True when either cohort has no data behind this metric (no possessions / no attempts). The delta
   * is then a placeholder: `distinguishable` is false, `p = pAdj = 1`, `z = 0`, and the metric is
   * excluded from the Benjamini-Hochberg family. Render it as "n/a", not as a difference.
   */
  noData: boolean;
  /**
   * The SE is a constant-sigma fallback whose constant was not measured on this dataset (Amendment B): the
   * delta and interval are descriptive only. Never `distinguishable`, `z = 0`, `p = pAdj = 1`, and outside
   * the Benjamini-Hochberg family.
   */
  uncalibrated: boolean;
  /** Student-t degrees of freedom (smaller cohort's games - 1) for clustered SEs; null otherwise. */
  df: number | null;
}

export interface InferenceSummary {
  /** Number of deltas actually tested (8 displayed minus those with no data or an uncalibrated SE). */
  looks: number;
  /**
   * Size `m` of the Benjamini-Hochberg family: every tested delta. NetRtg (= OffRtg - DefRtg) stays in it:
   * measured at 2000 trials the null any-flag rate is ~4% with it in (the dependence makes BH conservative),
   * so excluding it would buy nothing (ADR-0019 amendment).
   */
  familySize: number;
  method: 'benjamini-hochberg';
  fdrQ: number;
  discoveries: number;
  /** Tested deltas whose unadjusted p-value is below 0.05 (what a reader judging one-by-one would flag). */
  uncorrectedDiscoveries: number;
  /** Expected number of spurious flags if each interval were judged separately at 95%. */
  expectedFalseFlagsUncorrected: number;
  /** P(at least one spurious flag) under the global null if judged separately at 95%. */
  pAnyFalseFlagUncorrected: number;
  /**
   * True only when the multiplicity correction changed the reading: at least one delta is
   * individually "significant" at 95% but does not survive Benjamini-Hochberg. (It used to be a constant
   * `looks >= 8`, so the warning fired on every query.)
   */
  uncorrectedFlagsLikely: boolean;
  /** Cohorts are disjoint stint sets; the A-B SE adds variances (clustered by game when possible). */
  cohortsDisjoint: true;
  /** `game_cluster` when the rating deltas used game-clustered SEs, else the constant-sigma fallback. */
  ratingSeMethod: SeMethod;
  /** Metrics left out of inference because a cohort had no data for them. */
  excludedNoData: DeltaMetricId[];
  /** Metrics with data but left out because their SE rests on an uncalibrated constant (Amendment B). */
  excludedUncalibrated: DeltaMetricId[];
  /**
   * A non-empty cohort sits in fewer than `MIN_GAMES_TO_FLAG` games: it is confounded with those games, so no
   * delta is flagged `distinguishable` (intervals are still reported). Null counts = game clusters unknown.
   */
  tooFewGames: boolean;
  gamesInCohort: { a: number | null; b: number | null };
  /** Which cohort(s) had no possessions at all. */
  emptyCohorts: { a: boolean; b: boolean };
  note: string;
}

export type DeltaHalos = Record<DeltaMetricId, DeltaInference>;

/** Scope of each displayed metric: only Rim% flips with the split type (team in ON/OFF, subject otherwise). */
export function metricScopes(isOnOffSplit: boolean): Record<DeltaMetricId, MetricScope> {
  return {
    netRtg: 'team',
    offRtg: 'team',
    defRtg: 'team',
    pace: 'team',
    tsPct: 'team',
    efgPct: 'team',
    threeFreq: 'team',
    rimFreq: isOnOffSplit ? 'team' : 'subject',
  };
}

/** Does this cohort have data behind `metric`? (Empty denominators render as 0 but mean "no data".) */
export function cohortHasDataFor(metric: DeltaMetricId, c: CohortMetrics): boolean {
  switch (metric) {
    case 'netRtg':
      return !c.noData.offense && !c.noData.defense;
    case 'offRtg':
      return !c.noData.offense;
    case 'defRtg':
      return !c.noData.defense;
    case 'pace':
      return !(c.noData.offense && c.noData.defense);
    case 'tsPct':
    case 'efgPct':
    case 'threeFreq':
      return !c.noData.shots;
    case 'rimFreq':
      return !c.noData.zoneShots;
  }
}

const SE_METHOD_RANK: Record<SeMethod, number> = { constant_sigma: 0, binomial: 1, stint_ratio: 2, game_cluster: 3 };

/** The weakest (least empirical) of two SE labels: a mixed pair is only as good as its worst half. */
function weakerSeMethod(a: SeMethod, b: SeMethod): SeMethod {
  return SE_METHOD_RANK[a] <= SE_METHOD_RANK[b] ? a : b;
}

export function computeDeltaInference(params: {
  cohortA: CohortMetrics;
  cohortB: CohortMetrics;
  clustersA?: readonly GameClusterRow[];
  clustersB?: readonly GameClusterRow[];
  isOnOffSplit: boolean;
  fdrQ?: number;
  /** The sport's constant-sigma fallbacks (default: the basketball constants). */
  sigmas?: RatingSigmas;
  /** `sigmas` were not measured on this dataset: constant-sigma deltas are not tested. */
  uncalibrated?: boolean;
  /** Per-possession rating SD that scales the reliability tiers to the sport's units (default `sigmas.rating`). */
  reliabilitySigma?: number;
}): { deltaHalos: DeltaHalos; inference: InferenceSummary; reliability: ReliabilityTier } {
  const { cohortA, cohortB, clustersA, clustersB, isOnOffSplit } = params;
  const fdrQ = params.fdrQ ?? 0.05;
  const scopes = metricScopes(isOnOffSplit);

  const ratingKinds: Partial<Record<DeltaMetricId, 'off' | 'def' | 'net'>> = {
    netRtg: 'net',
    offRtg: 'off',
    defRtg: 'def',
  };

  let ratingSeMethod: SeMethod = 'constant_sigma';
  const raw = DELTA_METRIC_IDS.map((metric) => {
    const hA = cohortA.halos[metric];
    const hB = cohortB.halos[metric];
    if (!hA || !hB) throw new Error(`Missing halo for metric ${metric}`);
    const hasData = cohortHasDataFor(metric, cohortA) && cohortHasDataFor(metric, cohortB);
    const delta = hA.actual - hB.actual;
    let se = Math.hypot(hA.se, hB.se);
    let seMethod: SeMethod = weakerSeMethod(hA.seMethod, hB.seMethod);
    let df: number | null = null;

    const kind = ratingKinds[metric];
    if (kind && hasData && clustersA && clustersB) {
      const clustered = clusteredDelta(clustersA, clustersB, kind);
      if (clustered !== null && clustered.se > 0) {
        se = clustered.se;
        df = clustered.df;
        seMethod = 'game_cluster';
        ratingSeMethod = 'game_cluster';
      }
    }
    if (kind && seMethod !== 'game_cluster') {
      // Constant-sigma fallback: sigma * sqrt(1/nA + 1/nB), net uses sqrt(2) * sigma. No `||` fallback to
      // the other side's possessions: an empty side is "no data" (handled above), never borrowed.
      const sigma =
        kind === 'net' ? (params.sigmas?.netRating ?? NET_RATING_SIGMA) : (params.sigmas?.rating ?? RATING_SIGMA);
      const n = (c: CohortMetrics) =>
        Math.max(kind === 'def' ? c.defPossessions : kind === 'off' ? c.possessions : Math.min(c.possessions, c.defPossessions), 1);
      se = sigma * Math.sqrt(1 / n(cohortA) + 1 / n(cohortB));
      seMethod = 'constant_sigma';
    }
    se = Math.max(se, 1e-12);
    const uncalibrated = params.uncalibrated === true && seMethod === 'constant_sigma' && hasData;
    const isTested = hasData && !uncalibrated;
    const zRaw = delta / se;
    const z = isTested && Number.isFinite(zRaw) ? zRaw : 0;
    const p = !isTested ? 1 : df !== null ? twoSidedPStudentT(z, df) : twoSidedP(z);
    return { metric, delta, se, z, p, seMethod, df, hasData, uncalibrated, isTested };
  });

  // Benjamini-Hochberg over the metrics that have data; empty-cohort deltas never enter the family.
  const tested = raw.map((r, i) => ({ r, i })).filter(({ r }) => r.isTested);
  const familyIdx = tested;
  const bh = benjaminiHochberg(
    familyIdx.map(({ r }) => r.p),
    fdrQ,
  );
  const pAdj = new Array<number>(raw.length).fill(1);
  const rejected = new Array<boolean>(raw.length).fill(false);
  familyIdx.forEach(({ i }, k) => {
    pAdj[i] = bh.adjusted[k] ?? 1;
    rejected[i] = bh.rejected[k] ?? false;
  });
  const isShare = (m: DeltaMetricId) => m === 'tsPct' || m === 'efgPct' || m === 'threeFreq' || m === 'rimFreq';

  const deltaHalos = {} as DeltaHalos;
  raw.forEach((r, i) => {
    const crit = r.df !== null ? tCritical(r.df) : Z_95;
    const lo = r.delta - crit * r.se;
    const hi = r.delta + crit * r.se;
    deltaHalos[r.metric] = {
      metric: r.metric,
      delta: r.delta,
      se: r.se,
      ciLow: isShare(r.metric) ? Math.max(-1, lo) : lo,
      ciHigh: isShare(r.metric) ? Math.min(1, hi) : hi,
      z: r.z,
      p: r.p,
      pAdj: pAdj[i] ?? 1,
      distinguishable: r.isTested && (rejected[i] ?? false),
      seMethod: r.seMethod,
      scope: scopes[r.metric],
      noData: !r.hasData,
      uncalibrated: r.uncalibrated,
      df: r.df,
    };
  });

  const gamesInCohort = {
    a: clustersA ? cohortGameCount(clustersA) : null,
    b: clustersB ? cohortGameCount(clustersB) : null,
  };
  const tooFewGames =
    (!cohortA.cohortEmpty && gamesInCohort.a !== null && gamesInCohort.a < MIN_GAMES_TO_FLAG) ||
    (!cohortB.cohortEmpty && gamesInCohort.b !== null && gamesInCohort.b < MIN_GAMES_TO_FLAG);
  if (tooFewGames) {
    for (const metric of DELTA_METRIC_IDS) deltaHalos[metric].distinguishable = false;
    rejected.fill(false);
  }

  const looks = tested.length;
  const discoveries = rejected.filter(Boolean).length;
  const uncorrectedDiscoveries = tested.filter(({ r }) => r.p < 0.05).length;
  const excludedNoData = raw.filter((r) => !r.hasData).map((r) => r.metric);
  const emptyCohorts = { a: cohortA.cohortEmpty, b: cohortB.cohortEmpty };
  const inference: InferenceSummary = {
    looks,
    familySize: familyIdx.length,
    method: 'benjamini-hochberg',
    fdrQ,
    discoveries,
    uncorrectedDiscoveries,
    expectedFalseFlagsUncorrected: Number((looks * 0.05).toFixed(2)),
    pAnyFalseFlagUncorrected: Number((1 - Math.pow(0.95, looks)).toFixed(3)),
    uncorrectedFlagsLikely: !tooFewGames && uncorrectedDiscoveries > discoveries,
    cohortsDisjoint: true,
    ratingSeMethod,
    excludedNoData,
    excludedUncalibrated: raw.filter((r) => r.uncalibrated).map((r) => r.metric),
    tooFewGames,
    gamesInCohort,
    emptyCohorts,
    note: `${looks} deltas tested; "distinguishable" uses Benjamini-Hochberg (FDR ${(fdrQ * 100).toFixed(0)}%). Judged one-by-one at 95%, expect ~${(looks * 0.05).toFixed(1)} spurious flags even if nothing differs.`,
  };

  const scaleSigma = params.reliabilitySigma ?? params.sigmas?.rating ?? RATING_SIGMA;
  // An untested NetRtg delta has no established precision to tier.
  const reliability =
    excludedNoData.includes('netRtg') || deltaHalos.netRtg.uncalibrated
      ? 'noisy'
      : classifyDeltaReliability(deltaHalos.netRtg.se, scaleSigma / RATING_SIGMA);
  return { deltaHalos, inference, reliability };
}

/* -------------------------------------------------------------------------- */
/* Confounding / balance diagnostics                                           */
/* -------------------------------------------------------------------------- */

/**
 * Possession-weighted sufficient statistics per cohort (offense-side stints). Besides the three fixed
 * fields it holds the possessions of each of the sport's `balanceCovariates`, keyed by covariate id.
 */
export interface BalanceRawSums {
  possessions: number;
  /** sum(possessions * score_diff) and sum(possessions * score_diff^2). */
  scoreDiffSum: number;
  scoreDiffSqSum: number;
  [covariateId: string]: number;
}

export interface BalanceCovariate {
  id: string;
  label: string;
  kind: 'share' | 'mean';
  a: number;
  b: number;
  /** Standardised mean difference (Cohen-style, pooled SD). |SMD| >= 0.25 is conventionally "large". */
  smd: number;
  flagged: boolean;
}

export interface BalanceDiagnostics {
  covariates: BalanceCovariate[];
  flagged: string[];
  imbalanced: boolean;
  /** |SMD| at or above this is flagged. */
  threshold: number;
  note: string;
}

export const BALANCE_SMD_THRESHOLD = 0.25;

function shareSmd(pa: number, pb: number): number {
  const denom = Math.sqrt((pa * (1 - pa) + pb * (1 - pb)) / 2);
  return denom > 0 ? (pa - pb) / denom : 0;
}

export function computeBalanceDiagnostics(
  a: BalanceRawSums,
  b: BalanceRawSums,
  defs: readonly BalanceCovariateDef[] = getSportPlugin(DEFAULT_SPORT_ID).balanceCovariates,
): BalanceDiagnostics {
  const covariates: BalanceCovariate[] = [];
  const share = (id: string, label: string, na: number, nb: number) => {
    const pa = a.possessions > 0 ? na / a.possessions : 0;
    const pb = b.possessions > 0 ? nb / b.possessions : 0;
    const smd = shareSmd(pa, pb);
    covariates.push({ id, label, kind: 'share', a: pa, b: pb, smd, flagged: Math.abs(smd) >= BALANCE_SMD_THRESHOLD });
  };
  for (const d of defs) share(d.id, d.label, a[d.id] ?? 0, b[d.id] ?? 0);

  const mean = (s: BalanceRawSums) => (s.possessions > 0 ? s.scoreDiffSum / s.possessions : 0);
  const variance = (s: BalanceRawSums) =>
    s.possessions > 0 ? Math.max(0, s.scoreDiffSqSum / s.possessions - mean(s) ** 2) : 0;
  const pooledSd = Math.sqrt((variance(a) + variance(b)) / 2);
  const sdSmd = pooledSd > 0 ? (mean(a) - mean(b)) / pooledSd : 0;
  covariates.push({
    id: 'scoreDiff',
    label: 'mean score margin',
    kind: 'mean',
    a: mean(a),
    b: mean(b),
    smd: sdSmd,
    flagged: Math.abs(sdSmd) >= BALANCE_SMD_THRESHOLD,
  });

  const flagged = covariates.filter((c) => c.flagged).map((c) => c.id);
  return {
    covariates,
    flagged,
    imbalanced: flagged.length > 0,
    threshold: BALANCE_SMD_THRESHOLD,
    note: 'WOWY splits are observational: cohorts differ in who else is on court, opponent mix and game state. Home/away is not recorded on stints, so it is not checked.',
  };
}

/* -------------------------------------------------------------------------- */
/* Warnings                                                                    */
/* -------------------------------------------------------------------------- */

/** Names of the filter terms that condition on the game score state (and therefore on luck). */
export function scoreConditioningTerms(
  node: FilterNode | undefined,
  scoreStateFlags: readonly string[] = getSportPlugin(DEFAULT_SPORT_ID).scoreStateFlags,
): string[] {
  if (!node) return [];
  switch (node.type) {
    case 'group':
      return node.children.flatMap((c) => scoreConditioningTerms(c, scoreStateFlags));
    case 'not':
      return scoreConditioningTerms(node.child, scoreStateFlags);
    case 'context':
      return scoreStateFlags.includes(node.flag) ? [node.flag] : [];
    case 'range':
      return node.field === 'score_diff' ? ['score_diff'] : [];
    default:
      return [];
  }
}

function isEmptyFilter(node: FilterNode): boolean {
  return node.type === 'group' && node.children.every((c) => isEmptyFilter(c));
}

export function buildResultWarnings(params: {
  ast: QueryAST;
  inference: InferenceSummary;
  balance: BalanceDiagnostics;
  scoreStateFlags?: readonly string[];
  /** Calibration and shot model behind the numbers (default: the synthetic generator's). */
  basis?: InferenceBasis;
}): string[] {
  const { ast, inference, balance } = params;
  const basis = params.basis ?? SYNTHETIC_BASIS;
  const uncalibrated = basis.calibration === 'uncalibrated';
  const luck = luckWording(basis.shotModel);
  const warnings: string[] = [];
  if (uncalibrated) {
    const untested = inference.excludedUncalibrated;
    warnings.push(
      `${basis.calibrationNote} Constant-sigma intervals are descriptive only and nothing based on them is flagged${untested.length > 0 ? ` (not tested: ${untested.join(', ')})` : ''}.`,
    );
  }
  if (luck.warning) warnings.push(luck.warning);

  const terms = [...new Set(scoreConditioningTerms(ast.filter, params.scoreStateFlags))];
  if (terms.length > 0) {
    warnings.push(
      `${basis.shotModel.basis === 'shooter_adjusted' ? 'Luck' : 'Actual minus expected'} is biased under this filter: ${terms.join(', ')} selects on the score state, which is itself driven by shooting luck, so actual-minus-expected is not centred on 0.`,
    );
  }
  if (balance.imbalanced) {
    const labels = balance.covariates.filter((c) => c.flagged).map((c) => `${c.label} (SMD ${c.smd >= 0 ? '+' : ''}${c.smd.toFixed(2)})`);
    warnings.push(`Cohorts are unbalanced on ${labels.join(', ')}; the delta may reflect context, not the WOWY split.`);
  }
  if (inference.emptyCohorts.a || inference.emptyCohorts.b) {
    const which = inference.emptyCohorts.a && inference.emptyCohorts.b ? 'Both cohorts have' : `Cohort ${inference.emptyCohorts.a ? 'A' : 'B'} has`;
    warnings.push(
      `${which} no possessions under this query: its rates are placeholders, not zeros, so no delta against it is tested or flagged and the fingerprint does not rank it.`,
    );
  } else if (inference.excludedNoData.length > 0) {
    warnings.push(
      `No data in a cohort for ${inference.excludedNoData.join(', ')}: those deltas are not tested or flagged and are excluded from the multiplicity family.`,
    );
  }
  if (inference.tooFewGames) {
    warnings.push(
      `A cohort sits in fewer than ${MIN_GAMES_TO_FLAG} games (${inference.gamesInCohort.a ?? '?'} vs ${inference.gamesInCohort.b ?? '?'}): it is confounded with those games, so no delta is flagged; read the intervals as descriptive only.`,
    );
  }
  if (inference.uncorrectedFlagsLikely) {
    warnings.push(
      `${inference.uncorrectedDiscoveries} of ${inference.looks} deltas look significant one-by-one at 95%, but only ${inference.discoveries} survive Benjamini-Hochberg (FDR ${(inference.fdrQ * 100).toFixed(0)}%): the rest are consistent with chance from looking at ${inference.looks} deltas at once.`,
    );
  }
  if (!uncalibrated && inference.ratingSeMethod !== 'game_cluster' && !inference.emptyCohorts.a && !inference.emptyCohorts.b) {
    warnings.push(
      `Fewer than ${MIN_CLUSTER_GAMES} games in a cohort: rating intervals use the constant-sigma approximation, not game-clustered errors, and no interval accounts for game-level shocks; a cohort that sits in a handful of games can show a spurious flag, so treat flags as tentative.`,
    );
  }
  if (ast.filter && !isEmptyFilter(ast.filter)) {
    warnings.push(
      'This query filters the data (context, period or range terms), but the Outlier Fingerprint percentiles are ranked against an unfiltered whole-season league baseline: percentiles compare a filtered sample with unfiltered peers.',
    );
  }
  return warnings;
}
