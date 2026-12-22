import path from 'node:path';
import type { PlayerMeta, SportPlugin, TeamMeta } from '@fulcrum/core';
import { applySeasonFlags } from '../context-flags.js';
import { buildGameStints, periodLengthSec, type ClockFlagRule, type PlayAction } from '../stint-builder.js';
import { GameSchema, IngestError, type AdapterOutput, type DatasetAdapter, type Game } from '../types.js';
import { readCsv, type CsvRow } from './csv.js';

/**
 * Reference adapter: a small NBA play-by-play layout in CSV (documented in README "Using real data").
 * The clock is time REMAINING as M:SS[.f]; x/y are half-court feet (x -25..25, y 0..47).
 */

const FILES = ['teams.csv', 'players.csv', 'games.csv', 'starters.csv', 'pbp.csv'] as const;

/** Clutch: last 5:00 of Q4/OT within 5. Garbage time: last 7:00 of Q4 with an 18+ margin. */
export const NBA_CLOCK_RULES: readonly ClockFlagRule[] = [
  { flag: 'clutch', lastSec: 300, includeOvertime: true, matches: (d) => d <= 5 },
  { flag: 'garbage_time', lastSec: 420, includeOvertime: false, matches: (d) => d >= 18 },
];

function int(row: CsvRow, column: string, file: string): number {
  const v = Number(row.get(column));
  if (row.get(column) === '' || !Number.isInteger(v)) throw new IngestError(`${file}:${row.line} ${column} must be an integer`);
  return v;
}

function num(row: CsvRow, column: string): number {
  const v = Number(row.get(column));
  if (row.get(column) === '' || !Number.isFinite(v)) throw new IngestError(`pbp.csv:${row.line} ${column} must be a number`);
  return v;
}

const list = (s: string) => s.split(';').map((v) => v.trim()).filter(Boolean);

export function parseClock(clock: string, periodSec: number, line: number): number {
  const m = /^(\d{1,2}):([0-5]\d(?:\.\d+)?)$/.exec(clock);
  const remaining = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  if (!(remaining >= 0 && remaining <= periodSec)) throw new IngestError(`pbp.csv:${line} bad clock "${clock}"`);
  return Number((periodSec - remaining).toFixed(3));
}

function parseAction(row: CsvRow, plugin: SportPlugin): PlayAction {
  const period = int(row, 'period', 'pbp.csv');
  if (period < 1) throw new IngestError(`pbp.csv:${row.line} period must be >= 1`);
  const kind = row.get('event_type') as PlayAction['kind'];
  if (!['shot', 'free_throw', 'turnover', 'rebound', 'substitution'].includes(kind)) {
    throw new IngestError(`pbp.csv:${row.line} unknown event_type "${row.get('event_type')}"`);
  }
  const action: PlayAction = {
    seq: int(row, 'seq', 'pbp.csv'),
    period,
    elapsedSec: parseClock(row.get('clock'), periodLengthSec(plugin, period), row.line),
    kind,
    teamId: row.get('team_id'),
    playerId: row.get('player_id') || undefined,
    playerInId: row.get('player_in_id') || undefined,
  };
  if (kind === 'shot' || kind === 'free_throw') {
    const made = row.get('made');
    if (made !== '0' && made !== '1') throw new IngestError(`pbp.csv:${row.line} made must be 0 or 1`);
    action.made = made === '1';
  }
  if (kind === 'shot') {
    const points = int(row, 'points', 'pbp.csv');
    if (points !== 2 && points !== 3) throw new IngestError(`pbp.csv:${row.line} points must be 2 or 3`);
    action.points = points;
    action.x = num(row, 'x');
    action.y = num(row, 'y');
  }
  return action;
}

