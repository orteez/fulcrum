import type { QueryAST } from '../ast/query-ast.js';
import type { PlayerMeta, TeamMeta } from '../schema/player.js';

export type ChemistryNodeRole = 'subject' | 'with' | 'without' | 'neutral';

export interface ChemistryNode {
  playerId: string;
  name: string;
  shortName: string;
  position: string;
  jersey: number;
  role: ChemistryNodeRole;
  possessions: number;
  offRtg: number;
  defRtg: number;
  netRtg: number;
  /** Share of team shot attempts taken by this player when on court */
  shotShare: number;
  /** Difference in subject's OffRtg/NetRtg when this player shares court vs baseline */
  usageRipplePct: number;
  netRtgRipple: number;
}

export interface ChemistryEdge {
  source: string;
  target: string;
  sharedPossessions: number;
  offRtg: number;
  defRtg: number;
  netRtg: number;
  /** Edge NetRtg minus team baseline NetRtg */
  netRtgDelta: number;
  isSubjectEdge: boolean;
}

export interface ChemistryGraphData {
  team: TeamMeta;
  subjectPlayerId: string;
  teamBaselineNetRtg: number;
  teamBaselineOffRtg: number;
  teamBaselineDefRtg: number;
  nodes: ChemistryNode[];
  edges: ChemistryEdge[];
  queryTimeMs: number;
  footnote: string;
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
  subjectBaseShotShare: number;
  queryTimeMs: number;
  footnote: string;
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

  const baseOffRtg = teamBaseline.offPoss > 0 ? (teamBaseline.offPts / teamBaseline.offPoss) * 100 : 0;
  const baseDefRtg = teamBaseline.defPoss > 0 ? (teamBaseline.defPts / teamBaseline.defPoss) * 100 : 0;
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
    const offRtg = offPoss > 0 ? ((stat?.offPts ?? 0) / offPoss) * 100 : 0;
    const defRtg = defPoss > 0 ? ((stat?.defPts ?? 0) / defPoss) * 100 : 0;
    const netRtg = offRtg - defRtg;
    const shotShare =
      stat && stat.teamShotsWithPlayer > 0 ? stat.playerShots / stat.teamShotsWithPlayer : 0;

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
      netRtgRipple: netRtg - baseNetRtg,
    };
  });

  const edges: ChemistryEdge[] = edgeStats
    .filter((e) => e.offPoss > 0 || e.defPoss > 0)
    .map((e) => {
      const offRtg = e.offPoss > 0 ? (e.offPts / e.offPoss) * 100 : 0;
      const defRtg = e.defPoss > 0 ? (e.defPts / e.defPoss) * 100 : 0;
      const netRtg = offRtg - defRtg;
      return {
        source: e.playerA,
        target: e.playerB,
        sharedPossessions: Math.round(e.offPoss),
        offRtg,
        defRtg,
        netRtg,
        netRtgDelta: netRtg - baseNetRtg,
        isSubjectEdge: e.playerA === ast.subjectPlayerId || e.playerB === ast.subjectPlayerId,
      };
    });

  return {
    team,
    subjectPlayerId: ast.subjectPlayerId,
    teamBaselineNetRtg: baseNetRtg,
    teamBaselineOffRtg: baseOffRtg,
    teamBaselineDefRtg: baseDefRtg,
    nodes,
    edges,
    queryTimeMs,
    footnote,
  };
}
