import { ratingPer100, type SportPlugin, type Stint } from '@fulcrum/core';
import type { Game, IngestEvent } from './types.js';

const DAY_MS = 86_400_000;

export interface SeasonFlagOptions {
  /** How many teams count as "top" in the vs_top10_* flags. */
  topN?: number;
  /** Shot events of these stints; they take their stint's offense flags. */
  events?: IngestEvent[];
}

const day = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY_MS;

/**
 * Adds the flags that need the whole schedule or season: `playoffs` (game type), `home`, `b2b` and
 * `rest_adv` (dates of the games PRESENT in the source) and `vs_top10_*` (season ratings computed
 * from these stints, in-sample). Mutates the stints; `context_flags` describe the offense's
 * perspective, `defense_context_flags` the defense's; shot events take their stint's offense flags. Only flags the plugin defines are emitted.
 */
export function applySeasonFlags(
  plugin: SportPlugin,
  games: readonly Game[],
  stints: Stint[],
  options: SeasonFlagOptions = {},
): string[] {
  const topN = options.topN ?? 10;
  const known = new Set(plugin.contextFlags.map((f) => f.id));
  const warnings: string[] = [];

  /** `${gameId}|${teamId}` -> days since the team's previous game (undefined for its first). */
  const rest = new Map<string, number>();
  const lastPlayed = new Map<string, number>();
  for (const g of [...games].sort((a, b) => a.date.localeCompare(b.date) || a.game_id.localeCompare(b.game_id))) {
    for (const team of [g.home_team_id, g.away_team_id]) {
      const key = `${g.season}|${team}`;
      const previous = lastPlayed.get(key);
      if (previous !== undefined) rest.set(`${g.game_id}|${team}`, day(g.date) - previous);
      lastPlayed.set(key, day(g.date));
    }
  }

  const topDef = new Set<string>();
  const topOff = new Set<string>();
  for (const season of new Set(games.map((g) => g.season))) {
    const off = new Map<string, [number, number]>();
    const def = new Map<string, [number, number]>();
    const bump = (m: Map<string, [number, number]>, team: string, pts: number, poss: number) => {
      const [p, n] = m.get(team) ?? [0, 0];
      m.set(team, [p + pts, n + poss]);
    };
    for (const s of stints) {
      if (s.season !== season) continue;
      bump(off, s.offense_team_id, s.points, s.possessions);
      bump(def, s.defense_team_id, s.points, s.possessions);
    }
    const rank = (m: Map<string, [number, number]>, higherIsBetter: boolean) =>
      [...m]
        .filter(([, [, poss]]) => poss > 0)
        .map(([team, [pts, poss]]) => ({ team, rtg: ratingPer100(pts, poss) }))
        .sort((a, b) => (higherIsBetter ? b.rtg - a.rtg : a.rtg - b.rtg) || a.team.localeCompare(b.team));
    const offRank = rank(off, true);
    if (offRank.length <= topN) {
      warnings.push(`season ${season}: ${offRank.length} team(s), so "top ${topN}" is meaningless; vs_top10_* flags omitted`);
      continue;
    }
    for (const { team } of offRank.slice(0, topN)) topOff.add(`${season}|${team}`);
    for (const { team } of rank(def, false).slice(0, topN)) topDef.add(`${season}|${team}`);
  }

  const gameById = new Map(games.map((g) => [g.game_id, g]));
  for (const s of stints) {
    const game = gameById.get(s.game_id)!;
    const flagsFor = (team: string, opponent: string, base: readonly string[]) => {
      const flags = [...base];
      const add = (flag: string, on: boolean) => {
        if (on && known.has(flag)) flags.push(flag);
      };
      const mine = rest.get(`${s.game_id}|${team}`);
      const theirs = rest.get(`${s.game_id}|${opponent}`);
      add('playoffs', game.game_type === 'playoffs');
      add('home', game.home_team_id === team);
      add('b2b', mine === 1);
      add('rest_adv', mine !== undefined && theirs !== undefined && mine > theirs);
      add('vs_top10_def', topDef.has(`${s.season}|${opponent}`));
      add('vs_top10_off', topOff.has(`${s.season}|${opponent}`));
      return flags;
    };
    const inGame = s.context_flags;
    s.context_flags = flagsFor(s.offense_team_id, s.defense_team_id, inGame);
    s.defense_context_flags = flagsFor(s.defense_team_id, s.offense_team_id, inGame);
  }
  const offenseFlags = new Map(stints.map((s) => [s.stint_id, s.context_flags]));
  for (const e of options.events ?? []) e.context_flags = [...(offenseFlags.get(e.stint_id) ?? e.context_flags)];
  return warnings;
}