export const nbaCsvAdapter: DatasetAdapter = {
  name: 'nba-csv',
  version: '1.0.0',
  description: 'NBA play-by-play CSV directory: teams, players, games, starters, pbp',
  sport: 'nba',

  sourceFiles: (dir) => FILES.map((f) => path.join(dir, f)),

  load(dir, plugin): AdapterOutput {
    const at = (f: (typeof FILES)[number]) => path.join(dir, f);

    const teams: TeamMeta[] = readCsv(at('teams.csv'), ['id', 'abbr', 'name', 'city', 'primary_color', 'secondary_color']).map((r) => ({
      id: r.get('id'),
      sport: plugin.id,
      abbr: r.get('abbr'),
      name: r.get('name'),
      city: r.get('city'),
      primaryColor: r.get('primary_color'),
      secondaryColor: r.get('secondary_color'),
    }));
    const players: PlayerMeta[] = readCsv(at('players.csv'), ['id', 'name', 'short_name', 'team_id', 'position', 'jersey', 'aliases', 'archetype']).map((r) => ({
      id: r.get('id'),
      sport: plugin.id,
      name: r.get('name'),
      shortName: r.get('short_name'),
      teamId: r.get('team_id'),
      position: r.get('position'),
      jersey: int(r, 'jersey', 'players.csv'),
      aliases: list(r.get('aliases')),
      archetype: r.get('archetype'),
    }));

    const teamIds = new Set(teams.map((t) => t.id));
    const playerIds = new Set(players.map((p) => p.id));
    const games: Game[] = readCsv(at('games.csv'), ['game_id', 'date', 'season', 'game_type', 'home_team_id', 'away_team_id']).map((r) => {
      const parsed = GameSchema.safeParse({
        game_id: r.get('game_id'),
        date: r.get('date'),
        season: r.get('season'),
        game_type: r.get('game_type'),
        home_team_id: r.get('home_team_id'),
        away_team_id: r.get('away_team_id'),
      });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new IngestError(`games.csv:${r.line} ${issue?.path.join('.')}: ${issue?.message}`);
      }
      const g = parsed.data;
      if (!teamIds.has(g.home_team_id) || !teamIds.has(g.away_team_id) || g.home_team_id === g.away_team_id) {
        throw new IngestError(`games.csv:${r.line} needs two different known teams`);
      }
      return g;
    });
    const gameIds = new Set(games.map((g) => g.game_id));
    if (gameIds.size !== games.length) throw new IngestError('games.csv has duplicate game_id values');

    const starters = new Map<string, Map<number, Map<string, string[]>>>();
    for (const r of readCsv(at('starters.csv'), ['game_id', 'period', 'team_id', 'player_ids'])) {
      const gameId = r.get('game_id');
      const ids = list(r.get('player_ids'));
      if (!gameIds.has(gameId)) throw new IngestError(`starters.csv:${r.line} unknown game_id`);
      const unknown = ids.find((id) => !playerIds.has(id));
      if (unknown) throw new IngestError(`starters.csv:${r.line} unknown player ${unknown}`);
      const periods = starters.get(gameId) ?? new Map<number, Map<string, string[]>>();
      const period = int(r, 'period', 'starters.csv');
      const byTeam = periods.get(period) ?? new Map<string, string[]>();
      byTeam.set(r.get('team_id'), ids);
      periods.set(period, byTeam);
      starters.set(gameId, periods);
    }

    const actions = new Map<string, PlayAction[]>();
    const seen = new Set<string>();
    for (const r of readCsv(at('pbp.csv'), ['game_id', 'seq', 'period', 'clock', 'event_type', 'team_id', 'player_id', 'player_in_id', 'made', 'points', 'x', 'y'])) {
      const gameId = r.get('game_id');
      if (!gameIds.has(gameId)) throw new IngestError(`pbp.csv:${r.line} unknown game_id`);
      const action = parseAction(r, plugin);
      for (const id of [action.playerId, action.playerInId]) {
        if (id && !playerIds.has(id)) throw new IngestError(`pbp.csv:${r.line} unknown player ${id}`);
      }
      const key = `${gameId}|${action.seq}`;
      if (seen.has(key)) throw new IngestError(`pbp.csv:${r.line} duplicate seq ${action.seq}`);
      seen.add(key);
      const rows = actions.get(gameId) ?? [];
      rows.push(action);
      actions.set(gameId, rows);
    }

    const out: AdapterOutput = { teams, players, games, stints: [], events: [], warnings: [] };
    const carried: string[] = [];
    let rezoned = 0;
    for (const game of games) {
      const rows = actions.get(game.game_id);
      if (!rows) {
        out.warnings.push(`game ${game.game_id} has no play-by-play; skipped`);
        continue;
      }
      const built = buildGameStints(plugin, {
        game,
        starters: starters.get(game.game_id) ?? new Map(),
        actions: rows,
        clockRules: NBA_CLOCK_RULES,
      });
      for (const s of built.stints) out.stints.push(s);
      for (const e of built.events) out.events.push(e);
      carried.push(...built.warnings);
      rezoned += built.rezoned;
    }
    if (carried.length > 0) {
      out.warnings.push(`${carried.length} period lineup(s) were not listed and were carried over (first: ${carried[0]})`);
    }
    if (rezoned > 0) {
      out.warnings.push(`${rezoned} shot(s) had coordinates on the other side of the three-point line from their recorded points; the recorded value decided the zone`);
    }
    out.games = games.filter((g) => actions.has(g.game_id));
    for (const w of applySeasonFlags(plugin, out.games, out.stints, { events: out.events })) out.warnings.push(w);
    return out;
  },
};
