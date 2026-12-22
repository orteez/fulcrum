import {
  type FilterNode,
  type QueryAST,
  type RawTeamTotals,
  type SportEvent,
  type Stint,
} from '@fulcrum/core';

/** The oracle's OWN literals (deliberately not read from the sport plugins): shot events and key zones. */
const ORACLE_SHOT_TYPES: ReadonlySet<string> = new Set(['shot_2', 'shot_3', 'shot']);
const ORACLE_KEY_ZONES: ReadonlySet<string> = new Set(['rim', 'inner_slot']);

function hasAll(haystack: readonly string[], needles: readonly string[]): boolean {
  return needles.every((n) => haystack.includes(n));
}

function hasAny(haystack: readonly string[], needles: readonly string[]): boolean {
  return needles.some((n) => haystack.includes(n));
}

function matchesFilter(
  node: FilterNode,
  record: {
    teamIds: readonly string[];
    oppIds: readonly string[];
    contextFlags: readonly string[];
    scoreDiff: number;
    period: number;
    durationSec: number;
    possessions: number;
    gameDate: string;
    season: string;
  },
): boolean {
  switch (node.type) {
    case 'group':
      if (node.children.length === 0) return node.op === 'AND';
      return node.op === 'AND'
        ? node.children.every((c) => matchesFilter(c, record))
        : node.children.some((c) => matchesFilter(c, record));
    case 'not':
      return !matchesFilter(node.child, record);
    case 'lineup': {
      const target = node.side === 'opponent' ? record.oppIds : record.teamIds;
      if (node.op === 'has_all') return hasAll(target, node.playerIds);
      if (node.op === 'has_any') return hasAny(target, node.playerIds);
      return !hasAny(target, node.playerIds);
    }
    case 'context':
      return node.value
        ? record.contextFlags.includes(node.flag)
        : !record.contextFlags.includes(node.flag);
    case 'range': {
      const val =
        node.field === 'score_diff'
          ? record.scoreDiff
          : node.field === 'period'
            ? record.period
            : node.field === 'duration_sec'
              ? record.durationSec
              : record.possessions;
      if (node.min !== undefined && val < node.min) return false;
      if (node.max !== undefined && val > node.max) return false;
      return true;
    }
    case 'date_range':
      if (node.start && record.gameDate < node.start) return false;
      if (node.end && record.gameDate > node.end) return false;
      return true;
    case 'season':
      return node.seasons.some((s) => s === record.season);
  }
}

/** The oracle's own literal: flags that mean nothing unless some stint records them (ADR-0029). */
const ORACLE_RECORDED_ONLY: readonly string[] = ['home'];

/** A filter naming such a flag on a dataset that never records it matches nothing, under either polarity. */
function oracleFilter(filter: FilterNode | undefined, stints: readonly Stint[]): FilterNode | undefined {
  const missing = ORACLE_RECORDED_ONLY.filter(
    (flag) => !stints.some((s) => s.context_flags.includes(flag) || s.defense_context_flags?.includes(flag)),
  );
  const names = (node: FilterNode): boolean => {
    if (node.type === 'context') return missing.includes(node.flag);
    if (node.type === 'not') return names(node.child);
    return node.type === 'group' && node.children.some(names);
  };
  return filter && names(filter) ? { type: 'group', op: 'OR', children: [] } : filter;
}

function accumulate(acc: RawTeamTotals, s: Stint): void {
  acc.possessions += s.possessions;
  acc.durationSec += s.duration_sec;
  acc.points += s.points;
  acc.expectedPoints += s.expected_points;
  acc.fga += s.fga;
  acc.fgm += s.fgm;
  acc.fg3a += s.fg3a;
  acc.fg3m += s.fg3m;
  acc.fta += s.fta;
  acc.ftm += s.ftm;
  acc.tov += s.tov;
  acc.oreb += s.oreb;
}

function emptyTotals(): RawTeamTotals {
  return {
    possessions: 0,
    durationSec: 0,
    points: 0,
    expectedPoints: 0,
    fga: 0,
    fgm: 0,
    fg3a: 0,
    fg3m: 0,
    fta: 0,
    ftm: 0,
    tov: 0,
    oreb: 0,
  };
}

export interface OracleCohortRaw {
  off: RawTeamTotals;
  def: RawTeamTotals;
  /** Shot events counted for the zone / rim-frequency population (team in ON/OFF, subject otherwise). */
  shotAttempts: number;
  rimAttempts: number;
}

/**
 * The games that count for `playerId` on `teamId` (ADR-0028), derived game by game from raw lineups and
 * deliberately not sharing the engine's run-based derivation: a game counts when the player's appearances on
 * both sides of it (where they exist, within that season) were for this team.
 */
