import type { FilterNode, QueryAST } from '../ast/query-ast.js';
import { benjaminiHochberg, twoSidedP, Z_95 } from '../stats/inference.js';
import {
  classifyDeltaReliability,
  clusteredDeltaSE,
  MIN_CLUSTER_GAMES,
  NET_RATING_SIGMA,
  RATING_SIGMA,
  type CohortMetrics,
  type GameClusterRow,
  type MetricScope,
  type ReliabilityTier,
  type SeMethod,
} from './split-card.js';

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
  /** Two-sided unadjusted p-value. */
  p: number;
  /** Benjamini-Hochberg adjusted p-value (q-value) across the displayed family. */
  pAdj: number;
  /** BH-significant at q = 0.05 across the displayed family: the only "real difference" flag. */
  distinguishable: boolean;
  seMethod: SeMethod;
  scope: MetricScope;
}

export interface InferenceSummary {
  /** Number of simultaneous deltas displayed (the BH family size). */
  looks: number;
  method: 'benjamini-hochberg';
  fdrQ: number;
  discoveries: number;
  /** Expected number of spurious flags if each interval were judged separately at 95%. */
  expectedFalseFlagsUncorrected: number;
  /** P(at least one spurious flag) under the global null if judged separately at 95%. */
  pAnyFalseFlagUncorrected: number;
  /** True when uncorrected per-interval reading is likely to produce a spurious flag (>= 8 looks). */
  uncorrectedFlagsLikely: boolean;
  /** Cohorts are disjoint stint sets; the A-B SE adds variances (clustered by game when possible). */
  cohortsDisjoint: true;
  /** `game_cluster` when the rating deltas used game-clustered SEs, else the constant-sigma fallback. */
  ratingSeMethod: SeMethod;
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

export function computeDeltaInference(params: {
  cohortA: CohortMetrics;
  cohortB: CohortMetrics;
  clustersA?: readonly GameClusterRow[];
  clustersB?: readonly GameClusterRow[];
  isOnOffSplit: boolean;
  fdrQ?: number;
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
    const delta = hA.actual - hB.actual;
    let se = Math.hypot(hA.se, hB.se);
    let seMethod: SeMethod = hA.seMethod === hB.seMethod ? hA.seMethod : 'stint_ratio';

    const kind = ratingKinds[metric];
    if (kind && clustersA && clustersB) {
      const clustered = clusteredDeltaSE(clustersA, clustersB, kind);
      if (clustered !== null && clustered > 0) {
        se = clustered;
        seMethod = 'game_cluster';
        ratingSeMethod = 'game_cluster';
      }
    }
    if (kind && seMethod !== 'game_cluster') {
      // Constant-sigma fallback: sigma * sqrt(1/nA + 1/nB), net uses sqrt(2) * sigma.
      const sigma = kind === 'net' ? NET_RATING_SIGMA : RATING_SIGMA;
      const nA = Math.max(kind === 'def' ? cohortA.defPossessions : kind === 'off' ? cohortA.possessions : Math.min(cohortA.possessions, cohortA.defPossessions || cohortA.possessions), 1);
      const nB = Math.max(kind === 'def' ? cohortB.defPossessions : kind === 'off' ? cohortB.possessions : Math.min(cohortB.possessions, cohortB.defPossessions || cohortB.possessions), 1);
      se = sigma * Math.sqrt(1 / nA + 1 / nB);
      seMethod = 'constant_sigma';
    }
    se = Math.max(se, 1e-12);
    const z = delta / se;
    return { metric, delta, se, z, p: twoSidedP(z), seMethod };
  });

  const bh = benjaminiHochberg(
    raw.map((r) => r.p),
    fdrQ,
  );
  const isShare = (m: DeltaMetricId) => m === 'tsPct' || m === 'efgPct' || m === 'threeFreq' || m === 'rimFreq';

  const deltaHalos = {} as DeltaHalos;
  raw.forEach((r, i) => {
    const lo = r.delta - Z_95 * r.se;
    const hi = r.delta + Z_95 * r.se;
    deltaHalos[r.metric] = {
      metric: r.metric,
      delta: r.delta,
      se: r.se,
      ciLow: isShare(r.metric) ? Math.max(-1, lo) : lo,
      ciHigh: isShare(r.metric) ? Math.min(1, hi) : hi,
      z: r.z,
      p: r.p,
      pAdj: bh.adjusted[i] ?? 1,
      distinguishable: bh.rejected[i] ?? false,
      seMethod: r.seMethod,
      scope: scopes[r.metric],
    };
  });

