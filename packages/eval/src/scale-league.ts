/**
 * League-shaped dataset for the scale benchmark (ADR-0026): 30 teams with 17-man rosters. The default
 * benchmark only adds games to 4 teams with 6-man rosters, which hides the two things a real league changes:
 * one team is a small slice of the table, and chemistry has 136 player pairs instead of 15.
 *
 * The generator is not touched (its rows and golden digest are pinned, ADR-0010): its output is re-labelled
 * here. Every generated game is assigned two league teams and every possession window a 5-man lineup from
 * that team's rotation, shared by both sides' stints and their shots; all box-score numbers stay as generated.
 * The 4 generator teams keep their ids and six players, so the benchmark's query mix runs unchanged.
 */
import {
  generateNbaDataset,
  NBA_PLAYERS,
  NBA_TEAMS,
  writeParquetDataset,
  type GeneratedDataset,
} from '@fulcrum/engine';
import type { PlayerMeta, TeamMeta } from '@fulcrum/core';

export const LEAGUE_TEAMS = 30;
export const LEAGUE_ROSTER_SIZE = 17;
/** 30 x 82 / 2 regular-season games plus a playoffs' worth. */
export const LEAGUE_GAMES = 1312;
/** Distinct 5-man lineups a team draws from (a real NBA season has a few hundred per team). */
export const LEAGUE_LINEUPS_PER_TEAM = 400;

const SEED = 20260421;

/** FNV-1a: deterministic choice without consuming any generator RNG. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  // Final avalanche: FNV-1a alone leaves similar keys (window 0, 80, 160, ...) correlated in the high bits.
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function leagueTeams(): TeamMeta[] {
  const extra = Array.from({ length: LEAGUE_TEAMS - NBA_TEAMS.length }, (_, i): TeamMeta => {
    const n = String(i + 1).padStart(2, '0');
    return { ...NBA_TEAMS[0]!, id: `lg${n}`, abbr: `L${n}`, name: `League ${n}`, city: `City ${n}` };
  });
  return [...NBA_TEAMS, ...extra];
}

function leagueRoster(team: TeamMeta): PlayerMeta[] {
  const base: PlayerMeta[] = NBA_PLAYERS.filter((p) => p.teamId === team.id).map(
    ({ id, sport, name, shortName, teamId, position, jersey, aliases, archetype }) =>
      ({ id, sport, name, shortName, teamId, position, jersey, aliases, archetype }),
  );
  const bench = Array.from({ length: LEAGUE_ROSTER_SIZE - base.length }, (_, i): PlayerMeta => {
    const id = `bench_${team.id}_${String(i + 1).padStart(2, '0')}`;
    return { id, sport: 'nba', name: id, shortName: id, teamId: team.id, position: 'G', jersey: 60 + i, aliases: [], archetype: 'bench' };
  });
  return [...base, ...bench];
}

/** The team's rotation: distinct lineups, weighted to the first six, with every rostered player in at least one. */
function lineupPool(roster: readonly PlayerMeta[]): string[][] {
  const weights = roster.map((_, i) => (i < 6 ? 6 : 1.5 - (i - 6) * 0.1));
  const seen = new Set<string>();
  const pool: string[][] = [];
  for (let attempt = 0; pool.length < LEAGUE_LINEUPS_PER_TEAM; attempt++) {
    const picked: number[] = [];
    // The first lineups are anchored on each player in turn, so nobody is rostered but never on court.
    if (attempt < roster.length) picked.push(attempt);
    for (let slot = picked.length; slot < 5; slot++) {
      let total = 0;
      for (let i = 0; i < weights.length; i++) if (!picked.includes(i)) total += weights[i]!;
      let r = hash(`${roster[0]!.teamId}|${attempt}|${slot}`) * total;
      let choice = -1;
      for (let i = 0; i < weights.length; i++) {
        if (picked.includes(i)) continue;
        choice = i;
        r -= weights[i]!;
        if (r <= 0) break;
      }
      picked.push(choice);
    }
    const key = [...picked].sort((a, b) => a - b).join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    pool.push(picked.map((i) => roster[i]!.id));
  }
  return pool;
}

export function generateLeagueDataset(
  games: number = LEAGUE_GAMES,
): GeneratedDataset & { teams: TeamMeta[]; players: PlayerMeta[] } {
  const teams = leagueTeams();
  const rosters = teams.map(leagueRoster);
  const pools = rosters.map(lineupPool);
  const { stints, events } = generateNbaDataset({ games, seed: SEED });

  /** Game id -> generator team id -> league team index (schedule: every team meets every other in turn). */
  const matchups = new Map<string, Map<string, number>>();
  const matchup = (gameId: string, offTeam: string, defTeam: string): Map<string, number> => {
    let m = matchups.get(gameId);
    if (!m) {
      const g = matchups.size;
      const home = g % LEAGUE_TEAMS;
      const away = (home + 1 + (Math.floor(g / LEAGUE_TEAMS) % (LEAGUE_TEAMS - 1))) % LEAGUE_TEAMS;
      m = new Map([[offTeam, home], [defTeam, away]]);
      matchups.set(gameId, m);
    }
    return m;
  };
  const lineups = new Map<string, string[]>();
  const lineup = (team: number, window: string): string[] => {
    const key = `${team}|${window}`;
    let l = lineups.get(key);
    if (!l) {
      // Squared uniform: a few lineups play most windows, the long tail plays a handful.
      l = pools[team]![Math.floor(hash(key) ** 2 * LEAGUE_LINEUPS_PER_TEAM)]!;
      lineups.set(key, l);
    }
    return l;
  };

  /** Stint id -> generator player id -> league player id, for that stint's offense. */
  const actors = new Map<string, Map<string, string>>();
  const leagueStints = stints.map((s) => {
    const m = matchup(s.game_id, s.offense_team_id, s.defense_team_id);
    const off = m.get(s.offense_team_id)!;
    const def = m.get(s.defense_team_id)!;
    const window = `${s.game_id}|${s.period}|${s.start_sec}`;
    const offIds = lineup(off, window);
    actors.set(s.stint_id, new Map(s.offense_ids.map((id, i) => [id, offIds[i]!])));
    return { ...s, offense_team_id: teams[off]!.id, defense_team_id: teams[def]!.id, offense_ids: offIds, defense_ids: lineup(def, window) };
  });
  const stintById = new Map(leagueStints.map((s) => [s.stint_id, s]));
  const leagueEvents = events.map((e) => {
    const s = stintById.get(e.stint_id)!;
    return {
      ...e,
      team_id: s.offense_team_id,
      opponent_team_id: s.defense_team_id,
      actor_id: actors.get(e.stint_id)!.get(e.actor_id)!,
      offense_ids: s.offense_ids,
      defense_ids: s.defense_ids,
    };
  });

  return { teams, players: rosters.flat(), stints: leagueStints, events: leagueEvents };
}

export async function writeLeagueDataset(dataDir: string, games: number = LEAGUE_GAMES): Promise<void> {
  await writeParquetDataset(dataDir, { seed: SEED, games, generate: () => generateLeagueDataset(games) });
}