function oracleTenure(
  playerId: string,
  teamId: string,
  rosterTeamId: string,
  stints: readonly Stint[],
): (gameId: string) => boolean {
  interface Seen {
    key: string;
    season: string;
    team: string;
  }
  const games = new Map<string, { key: string; season: string }>();
  const seen = new Map<string, Seen>();
  for (const s of stints) {
    const key = `${s.game_date} ${s.game_id}`;
    games.set(s.game_id, { key, season: s.season });
    if (s.offense_ids.includes(playerId)) seen.set(s.game_id, { key, season: s.season, team: s.offense_team_id });
    if (s.defense_ids.includes(playerId)) seen.set(s.game_id, { key, season: s.season, team: s.defense_team_id });
  }
  const appearances = [...seen.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
  const latest = appearances[appearances.length - 1];
  const member = new Set<string>();
  for (const [gameId, game] of games) {
    if (!latest) {
      member.add(gameId);
      continue;
    }
    const season = appearances.filter((a) => a.season === game.season);
    const before = [...season].reverse().find((a) => a.key <= game.key);
    const after = season.find((a) => a.key >= game.key);
    if (!before && !after) continue;
    if (before && before.team !== teamId) continue;
    if (after && after.team !== teamId) continue;
    // Past the last appearance ever, with a roster move elsewhere: gone.
    if (!after && before === latest && rosterTeamId !== teamId) continue;
    member.add(gameId);
  }
  return (gameId) => member.has(gameId);
}

/**
 * Raw per-cohort totals only. The oracle intentionally stops BEFORE the shared metric layer
 * (`buildCohortMetrics`): metrics derived from these totals are checked by an independent
 * reimplementation in the tests, so a mirrored bug in the metric layer cannot hide (ADR-0019).
 */
export interface OracleResult {
  cohortA: OracleCohortRaw;
  cohortB: OracleCohortRaw;
  zoneCountsA: Record<string, number>;
  zoneCountsB: Record<string, number>;
}

/**
 * Independent brute-force TypeScript reference oracle operating directly on raw
 * Stint and SportEvent arrays. Used by unit tests and `pnpm eval` to mathematically
 * prove DuckDB SQL compiler correctness with zero shared SQL code.
 */
export function evaluateQueryWithOracle(
  ast: QueryAST,
  subjectTeamId: string,
  stints: readonly Stint[],
  events: readonly SportEvent[],
  /** The subject's `players.teamId`; differs from the analysed team only after an unplayed move. */
  rosterTeamId: string = subjectTeamId,
): OracleResult {
  const subject = ast.subjectPlayerId;
  const withIds = ast.wowy.withIds.filter((id) => id !== subject);
  const withoutIds = ast.wowy.withoutIds.filter((id) => id !== subject);

  const inTenure = oracleTenure(subject, subjectTeamId, rosterTeamId, stints);
  const astFilter = oracleFilter(ast.filter, stints);

  const inCohortA = (ids: readonly string[]) => {
    if (!ids.includes(subject)) return false;
    if (withIds.length > 0 && !hasAll(ids, withIds)) return false;
    if (withoutIds.length > 0 && hasAny(ids, withoutIds)) return false;
    return true;
  };

  const inCohortB = (ids: readonly string[]) => {
    if (withIds.length > 0 && withoutIds.length > 0) {
      return ids.includes(subject) && !(hasAll(ids, withIds) && !hasAny(ids, withoutIds));
    }
    if (withIds.length > 0) {
      return ids.includes(subject) && !hasAll(ids, withIds);
    }
    if (withoutIds.length > 0) {
      return ids.includes(subject) && hasAny(ids, withoutIds);
    }
    return !ids.includes(subject);
  };

  const offA = emptyTotals();
  const offB = emptyTotals();
  const defA = emptyTotals();
  const defB = emptyTotals();
  const stintById = new Map(stints.map((s) => [s.stint_id, s]));

  for (const s of stints) {
    // Offensive perspective
    const offOk =
      !astFilter ||
      matchesFilter(astFilter, {
        teamIds: s.offense_ids,
        oppIds: s.defense_ids,
        contextFlags: s.context_flags,
        scoreDiff: s.score_diff,
        period: s.period,
        durationSec: s.duration_sec,
        possessions: s.possessions,
        gameDate: s.game_date,
        season: s.season,
      });
    if (offOk && s.offense_team_id === subjectTeamId && inTenure(s.game_id)) {
      if (inCohortA(s.offense_ids)) accumulate(offA, s);
      if (inCohortB(s.offense_ids)) accumulate(offB, s);
    }

    // Defensive perspective (inverted score_diff, defense context flags & swapped team/opponent)
    const defOk =
      !astFilter ||
      matchesFilter(astFilter, {
        teamIds: s.defense_ids,
        oppIds: s.offense_ids,
        contextFlags: s.defense_context_flags ?? s.context_flags,
        scoreDiff: -s.score_diff,
        period: s.period,
        durationSec: s.duration_sec,
        possessions: s.possessions,
        gameDate: s.game_date,
        season: s.season,
      });
    if (defOk && s.defense_team_id === subjectTeamId && inTenure(s.game_id)) {
      if (inCohortA(s.defense_ids)) accumulate(defA, s);
      if (inCohortB(s.defense_ids)) accumulate(defB, s);
    }
  }

  const zoneCountsA: Record<string, number> = {};
  const zoneCountsB: Record<string, number> = {};
  let totalA = 0;
  let totalB = 0;
  let rimA = 0;
  let rimB = 0;
  const isOnOffSplit = withIds.length === 0 && withoutIds.length === 0;

  for (const e of events) {
    if (!ORACLE_SHOT_TYPES.has(e.event_type)) continue;
    const parentStint = stintById.get(e.stint_id);
    const ok =
      !astFilter ||
      matchesFilter(astFilter, {
        teamIds: e.offense_ids,
        oppIds: e.defense_ids,
        contextFlags: e.context_flags,
        scoreDiff: e.score_diff,
        period: e.period,
        durationSec: parentStint?.duration_sec ?? 0,
        possessions: parentStint?.possessions ?? 0,
        gameDate: e.game_date,
        season: e.season,
      });
    if (!ok || e.team_id !== subjectTeamId || !inTenure(e.game_id)) continue;

    const matchAEvent = isOnOffSplit
      ? inCohortA(e.offense_ids)
      : e.actor_id === subject && inCohortA(e.offense_ids);
    if (matchAEvent) {
      zoneCountsA[e.shot_zone] = (zoneCountsA[e.shot_zone] ?? 0) + 1;
      totalA++;
      if (ORACLE_KEY_ZONES.has(e.shot_zone)) rimA++;
    }
    const matchBEvent = isOnOffSplit
      ? !e.offense_ids.includes(subject)
      : e.actor_id === subject && inCohortB(e.offense_ids);
    if (matchBEvent) {
      zoneCountsB[e.shot_zone] = (zoneCountsB[e.shot_zone] ?? 0) + 1;
      totalB++;
      if (ORACLE_KEY_ZONES.has(e.shot_zone)) rimB++;
    }
  }

  return {
    cohortA: { off: offA, def: defA, shotAttempts: totalA, rimAttempts: rimA },
    cohortB: { off: offB, def: defB, shotAttempts: totalB, rimAttempts: rimB },
    zoneCountsA,
    zoneCountsB,
  };
}

export interface ChemistryPairOracleResult {
  sharedPossessions: number;
  offRtg: number;
  defRtg: number;
  netRtg: number;
}

/**
 * Independent brute-force TypeScript oracle computing exact shared possessions
 * and ratings for a teammate pair on a given team under an optional FilterNode.
 */
export function evaluateChemistryPairWithOracle(
  teamId: string,
  playerA: string,
  playerB: string,
  filter: FilterNode | undefined,
  stints: readonly Stint[],
  /** Restricts to this player's tenure with the team (ADR-0028); omit for every team game. */
  subject?: { playerId: string; rosterTeamId?: string },
): ChemistryPairOracleResult {
  const inTenure = subject
    ? oracleTenure(subject.playerId, teamId, subject.rosterTeamId ?? teamId, stints)
    : () => true;
  const effective = oracleFilter(filter, stints);
  let offPoss = 0;
  let offPts = 0;
  let defPoss = 0;
  let defPts = 0;

  for (const s of stints) {
    if (!inTenure(s.game_id)) continue;
    if (s.offense_team_id === teamId && s.offense_ids.includes(playerA) && s.offense_ids.includes(playerB)) {
      const ok =
        !effective ||
        matchesFilter(effective, {
          teamIds: s.offense_ids,
          oppIds: s.defense_ids,
          contextFlags: s.context_flags,
          scoreDiff: s.score_diff,
          period: s.period,
          durationSec: s.duration_sec,
          possessions: s.possessions,
          gameDate: s.game_date,
          season: s.season,
        });
      if (ok) {
        offPoss += s.possessions;
        offPts += s.points;
      }
    }
    if (s.defense_team_id === teamId && s.defense_ids.includes(playerA) && s.defense_ids.includes(playerB)) {
      const ok =
        !effective ||
        matchesFilter(effective, {
          teamIds: s.defense_ids,
          oppIds: s.offense_ids,
          contextFlags: s.defense_context_flags ?? s.context_flags,
          scoreDiff: -s.score_diff,
          period: s.period,
          durationSec: s.duration_sec,
          possessions: s.possessions,
          gameDate: s.game_date,
          season: s.season,
        });
      if (ok) {
        defPoss += s.possessions;
        defPts += s.points;
      }
    }
  }

  const offRtg = offPoss > 0 ? (offPts / offPoss) * 100 : 0;
  const defRtg = defPoss > 0 ? (defPts / defPoss) * 100 : 0;
  return {
    sharedPossessions: Math.round(offPoss),
    offRtg,
    defRtg,
    netRtg: offRtg - defRtg,
  };
}