  const looks = DELTA_METRIC_IDS.length;
  const discoveries = bh.rejected.filter(Boolean).length;
  const inference: InferenceSummary = {
    looks,
    method: 'benjamini-hochberg',
    fdrQ,
    discoveries,
    expectedFalseFlagsUncorrected: Number((looks * 0.05).toFixed(2)),
    pAnyFalseFlagUncorrected: Number((1 - Math.pow(0.95, looks)).toFixed(3)),
    uncorrectedFlagsLikely: looks >= 8,
    cohortsDisjoint: true,
    ratingSeMethod,
    note: `${looks} deltas shown at once; "distinguishable" uses Benjamini-Hochberg (FDR ${(fdrQ * 100).toFixed(0)}%). Judged one-by-one at 95%, expect ~${(looks * 0.05).toFixed(1)} spurious flags even if nothing differs.`,
  };

  const reliability = classifyDeltaReliability(deltaHalos.netRtg.se);
  return { deltaHalos, inference, reliability };
}

/* -------------------------------------------------------------------------- */
/* Confounding / balance diagnostics                                           */
/* -------------------------------------------------------------------------- */

/** Possession-weighted sufficient statistics per cohort (offense-side stints). */
export interface BalanceRawSums {
  possessions: number;
  vsTop10Def: number;
  garbageTime: number;
  clutch: number;
  playoffs: number;
  b2b: number;
  /** Possessions played in period >= 4. */
  lateGame: number;
  /** sum(possessions * score_diff) and sum(possessions * score_diff^2). */
  scoreDiffSum: number;
  scoreDiffSqSum: number;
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

export function computeBalanceDiagnostics(a: BalanceRawSums, b: BalanceRawSums): BalanceDiagnostics {
  const covariates: BalanceCovariate[] = [];
  const share = (id: string, label: string, na: number, nb: number) => {
    const pa = a.possessions > 0 ? na / a.possessions : 0;
    const pb = b.possessions > 0 ? nb / b.possessions : 0;
    const smd = shareSmd(pa, pb);
    covariates.push({ id, label, kind: 'share', a: pa, b: pb, smd, flagged: Math.abs(smd) >= BALANCE_SMD_THRESHOLD });
  };
  share('vsTop10Def', 'vs top-10 defense', a.vsTop10Def, b.vsTop10Def);
  share('garbageTime', 'garbage time', a.garbageTime, b.garbageTime);
  share('clutch', 'clutch', a.clutch, b.clutch);
  share('playoffs', 'playoffs', a.playoffs, b.playoffs);
  share('b2b', 'back-to-back', a.b2b, b.b2b);
  share('lateGame', '4th quarter', a.lateGame, b.lateGame);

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

const SCORE_STATE_FLAGS: ReadonlySet<string> = new Set(['garbage_time', 'clutch']);

/** Names of the filter terms that condition on the game score state (and therefore on luck). */
export function scoreConditioningTerms(node: FilterNode | undefined): string[] {
  if (!node) return [];
  switch (node.type) {
    case 'group':
      return node.children.flatMap((c) => scoreConditioningTerms(c));
    case 'not':
      return scoreConditioningTerms(node.child);
    case 'context':
      return SCORE_STATE_FLAGS.has(node.flag) ? [node.flag] : [];
    case 'range':
      return node.field === 'score_diff' ? ['score_diff'] : [];
    default:
      return [];
  }
}

export function buildResultWarnings(params: {
  ast: QueryAST;
  inference: InferenceSummary;
  balance: BalanceDiagnostics;
}): string[] {
  const { ast, inference, balance } = params;
  const warnings: string[] = [];

  const terms = [...new Set(scoreConditioningTerms(ast.filter))];
  if (terms.length > 0) {
    warnings.push(
      `Luck is biased under this filter: ${terms.join(', ')} selects on the score state, which is itself driven by shooting luck, so actual-minus-expected is not centred on 0.`,
    );
  }
  if (balance.imbalanced) {
    const labels = balance.covariates.filter((c) => c.flagged).map((c) => `${c.label} (SMD ${c.smd >= 0 ? '+' : ''}${c.smd.toFixed(2)})`);
    warnings.push(`Cohorts are unbalanced on ${labels.join(', ')}; the delta may reflect context, not the WOWY split.`);
  }
  if (inference.uncorrectedFlagsLikely) {
    warnings.push(
      `${inference.looks} deltas shown at once: ${inference.discoveries} flagged after Benjamini-Hochberg (FDR ${(inference.fdrQ * 100).toFixed(0)}%); read raw intervals one by one and expect ~${inference.expectedFalseFlagsUncorrected.toFixed(1)} spurious flags.`,
    );
  }
  if (inference.ratingSeMethod !== 'game_cluster') {
    warnings.push(
      `Fewer than ${MIN_CLUSTER_GAMES} games in a cohort: rating intervals use the constant-sigma approximation, not game-clustered errors.`,
    );
  }
  return warnings;
}
