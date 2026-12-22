import type { QueryAST } from '../ast/query-ast.js';
import type { PlayerMeta, TeamMeta } from '../schema/player.js';
import { benjaminiHochberg, twoSidedP } from '../stats/inference.js';
import { ratingPer100 } from '../stats/rates.js';
import { RATING_SIGMA } from './split-card.js';
import { SYNTHETIC_BASIS, type InferenceBasis } from '../stats/provenance.js';

/** Pairs sharing fewer possessions (either side) than this are marked `lowSample`, never dropped. */
export const MIN_EDGE_POSSESSIONS = 100;

export type ChemistryNodeRole = 'subject' | 'with' | 'without' | 'neutral';

export interface ChemistryNode {
  playerId: string;
  name: string;
  shortName: string;
  position: string;
  jersey: number;
  role: ChemistryNodeRole;
  possessions: number;
  offRtg: number | null;
  /** Null when the player has no defensive possessions under the filter (never a fake 0). */
  defRtg: number | null;
  netRtg: number | null;
  /** Share of team shot attempts taken by this player when on court */
  shotShare: number;
  /**
   * Percentage-point gap between this player's on-court shot share and the roster-average shot
   * share. A descriptive usage gap, not a counterfactual about the subject.
   */
  usageRipplePct: number;
  /** On/off: player's on-court NetRtg minus NetRtg of the team's possessions WITHOUT the player. */
  netRtgRipple: number | null;
}

export interface ChemistryEdge {
  source: string;
  target: string;
  sharedPossessions: number;
  sharedDefPossessions: number;
  offRtg: number | null;
  defRtg: number | null;
  netRtg: number | null;
  /**
   * On/off against the complement: pair NetRtg minus NetRtg of the team's possessions without the
   * pair (the baseline never contains the edge itself). Null when either side is undefined.
   */
  netRtgDelta: number | null;
  /** Standard error of `netRtgDelta` (sigma 112 per side, four independent samples). */
  netRtgDeltaSE: number | null;
  /** Fewer than MIN_EDGE_POSSESSIONS shared possessions: shown, but flagged as unreliable. */
  lowSample: boolean;
  isSubjectEdge: boolean;
  /** Two-sided p-value of `netRtgDelta / netRtgDeltaSE` (normal, constant sigma); null when untestable. */
  netRtgDeltaP?: number | null;
  /**
   * Benjamini-Hochberg (FDR 5%) across every testable edge of the graph (>= MIN_EDGE_POSSESSIONS shared
   * possessions, defined delta). False for low-sample or untestable edges. Because the SE is the
   * constant-sigma approximation (no per-game pair totals are scanned), every flag is `exploratory`.
   */
  distinguishable?: boolean;
  /** Always true: the interval ignores game clustering, so treat a flagged pair as a lead, not a finding. */
  exploratory?: boolean;
  seMethod?: 'constant_sigma';
  /** The sigma was not measured on this dataset: delta and SE are shown, never tested (ADR-0019 Amendment B). */
  uncalibrated?: boolean;
}

export interface ChemistryInference {
  method: 'benjamini-hochberg';
  fdrQ: number;
  /** Edges in the BH family (testable edges). */
  familySize: number;
  discoveries: number;
  exploratory: true;
  note: string;
}

export interface ChemistryGraphData {
  team: TeamMeta;
  subjectPlayerId: string;
  teamBaselineNetRtg: number;
  teamBaselineOffRtg: number;
  teamBaselineDefRtg: number;
  nodes: ChemistryNode[];
  edges: ChemistryEdge[];
  inference?: ChemistryInference;
  minEdgePossessions: number;
  queryTimeMs: number;
  footnote: string;
  inferenceBasis?: InferenceBasis;
}

export interface RawChemistryNodeStat {
  playerId: string;
  offPoss: number;
  offPts: number;
  defPoss: number;
  defPts: number;
  playerShots: number;
  teamShotsWithPlayer: number;
}

export interface RawChemistryEdgeStat {
  playerA: string;
  playerB: string;
  offPoss: number;
  offPts: number;
  defPoss: number;
  defPts: number;
}

