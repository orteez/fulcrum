import {
  computeLineupContinuityBands,
  paceFromTotals,
  ratingPer100,
  regulationDurationSec,
  type QueryAST,
  type SeasonRibbonGame,
  type StintRibbonData,
  type StintRibbonSegment,
} from '@fulcrum/core';
import { RIBBON_GAME_WINDOW } from './constants.js';
import { resolveContext, type EntityIndex } from './context.js';
import { CohortSqlBuilder } from './cohort-sql.js';
import type { EndpointDeps } from './types.js';
import { num, parseStringList, str } from './util.js';

/**
 * Cache-key game id for a ribbon request: a requested id the team's ribbon cannot select (junk,
 * other team, outside the latest-games window) resolves to `null` (the default selection) so a client
 * cannot mint unbounded distinct keys for identical results.
 */
export function resolveRibbonCacheGameId(
  index: EntityIndex,
  teamRibbonGameIds: ReadonlyMap<string, ReadonlySet<string>>,
  ast: QueryAST,
  requestedGameId: string | undefined,
): string | null {
  const subject = index.player(ast.subjectPlayerId);
  let selectable: ReadonlySet<string> | undefined;
  if (subject) {
    const teamId = index.tenure.analysedTeamId(subject);
    const tenure = index.tenure.gameIds(subject, teamId);
    // A restricted tenure has its own latest window (ADR-0028); tenure ids are oldest first.
    selectable = tenure ? new Set(tenure.slice(-RIBBON_GAME_WINDOW)) : teamRibbonGameIds.get(teamId);
  }
  return requestedGameId && selectable?.has(requestedGameId) ? requestedGameId : null;
}

/**
 * Game Stint Ribbons + Lineup Continuity Bands + Season Trend Ribbons for the subject player's
 * team, highlighting stints matching Cohort A.
 */
export async function computeRibbons(
  deps: EndpointDeps,
  ast: QueryAST,
  requestedGameId?: string,
): Promise<StintRibbonData> {
  const startMs = performance.now();
  const ctx = resolveContext(deps.index, ast, deps.sport, deps.coverage);
  const { plugin, subject, team, teamPlayers } = ctx;
  const regulationSec = regulationDurationSec(plugin);
  const sql = new CohortSqlBuilder(ctx.ast, team.id, ctx.shortName, plugin, ctx.gameIds);

  // The team's latest games with the Cohort A breakdown
  const seasonRes = await deps.queryAll(sql.seasonGames());

  const seasonGames: SeasonRibbonGame[] = seasonRes
    .getRowObjects()
    .map((r) => {
      const oppId = str(r['opp_id']);
      const offPoss = num(r['off_poss']);
      const defPoss = num(r['def_poss']);
      const offRtg = ratingPer100(num(r['off_pts']), offPoss);
      const defRtg = ratingPer100(num(r['def_pts']), defPoss);
      const pace = paceFromTotals(offPoss, defPoss, num(r['off_dur']) + num(r['def_dur']), regulationSec);

      const caOffPoss = num(r['ca_off_poss']);
      const caDefPoss = num(r['ca_def_poss']);
      const caNet =
        caOffPoss > 0 && caDefPoss > 0
          ? ratingPer100(num(r['ca_off_pts']), caOffPoss) - ratingPer100(num(r['ca_def_pts']), caDefPoss)
          : null;

      return {
        gameId: str(r['game_id']),
        gameDate: str(r['game_date']),
        opponentAbbr: deps.index.team(oppId)?.abbr ?? oppId.toUpperCase(),
        isPlayoffs: num(r['is_playoffs']) > 0,
        possessions: Math.round(offPoss),
        pace,
        netRtg: offRtg - defRtg,
        cohortAPoss: Math.round(caOffPoss),
        cohortANetRtg: caNet,
      };
    })
    .reverse();

  const availableGames = [...seasonGames].reverse();
  const safeRequested =
    requestedGameId && /^[a-z0-9_-]+$/i.test(requestedGameId) ? requestedGameId : undefined;
  const selectedGameId =
    (safeRequested && availableGames.some((g) => g.gameId === safeRequested)
      ? safeRequested
      : undefined) ??
    availableGames.find((g) => g.cohortAPoss > 0)?.gameId ??
    availableGames[0]?.gameId ??
    null;

  let gameSegments: StintRibbonSegment[] = [];
  if (selectedGameId) {
    const segRes = await deps.queryAll(sql.gameSegments(selectedGameId));

    gameSegments = segRes.getRowObjects().map((r) => {
      const period = num(r['period']);
      const relStart = num(r['start_sec']);
      const dur = num(r['duration_sec']);
      const absStart = (period - 1) * plugin.periodDurationSec + relStart;
      const absEnd = absStart + dur;
      const offPoss = num(r['off_poss']);
      // Real defensive possessions of the paired opposing stint (they differ from offense in ~8% of
      // pairs); zero or missing means NO defensive rating, never an invented one.
      const defPoss = num(r['def_poss']);
      const offRtg = ratingPer100(num(r['off_pts']), offPoss);
      const defRtg = defPoss > 0 ? ratingPer100(num(r['def_pts']), defPoss) : null;
      // Single-side pace: both sides' possessions are this stint's, over two team-clocks of `dur`.
      const pace = paceFromTotals(offPoss, offPoss, dur * 2, regulationSec);
      return {
        stintId: str(r['stint_id']),
        gameId: str(r['game_id']),
        gameDate: str(r['game_date']),
        period,
        startSec: absStart,
        endSec: absEnd,
        durationSec: dur,
        possessions: offPoss,
        defPossessions: defPoss,
        pace,
        offRtg,
        defRtg,
        netRtg: defRtg === null ? null : offRtg - defRtg,
        scoreDiff: num(r['score_diff']),
        lineupIds: parseStringList(r['offense_ids']),
        matchesCohortA: num(r['match_a']) > 0,
        contextFlags: parseStringList(r['context_flags']),
      };
    });
  }

  const continuityBands = computeLineupContinuityBands(gameSegments, teamPlayers);

  return {
    team,
    subjectPlayerId: subject.id,
    selectedGameId,
    availableGames,
    gameSegments,
    continuityBands,
    seasonGames,
    queryTimeMs: Number((performance.now() - startMs).toFixed(2)),
    footnote: ctx.footnote(),
  };
}
