import path from 'node:path';
import type { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import type { PlayerMeta, TeamMeta } from '@fulcrum/core';
import type { DatasetCoverage } from './coverage.js';
import { TenureIndex } from './tenure.js';
import { num, parseStringList, sqlEscape, str } from './util.js';

/**
 * Physical row order of the two fact tables. Every cohort statement concerns one team, and `eval:scale`
 * measures the team-scoped scans faster on team-clustered tables (ADR-0026, amendment). Applied at
 * load, not at write, so generated, ingested, external and legacy Parquet all get it without being rewritten.
 * Row order only: the rows themselves (and the dataset content digest) are unchanged.
 */
const STINT_CLUSTER_KEY = ['offense_team_id', 'game_date', 'game_id', 'period', 'start_sec', 'stint_id'];
const EVENT_CLUSTER_KEY = ['team_id', 'game_date', 'game_id', 'event_id'];

const orderBy = (cols: readonly string[], alias?: string) =>
  `ORDER BY ${cols.map((c) => (alias ? `${alias}.${c}` : c)).join(', ')}`;

export interface DatasetStats {
  stints: number;
  events: number;
  dateMin: string;
  dateMax: string;
}

export interface LoadedDataset {
  teams: TeamMeta[];
  players: PlayerMeta[];
  stats: DatasetStats;
  tenure: TenureIndex;
  coverage: DatasetCoverage;
}

/**
 * Materializes the Parquet files into DuckDB's in-memory tables (`teams`, `players`, `stints`,
 * `events`) and reads roster metadata. Legacy files that predate newer optional columns are
 * upgraded here (AGENTS.md rule 1):
 * - `stints.defense_context_flags` is derived from the opposing-side stint of the same possession window;
 * - `events.duration_sec` / `events.possessions` are joined from their stint.
 */
export async function loadDataset(instance: DuckDBInstance, dataDir: string): Promise<LoadedDataset> {
  const setupConn = await instance.connect();
  try {
    const loadTable = async (name: string, file: string, order = '') => {
      const p = sqlEscape(path.resolve(dataDir, file));
      await setupConn.run(`CREATE TABLE ${name} AS SELECT * FROM read_parquet('${p}') ${order}`);
    };

    await loadTable('teams', 'teams.parquet');
    await loadTable('players', 'players.parquet');
    const stintsPath = sqlEscape(path.resolve(dataDir, 'stints.parquet'));
    const stintColsRes = await setupConn.runAndReadAll(`DESCRIBE SELECT * FROM read_parquet('${stintsPath}')`);
    const stintCols = new Set(stintColsRes.getRowObjects().map((r) => str(r['column_name'])));
    if (stintCols.has('defense_context_flags')) {
      await loadTable('stints', 'stints.parquet', orderBy(STINT_CLUSTER_KEY));
    } else {
      // Legacy Parquet (pre dual-perspective flags): derive the defender's flags from the
      // opposing-side stint of the same possession window; COALESCE falls back to the offense
      // flags only when no mirrored stint exists. Covered by engine.test.ts (legacy fallback test).
      console.warn(`[fulcrum] ${dataDir}: stints.parquet lacks defense_context_flags; deriving them (legacy dataset).`);
      await setupConn.run(`
        CREATE TABLE stints AS
        SELECT s.*, COALESCE(opp.context_flags, s.context_flags) AS defense_context_flags
        FROM read_parquet('${stintsPath}') s
        LEFT JOIN (
          SELECT game_id, period, start_sec, offense_team_id, defense_team_id,
            ANY_VALUE(context_flags) AS context_flags
          FROM read_parquet('${stintsPath}')
          GROUP BY game_id, period, start_sec, offense_team_id, defense_team_id
        ) opp
          ON opp.game_id = s.game_id
          AND opp.period = s.period
          AND opp.start_sec = s.start_sec
          AND opp.offense_team_id = s.defense_team_id
          AND opp.defense_team_id = s.offense_team_id
        ${orderBy(STINT_CLUSTER_KEY, 's')}
      `);
    }

    const eventsPath = sqlEscape(path.resolve(dataDir, 'events.parquet'));
    const eventColsRes = await setupConn.runAndReadAll(
      `DESCRIBE SELECT * FROM read_parquet('${eventsPath}')`,
    );
    const eventCols = new Set(eventColsRes.getRowObjects().map((r) => str(r['column_name'])));
    if (!eventCols.has('duration_sec') || !eventCols.has('possessions')) {
      const extraCols: string[] = [];
      if (!eventCols.has('duration_sec')) extraCols.push('COALESCE(s.duration_sec, 0) AS duration_sec');
      if (!eventCols.has('possessions')) extraCols.push('COALESCE(s.possessions, 0) AS possessions');
      await setupConn.run(`
        CREATE TABLE events AS
        SELECT e.*, ${extraCols.join(', ')}
        FROM read_parquet('${eventsPath}') e
        LEFT JOIN (
          SELECT stint_id, ANY_VALUE(duration_sec) AS duration_sec, ANY_VALUE(possessions) AS possessions
          FROM stints
          GROUP BY stint_id
        ) s ON s.stint_id = e.stint_id
        ${orderBy(EVENT_CLUSTER_KEY, 'e')}
      `);
    } else {
      await loadTable('events', 'events.parquet', orderBy(EVENT_CLUSTER_KEY));
    }

    const teamsRes = await setupConn.runAndReadAll('SELECT * FROM teams ORDER BY abbr');
    const teams: TeamMeta[] = teamsRes.getRowObjects().map((r) => ({
      id: str(r['id']),
      sport: str(r['sport']),
      abbr: str(r['abbr']),
      name: str(r['name']),
      city: str(r['city']),
      primaryColor: str(r['primaryColor']),
      secondaryColor: str(r['secondaryColor']),
    }));

    const playersRes = await setupConn.runAndReadAll('SELECT * FROM players ORDER BY teamId, jersey');
    const players: PlayerMeta[] = playersRes.getRowObjects().map((r) => ({
      id: str(r['id']),
      sport: str(r['sport']),
      name: str(r['name']),
      shortName: str(r['shortName']),
      teamId: str(r['teamId']),
      position: str(r['position']),
      jersey: num(r['jersey']),
      aliases: parseStringList(r['aliases']),
      archetype: str(r['archetype']),
    }));

    const statsRes = await setupConn.runAndReadAll(`
      SELECT
        (SELECT COUNT(*) FROM stints) AS stints_cnt,
        (SELECT COUNT(*) FROM events) AS events_cnt,
        (SELECT MIN(game_date) FROM stints) AS min_date,
        (SELECT MAX(game_date) FROM stints) AS max_date
    `);
    const statsRow = statsRes.getRowObjects()[0];
    const stats: DatasetStats = {
      stints: num(statsRow?.['stints_cnt']),
      events: num(statsRow?.['events_cnt']),
      dateMin: str(statsRow?.['min_date']),
      dateMax: str(statsRow?.['max_date']),
    };
    return { teams, players, stats, tenure: await loadTenure(setupConn), coverage: await loadCoverage(setupConn) };
  } finally {
    setupConn.closeSync();
  }
}

/** Seasons and context flags the data actually holds (ADR-0029). */
async function loadCoverage(conn: DuckDBConnection): Promise<DatasetCoverage> {
  const column = async (sql: string) => (await conn.runAndReadAll(sql)).getRowObjects().map((r) => str(r['v']));
  return {
    seasons: await column('SELECT DISTINCT season AS v FROM stints ORDER BY 1'),
    recordedFlags: new Set(
      await column(
        'SELECT UNNEST(context_flags) AS v FROM stints UNION SELECT UNNEST(defense_context_flags) FROM stints',
      ),
    ),
  };
}

/** Who was on which team in which game (ADR-0028), from the lineups of both sides. */
async function loadTenure(conn: DuckDBConnection): Promise<TenureIndex> {
  const sides = (select: (side: 'offense' | 'defense') => string) =>
    `SELECT DISTINCT * FROM (${select('offense')} UNION ALL ${select('defense')})`;
  const appearances = await conn.runAndReadAll(
    sides((s) => `SELECT UNNEST(${s}_ids) AS pid, ${s}_team_id AS team_id, season, game_id, game_date FROM stints`),
  );
  const games = await conn.runAndReadAll(
    sides((s) => `SELECT ${s}_team_id AS team_id, season, game_id, game_date FROM stints`),
  );
  const teamGame = (r: Record<string, unknown>) => ({
    teamId: str(r['team_id']),
    season: str(r['season']),
    gameId: str(r['game_id']),
    gameDate: str(r['game_date']),
  });
  return new TenureIndex(
    appearances.getRowObjects().map((r) => ({ playerId: str(r['pid']), ...teamGame(r) })),
    games.getRowObjects().map(teamGame),
  );
}