export function computeChemistryGraphData(params: {
  ast: QueryAST;
  team: TeamMeta;
  teamPlayers: readonly PlayerMeta[];
  teamBaseline: { offPoss: number; offPts: number; defPoss: number; defPts: number };
  nodeStats: readonly RawChemistryNodeStat[];
  edgeStats: readonly RawChemistryEdgeStat[];
  queryTimeMs: number;
  footnote: string;
  /** Per-possession scoring SD of the sport (default: basketball's). */
  ratingSigma?: number;
  /** Calibration behind `ratingSigma` (default: the synthetic generator's). */
  inferenceBasis?: InferenceBasis;
}): ChemistryGraphData {
  const {
    ast,
    team,
    teamPlayers,
    teamBaseline,
    nodeStats,
    edgeStats,
    queryTimeMs,
    footnote,
  } = params;
  const inferenceBasis = params.inferenceBasis ?? SYNTHETIC_BASIS;
  const uncalibrated = inferenceBasis.calibration === 'uncalibrated';

  const rating = (pts: number, poss: number) => (poss > 0 ? ratingPer100(pts, poss) : null);
  const net = (offPts: number, offPoss: number, defPts: number, defPoss: number) => {
    const o = rating(offPts, offPoss);
    const d = rating(defPts, defPoss);
    return o === null || d === null ? null : o - d;
  };
  /** NetRtg of the team's possessions NOT in the given sub-sample (null if the complement is empty). */
  const complementNet = (offPts: number, offPoss: number, defPts: number, defPoss: number) =>
    net(teamBaseline.offPts - offPts, teamBaseline.offPoss - offPoss, teamBaseline.defPts - defPts, teamBaseline.defPoss - defPoss);

  const baseOffRtg = rating(teamBaseline.offPts, teamBaseline.offPoss) ?? 0;
  const baseDefRtg = rating(teamBaseline.defPts, teamBaseline.defPoss) ?? 0;
  const baseNetRtg = baseOffRtg - baseDefRtg;

  const nodeMap = new Map(nodeStats.map((n) => [n.playerId, n]));
  const withSet = new Set(ast.wowy.withIds);
  const withoutSet = new Set(ast.wowy.withoutIds);

  const avgShotShare =
    nodeStats.length > 0
      ? nodeStats.reduce(
          (acc, n) => acc + (n.teamShotsWithPlayer > 0 ? n.playerShots / n.teamShotsWithPlayer : 0),
          0,
        ) / nodeStats.length
      : 0.2;

  const nodes: ChemistryNode[] = teamPlayers.map((p) => {
    const stat = nodeMap.get(p.id);
    const offPoss = stat?.offPoss ?? 0;
    const defPoss = stat?.defPoss ?? 0;
    const offRtg = rating(stat?.offPts ?? 0, offPoss);
    const defRtg = rating(stat?.defPts ?? 0, defPoss);
    const netRtg = offRtg === null || defRtg === null ? null : offRtg - defRtg;
    const shotShare =
      stat && stat.teamShotsWithPlayer > 0 ? stat.playerShots / stat.teamShotsWithPlayer : 0;
    const without = complementNet(stat?.offPts ?? 0, offPoss, stat?.defPts ?? 0, defPoss);

    const role: ChemistryNodeRole =
      p.id === ast.subjectPlayerId
        ? 'subject'
        : withSet.has(p.id)
          ? 'with'
          : withoutSet.has(p.id)
            ? 'without'
            : 'neutral';

    return {
      playerId: p.id,
      name: p.name,
      shortName: p.shortName,
      position: p.position,
      jersey: p.jersey,
      role,
      possessions: Math.round(offPoss),
      offRtg,
      defRtg,
      netRtg,
      shotShare,
      usageRipplePct: (shotShare - avgShotShare) * 100,
      netRtgRipple: netRtg === null || without === null ? null : netRtg - without,
    };
  });

  const edges: ChemistryEdge[] = edgeStats
    .filter((e) => e.offPoss > 0 || e.defPoss > 0)
    .map((e) => {
      const offRtg = rating(e.offPts, e.offPoss);
      const defRtg = rating(e.defPts, e.defPoss);
      const netRtg = offRtg === null || defRtg === null ? null : offRtg - defRtg;
      const without = complementNet(e.offPts, e.offPoss, e.defPts, e.defPoss);
      const netRtgDelta = netRtg === null || without === null ? null : netRtg - without;
      const offWo = teamBaseline.offPoss - e.offPoss;
      const defWo = teamBaseline.defPoss - e.defPoss;
      const netRtgDeltaSE =
        netRtgDelta === null
          ? null
          : (params.ratingSigma ?? RATING_SIGMA) * Math.sqrt(1 / e.offPoss + 1 / e.defPoss + 1 / offWo + 1 / defWo);
      return {
        source: e.playerA,
        target: e.playerB,
        sharedPossessions: Math.round(e.offPoss),
        sharedDefPossessions: Math.round(e.defPoss),
        offRtg,
        defRtg,
        netRtg,
        netRtgDelta,
        netRtgDeltaSE,
        lowSample: Math.min(e.offPoss, e.defPoss) < MIN_EDGE_POSSESSIONS,
        isSubjectEdge: e.playerA === ast.subjectPlayerId || e.playerB === ast.subjectPlayerId,
        netRtgDeltaP: null as number | null,
        distinguishable: false,
        exploratory: true,
        seMethod: 'constant_sigma' as const,
        uncalibrated,
      };
    });

  // Multiplicity: BH across the testable edges (not low-sample, delta and SE defined).
  const testable = edges
    .map((edge, idx) => ({ edge, idx }))
    .filter(({ edge }) => !uncalibrated && !edge.lowSample && edge.netRtgDelta !== null && edge.netRtgDeltaSE !== null && edge.netRtgDeltaSE > 0);
  for (const { edge } of testable) edge.netRtgDeltaP = twoSidedP(edge.netRtgDelta! / edge.netRtgDeltaSE!);
  const bh = benjaminiHochberg(testable.map(({ edge }) => edge.netRtgDeltaP!), 0.05);
  testable.forEach(({ edge }, k) => {
    edge.distinguishable = bh.rejected[k] ?? false;
  });
  const discoveries = edges.filter((e) => e.distinguishable).length;

  return {
    team,
    subjectPlayerId: ast.subjectPlayerId,
    teamBaselineNetRtg: baseNetRtg,
    teamBaselineOffRtg: baseOffRtg,
    teamBaselineDefRtg: baseDefRtg,
    nodes,
    edges,
    inference: {
      method: 'benjamini-hochberg',
      fdrQ: 0.05,
      familySize: testable.length,
      discoveries,
      exploratory: true,
      note: uncalibrated
        ? `${inferenceBasis.calibrationNote} Pair deltas and intervals are descriptive only: no pair is tested or flagged.`
        : `Pair deltas use a constant-sigma SE (no game clustering) and Benjamini-Hochberg across ${testable.length} testable pairs: treat flagged pairs as exploratory leads.`,
    },
    minEdgePossessions: MIN_EDGE_POSSESSIONS,
    queryTimeMs,
    footnote,
    inferenceBasis,
  };
}
