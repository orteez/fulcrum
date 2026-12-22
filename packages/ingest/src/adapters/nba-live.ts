import fs from 'node:fs';
import path from 'node:path';
import type { PlayerMeta, SportPlugin, TeamMeta } from '@fulcrum/core';
import { applySeasonFlags } from '../context-flags.js';
import { buildGameStints, periodLengthSec, type PlayAction } from '../stint-builder.js';
import { GameSchema, IngestError, type AdapterOutput, type DatasetAdapter, type Game } from '../types.js';
import { forEachCsvRow, type CsvRow } from './csv.js';
import { NBA_CLOCK_RULES } from './nba-csv.js';
import { NBA_TEAM_DIRECTORY } from './nba-teams.js';

/**
 * NBA live play-by-play (`cdnnba_*.csv`) with shot detail (`shotdetail_*.csv`, for dates, home/away
 * and full names), in the file layout of github.com/shufinskiy/nba_data. Reads local files only.
 *
 * The feed lists no period-start lineups, so they are inferred; see `periodStarters`.
 */

const SOURCE_FILE = /^(cdnnba|shotdetail)_(po_)?(\d{4})\.csv$/;
/** More rejected games than this share means the feed changed shape, not that a few games are odd. */
const MAX_REJECTED_SHARE = 0.05;
/** Rows that place their actor on the floor (technical fouls and free throws excepted). */
const ON_FLOOR_ACTIONS = new Set(['2pt', '3pt', 'rebound', 'turnover', 'steal', 'block', 'jumpball', 'freethrow', 'violation']);
const PBP_COLUMNS = [
  'gameId', 'orderNumber', 'period', 'clock', 'actionType', 'subType', 'descriptor', 'teamTricode', 'personId',
  'playerName', 'playerNameI', 'assistPersonId', 'shotResult', 'xLegacy', 'yLegacy', 'scoreHome', 'scoreAway',
] as const;
const SHOT_COLUMNS = ['GAME_ID', 'PLAYER_ID', 'PLAYER_NAME', 'GAME_DATE', 'HTM', 'VTM'] as const;

interface SourceFile {
  file: string;
  kind: 'cdnnba' | 'shotdetail';
  playoffs: boolean;
  /** Start year: 2025 is the 2025-26 season. */
  year: number;
}

interface FeedRow {
  order: number;
  period: number;
  /** Seconds left in the period. */
  left: number;
  action: string;
  subType: string;
  technical: boolean;
  team: string;
  player: string;
  assist: string;
  made: boolean;
  x: number;
  y: number;
  line: number;
}

interface FeedGame {
  rows: FeedRow[];
  finalHome: number;
  finalAway: number;
}

interface Schedule {
  date: string;
  season: string;
  type: Game['game_type'];
  home: string;
  away: string;
}

/** Source files in `dir` or one level below it (the layout the published archives unpack to). */
function findSources(dir: string): SourceFile[] {
  if (!fs.existsSync(dir)) throw new IngestError(`Missing source directory ${dir}`);
  const found = new Map<string, SourceFile>();
  const visit = (folder: string, depth: number) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory() && depth === 0) visit(file, 1);
      const m = entry.isFile() ? SOURCE_FILE.exec(entry.name) : null;
      if (!m) continue;
      if (found.has(entry.name)) throw new IngestError(`${entry.name} appears twice under ${dir}`);
      found.set(entry.name, { file, kind: m[1] as SourceFile['kind'], playoffs: m[2] !== undefined, year: Number(m[3]) });
    }
  };
  visit(dir, 0);
  const sources = [...found.values()].sort((a, b) => path.basename(a.file).localeCompare(path.basename(b.file)));
  const key = (s: SourceFile) => `${s.playoffs ? 'po_' : ''}${s.year}`;
  for (const s of sources) {
    const other = s.kind === 'cdnnba' ? 'shotdetail' : 'cdnnba';
    if (!sources.some((o) => o.kind === other && key(o) === key(s))) {
      throw new IngestError(`${path.basename(s.file)} has no matching ${other}_${key(s)}.csv`);
    }
  }
  if (sources.length === 0) throw new IngestError(`No cdnnba_*.csv or shotdetail_*.csv files under ${dir}`);
  return sources;
}

const gameKey = (raw: string) => String(Number(raw));
const personId = (raw: string) => (raw === '0' ? '' : raw);

