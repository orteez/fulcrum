import {
  computeChemistryGraphData,
  type ChemistryGraphData,
  type QueryAST,
  type RawChemistryEdgeStat,
  type RawChemistryNodeStat,
} from '@fulcrum/core';
import { resolveContext } from './context.js';
import { buildChemistrySql } from './cohort-sql.js';
import type { EndpointDeps } from './types.js';
import { num, str } from './util.js';

/**
 * The Interactive Chemistry Graph for the subject player's team, from single-scan DuckDB
 * conditional aggregation across all roster nodes and pairs.
 */
export async function computeChemistry(deps: EndpointDeps, ast: QueryAST): Promise<ChemistryGraphData> {
  const startMs = performance.now();
  const ctx = resolveContext(deps.index, ast, deps.sport);
  const { team, teamPlayers } = ctx;
  const sql = buildChemistrySql(ast, team.id, teamPlayers, ctx.plugin, ctx.gameIds);

  const [offRes, defRes, shotsRes] = await Promise.all([
    deps.queryAll(sql.offense),
    deps.queryAll(sql.defense),
    deps.queryAll(sql.shots),
  ]);

  const oRow = offRes.getRowObjects()[0] ?? {};
  const dRow = defRes.getRowObjects()[0] ?? {};
  const shotCounts = new Map(
    shotsRes.getRowObjects().map((r) => [str(r['actor_id']), num(r['shots'])]),
  );

  const nodeStats: RawChemistryNodeStat[] = teamPlayers.map((p, idx) => ({
    playerId: p.id,
    offPoss: num(oRow[`n_${idx}_op`]),
    offPts: num(oRow[`n_${idx}_opt`]),
    defPoss: num(dRow[`n_${idx}_dp`]),
    defPts: num(dRow[`n_${idx}_dpt`]),
    playerShots: shotCounts.get(p.id) ?? 0,
    teamShotsWithPlayer: num(oRow[`n_${idx}_fga`]),
  }));

  const edgeStats: RawChemistryEdgeStat[] = sql.pairs.map(([playerA, playerB], idx) => ({
    playerA,
    playerB,
    offPoss: num(oRow[`e_${idx}_op`]),
    offPts: num(oRow[`e_${idx}_opt`]),
    defPoss: num(dRow[`e_${idx}_dp`]),
    defPts: num(dRow[`e_${idx}_dpt`]),
  }));

  return computeChemistryGraphData({
    ast,
    team,
    teamPlayers,
    teamBaseline: {
      offPoss: num(oRow['base_op']),
      offPts: num(oRow['base_opt']),
      defPoss: num(dRow['base_dp']),
      defPts: num(dRow['base_dpt']),
    },
    nodeStats,
    edgeStats,
    queryTimeMs: Number((performance.now() - startMs).toFixed(2)),
    footnote: ctx.footnote(),
    ratingSigma: ctx.plugin.ratingSigmas.rating,
  });
}
