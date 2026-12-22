import {
  computeChemistryGraphData,
  type ChemistryGraphData,
  type PlayerMeta,
  type QueryAST,
  type RawChemistryEdgeStat,
  type RawChemistryNodeStat,
} from '@fulcrum/core';
import { resolveContext } from './context.js';
import { buildChemistrySql } from './cohort-sql.js';
import type { EndpointDeps } from './types.js';
import { num, parseStringList, str } from './util.js';

/** One distinct lineup's totals for one side (`fga` is read on offense only). */
export interface LineupTotals {
  ids: readonly string[];
  poss: number;
  pts: number;
  fga: number;
}

interface Totals {
  poss: number;
  pts: number;
  fga: number;
}

const emptyTotals = (): Totals => ({ poss: 0, pts: 0, fga: 0 });

function addTo(acc: Totals, row: LineupTotals): void {
  acc.poss += row.poss;
  acc.pts += row.pts;
  acc.fga += row.fga;
}

/**
 * Folds lineup totals into the team total and every roster node and unordered pair (`pairs[i][j - i - 1]` is
 * the pair of roster positions i < j). Membership is set membership, matching SQL `list_has` / `list_has_all`:
 * a lineup counts once per player however its ids are ordered, and ids outside the roster only feed the base.
 */
export function rollupLineups(rows: readonly LineupTotals[], roster: readonly PlayerMeta[]) {
  const position = new Map(roster.map((p, i) => [p.id, i]));
  const base = emptyTotals();
  const nodes = roster.map(emptyTotals);
  const pairs = roster.map((_, i) => Array.from({ length: roster.length - i - 1 }, emptyTotals));

  for (const row of rows) {
    addTo(base, row);
    const on = [...new Set(row.ids.map((id) => position.get(id)).filter((i): i is number => i !== undefined))].sort(
      (a, b) => a - b,
    );
    for (let a = 0; a < on.length; a++) {
      addTo(nodes[on[a]!]!, row);
      for (let b = a + 1; b < on.length; b++) addTo(pairs[on[a]!]![on[b]! - on[a]! - 1]!, row);
    }
  }
  return { base, nodes, pairs };
}

/**
 * The Interactive Chemistry Graph for the subject player's team: one DuckDB aggregate per side by lineup,
 * folded into roster nodes and pairs here.
 */
export async function computeChemistry(deps: EndpointDeps, ast: QueryAST): Promise<ChemistryGraphData> {
  const startMs = performance.now();
  const ctx = resolveContext(deps.index, ast, deps.sport, deps.coverage);
  const { team, teamPlayers } = ctx;
  const sql = buildChemistrySql(ctx.ast, team.id, ctx.plugin, ctx.gameIds);

  const [offRes, defRes, shotsRes] = await Promise.all([
    deps.queryAll(sql.offense),
    deps.queryAll(sql.defense),
    deps.queryAll(sql.shots),
  ]);

  const lineupRows = (res: typeof offRes): LineupTotals[] =>
    res.getRowObjects().map((r) => ({
      ids: parseStringList(r['lineup_ids']),
      poss: num(r['poss']),
      pts: num(r['pts']),
      fga: num(r['fga']),
    }));
  const off = rollupLineups(lineupRows(offRes), teamPlayers);
  const def = rollupLineups(lineupRows(defRes), teamPlayers);
  const shotCounts = new Map(
    shotsRes.getRowObjects().map((r) => [str(r['actor_id']), num(r['shots'])]),
  );

  const nodeStats: RawChemistryNodeStat[] = teamPlayers.map((p, i) => ({
    playerId: p.id,
    offPoss: off.nodes[i]!.poss,
    offPts: off.nodes[i]!.pts,
    defPoss: def.nodes[i]!.poss,
    defPts: def.nodes[i]!.pts,
    playerShots: shotCounts.get(p.id) ?? 0,
    teamShotsWithPlayer: off.nodes[i]!.fga,
  }));

  const edgeStats: RawChemistryEdgeStat[] = teamPlayers.flatMap((a, i) =>
    teamPlayers.slice(i + 1).map((b, k) => ({
      playerA: a.id,
      playerB: b.id,
      offPoss: off.pairs[i]![k]!.poss,
      offPts: off.pairs[i]![k]!.pts,
      defPoss: def.pairs[i]![k]!.poss,
      defPts: def.pairs[i]![k]!.pts,
    })),
  );

  return computeChemistryGraphData({
    ast,
    team,
    teamPlayers,
    teamBaseline: {
      offPoss: off.base.poss,
      offPts: off.base.pts,
      defPoss: def.base.poss,
      defPts: def.base.pts,
    },
    nodeStats,
    edgeStats,
    queryTimeMs: Number((performance.now() - startMs).toFixed(2)),
    footnote: ctx.footnote(),
    ratingSigma: deps.sigmas.rating,
    inferenceBasis: deps.basis,
  });
}