function secondsLeft(row: CsvRow, file: string): number {
  const m = /^PT(\d+)M(\d+(?:\.\d+)?)S$/.exec(row.get('clock'));
  if (!m) throw new IngestError(`${file}:${row.line} bad clock "${row.get('clock')}"`);
  return Number(m[1]) * 60 + Number(m[2]);
}

function integer(row: CsvRow, column: string, file: string): number {
  const v = Number(row.get(column));
  if (row.get(column) === '' || !Number.isInteger(v)) throw new IngestError(`${file}:${row.line} ${column} must be an integer`);
  return v;
}

/**
 * Who was on the floor when a period began: a player whose first sign in it is anything but being
 * substituted in. A player with no sign at all carries over from the end of the previous period.
 */
function periodStarters(rows: readonly FeedRow[], team: string, previous: readonly string[]): string[] {
  const first = new Map<string, boolean>();
  const see = (player: string, onAtStart: boolean) => {
    if (player && !first.has(player)) first.set(player, onAtStart);
  };
  for (const r of rows) {
    if (r.team !== team) continue;
    if (r.action === 'substitution') see(r.player, r.subType === 'out');
    else if (ON_FLOOR_ACTIONS.has(r.action)) {
      if (!r.technical) see(r.player, true);
    } else if (r.action === 'foul' && (r.subType === 'personal' || r.subType === 'offensive')) see(r.player, true);
    see(r.assist, true);
  }
  const starters = [...first].filter(([, on]) => on).map(([player]) => player);
  for (const player of previous) {
    if (starters.length >= 5) break;
    if (!first.has(player)) starters.push(player);
  }
  return starters;
}

interface GamePlays {
  starters: Map<number, Map<string, string[]>>;
  actions: PlayAction[];
}

/** Feed rows of one game -> the stint builder's lineups and actions. */
function toPlays(plugin: SportPlugin, rows: readonly FeedRow[], teams: readonly [string, string], file: string): GamePlays {
  const ordered = [...rows].sort((a, b) => a.period - b.period || b.left - a.left || a.order - b.order);
  const periods = new Map<number, FeedRow[]>();
  for (const r of ordered) periods.set(r.period, [...(periods.get(r.period) ?? []), r]);

  const starters: GamePlays['starters'] = new Map();
  const actions: PlayAction[] = [];
  const floor = new Map<string, string[]>(teams.map((t) => [t, []]));

  for (const [period, plays] of [...periods].sort((a, b) => a[0] - b[0])) {
    const length = periodLengthSec(plugin, period);
    for (const team of teams) {
      const start = periodStarters(plays, team, floor.get(team)!);
      if (start.length !== plugin.teamSize) {
        throw new IngestError(`period ${period}: ${start.length} players inferred at the start for ${team}`);
      }
      floor.set(team, start);
    }
    starters.set(period, new Map(teams.map((t) => [t.toLowerCase(), [...floor.get(t)!]])));

    /** Substitutions arrive as separate out/in rows: pair them per team and clock. */
    const pending = new Map<string, { out: string[]; in: string[] }>();
    for (const r of plays) {
      const lineup = floor.get(r.team);
      if (!lineup) continue;
      const add = (kind: PlayAction['kind'], rest: Partial<PlayAction>) => {
        if (!(r.left >= 0 && r.left <= length)) throw new IngestError(`${file}:${r.line} clock is outside the period`);
        actions.push({
          seq: actions.length + 1,
          period,
          elapsedSec: Number((length - r.left).toFixed(3)),
          kind,
          teamId: r.team.toLowerCase(),
          playerId: r.player || undefined,
          ...rest,
        });
      };
      if (r.action === 'substitution') {
        const key = `${r.team}|${r.left}`;
        const waiting = pending.get(key) ?? { out: [], in: [] };
        pending.set(key, waiting);
        (r.subType === 'out' ? waiting.out : waiting.in).push(r.player);
        if (waiting.out.length === 0 || waiting.in.length === 0) continue;
        const out = waiting.out.shift()!;
        const into = waiting.in.shift()!;
        const at = lineup.indexOf(out);
        if (at >= 0) lineup.splice(at, 1);
        lineup.push(into);
        add('substitution', { playerId: out, playerInId: into });
      } else if (r.action === '2pt' || r.action === '3pt') {
        if (!Number.isFinite(r.x) || !Number.isFinite(r.y)) throw new IngestError(`${file}:${r.line} shot without coordinates`);
        add('shot', {
          made: r.made,
          points: r.action === '3pt' ? 3 : 2,
          // Feed coordinates are tenths of a foot from the hoop; ours are feet on the half court.
          x: Number(Math.max(-25, Math.min(25, r.x / 10)).toFixed(1)),
          y: Number(Math.max(0, Math.min(47, 4.75 + r.y / 10)).toFixed(2)),
        });
      } else if (r.action === 'freethrow') add('free_throw', { made: r.made });
      // A team turnover names no player. Totals are per lineup, so anyone on the floor stands for it.
      else if (r.action === 'turnover') add('turnover', { playerId: r.player || lineup[0] });
      else if (r.action === 'rebound') add('rebound', {});
      // `heave` (an unattributed, missed end-of-period attempt) is not a field-goal attempt.
    }
    if ([...pending.values()].some((p) => p.out.length > 0 || p.in.length > 0)) {
      throw new IngestError(`period ${period}: unpaired substitution`);
    }
  }
  return { starters, actions };
}

export const nbaLiveAdapter: DatasetAdapter = {
  name: 'nba-live',
  version: '1.0.0',
  description: 'NBA live play-by-play: cdnnba_*.csv and shotdetail_*.csv (shufinskiy/nba_data layout)',
  sport: 'nba',

  sourceFiles: (dir) => findSources(dir).map((s) => s.file),

  load(dir, plugin): AdapterOutput {
    const sources = findSources(dir);
    const schedule = new Map<string, Schedule>();
    const fullNames = new Map<string, string>();
    for (const s of sources.filter((x) => x.kind === 'shotdetail')) {
      forEachCsvRow(s.file, SHOT_COLUMNS, (row) => {
        fullNames.set(row.get('PLAYER_ID'), row.get('PLAYER_NAME'));
        const id = gameKey(row.get('GAME_ID'));
        if (schedule.has(id)) return;
        schedule.set(id, {
          date: row.get('GAME_DATE').replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'),
          season: `${s.year}-${String((s.year + 1) % 100).padStart(2, '0')}`,
          type: s.playoffs ? 'playoffs' : 'regular',
          home: row.get('HTM'),
          away: row.get('VTM'),
        });
      });
    }

    const feed = new Map<string, FeedGame>();
    const feedNames = new Map<string, { last: string; initialled: string }>();
    const gameFile = new Map<string, string>();
    for (const s of sources.filter((x) => x.kind === 'cdnnba')) {
      const file = path.basename(s.file);
      forEachCsvRow(s.file, PBP_COLUMNS, (row) => {
        const id = gameKey(row.get('gameId'));
        let game = feed.get(id);
        if (!game) {
          game = { rows: [], finalHome: 0, finalAway: 0 };
          feed.set(id, game);
          gameFile.set(id, file);
        }
        game.finalHome = Math.max(game.finalHome, Number(row.get('scoreHome')) || 0);
        game.finalAway = Math.max(game.finalAway, Number(row.get('scoreAway')) || 0);
        const player = personId(row.get('personId'));
        if (player && row.get('playerName')) {
          feedNames.set(player, { last: row.get('playerName'), initialled: row.get('playerNameI') });
        }
        const action = row.get('actionType');
        const shot = action === '2pt' || action === '3pt';
        game.rows.push({
          order: integer(row, 'orderNumber', file),
          period: integer(row, 'period', file),
          left: secondsLeft(row, file),
          action,
          subType: row.get('subType'),
          technical: row.get('subType') === 'technical' || row.get('descriptor').includes('technical'),
          team: row.get('teamTricode'),
          player,
          assist: personId(row.get('assistPersonId')),
          made: row.get('shotResult') === 'Made',
          x: shot && row.get('xLegacy') !== '' ? Number(row.get('xLegacy')) : NaN,
          y: shot && row.get('yLegacy') !== '' ? Number(row.get('yLegacy')) : NaN,
          line: row.line,
        });
      });
    }

    const out: AdapterOutput = { teams: [], players: [], games: [], stints: [], events: [], warnings: [] };
    /** Every scheduled game, rejected ones too: a team still played it, so it counts for rest. */
    const scheduled: Game[] = [];
    const rejected: string[] = [];
    const scoreMismatches: string[] = [];
    /** Player -> the team and date of their latest appearance. */
    const lastSeen = new Map<string, { team: string; date: string }>();
    const teamsSeen = new Set<string>();
    let unscheduled = 0;
    let rezoned = 0;

    const ids = [...feed.keys()].sort((a, b) => Number(a) - Number(b));
    for (const id of ids) {
      const meta = schedule.get(id);
      if (!meta) {
        unscheduled += 1;
        continue;
      }
      const { home, away } = meta;
      if (!NBA_TEAM_DIRECTORY[home] || !NBA_TEAM_DIRECTORY[away] || home === away) {
        rejected.push(`game ${id}: ${home} v ${away} are not two NBA teams`);
        continue;
      }
      const parsed = GameSchema.safeParse({
        game_id: id,
        date: meta.date,
        season: meta.season,
        game_type: meta.type,
        home_team_id: home.toLowerCase(),
        away_team_id: away.toLowerCase(),
      });
      if (!parsed.success) throw new IngestError(`game ${id}: ${parsed.error.issues[0]?.path.join('.')}: ${parsed.error.issues[0]?.message}`);
      const game = parsed.data;
      scheduled.push(game);

      const feedGame = feed.get(id)!;
      let built: ReturnType<typeof buildGameStints>;
      let plays: GamePlays;
      try {
        plays = toPlays(plugin, feedGame.rows, [home, away], gameFile.get(id)!);
        built = buildGameStints(plugin, { game, ...plays, clockRules: NBA_CLOCK_RULES });
      } catch (err) {
        if (!(err instanceof IngestError)) throw err;
        rejected.push(err.message.startsWith(`game ${id}`) ? err.message : `game ${id}: ${err.message}`);
        continue;
      }
      out.games.push(game);
      for (const s of built.stints) out.stints.push(s);
      for (const e of built.events) out.events.push(e);
      rezoned += built.rezoned;

      for (const stint of built.stints) {
        for (const player of stint.offense_ids) {
          const seen = lastSeen.get(player);
          if (!seen || game.date >= seen.date) lastSeen.set(player, { team: stint.offense_team_id, date: game.date });
        }
      }
      teamsSeen.add(home);
      teamsSeen.add(away);

      const points = (team: string) =>
        built.stints.reduce((sum, s) => (s.offense_team_id === team.toLowerCase() ? sum + s.points : sum), 0);
      if (points(home) !== feedGame.finalHome || points(away) !== feedGame.finalAway) scoreMismatches.push(id);
    }

    if (out.games.length === 0) throw new IngestError(`No game could be built${rejected.length ? ` (first: ${rejected[0]})` : ''}`);
    if (rejected.length > ids.length * MAX_REJECTED_SHARE) {
      throw new IngestError(`${rejected.length} of ${ids.length} games were rejected; has the feed changed? (first: ${rejected[0]})`);
    }

    out.teams = [...teamsSeen].sort().map((abbr): TeamMeta => {
      const [city, name, primaryColor, secondaryColor] = NBA_TEAM_DIRECTORY[abbr]!;
      return { id: abbr.toLowerCase(), sport: plugin.id, abbr, name, city, primaryColor, secondaryColor };
    });
    out.players = [...lastSeen.keys()].sort((a, b) => Number(a) - Number(b)).map((id): PlayerMeta => {
      const names = feedNames.get(id);
      const name = fullNames.get(id) || names?.initialled || names?.last || `Player ${id}`;
      const shortName = names?.last || name;
      return {
        id,
        sport: plugin.id,
        name,
        shortName,
        teamId: lastSeen.get(id)!.team,
        // The feed has no position, jersey number or archetype.
        position: 'NA',
        jersey: 0,
        aliases: [shortName.toLowerCase()],
        archetype: 'unknown',
      };
    });

    if (unscheduled > 0) out.warnings.push(`${unscheduled} game(s) have no shot detail, so no date or home team; skipped`);
    if (rejected.length > 0) out.warnings.push(`${rejected.length} game(s) skipped as unreconstructable (first: ${rejected[0]})`);
    if (scoreMismatches.length > 0) {
      out.warnings.push(`${scoreMismatches.length} game(s) do not add up to the feed's final score (first: ${scoreMismatches[0]})`);
    }
    if (rezoned > 0) {
      out.warnings.push(`${rezoned} shot(s) had coordinates on the other side of the three-point line from their recorded points; the recorded value decided the zone`);
    }
    out.warnings.push('period-start lineups are not in this feed and were inferred from who appears in each period');
    for (const w of applySeasonFlags(plugin, scheduled, out.stints, { events: out.events })) out.warnings.push(w);
    return out;
  },
};
