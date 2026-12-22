import fs from 'node:fs';
import path from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import {
  PlayerMetaSchema,
  SportEventSchema,
  StintSchema,
  TeamMetaSchema,
  type SportPlugin,
} from '@fulcrum/core';
import { DATASET_FILES } from './dataset.js';

/**
 * Content validation for Parquet datasets this build did not generate (ADR-0024). Set checks run in
 * DuckDB over every row; Zod runs on a deterministic sample. Issues are data, never exceptions.
 */

export type DatasetIssueSeverity = 'error' | 'warning';

export interface DatasetIssue {
  severity: DatasetIssueSeverity;
  code: string;
  table: 'teams' | 'players' | 'stints' | 'events';
  message: string;
  /** Offending rows (or keys). */
  count: number;
  /** Up to 5 offending keys. */
  samples: string[];
}

export interface DatasetValidationReport {
  ok: boolean;
  issues: DatasetIssue[];
  errors: DatasetIssue[];
  warnings: DatasetIssue[];
}

export interface ValidateDatasetOptions {
  /** Rows per table parsed with the Zod schemas. */
  sampleRows?: number;
}

/** Stint overlap (share of the shorter stint) that is a warning / an error. Below: clock rounding. */
export const OVERLAP_WARN_SHARE = 0.25;
export const OVERLAP_ERROR_SHARE = 0.5;

type Table = DatasetIssue['table'];

const REQUIRED_COLUMNS: Record<Table, readonly string[]> = {
  teams: Object.keys(TeamMetaSchema.shape),
  players: Object.keys(PlayerMetaSchema.shape),
  stints: Object.keys(StintSchema.shape).filter((c) => c !== 'defense_context_flags'),
  events: Object.keys(SportEventSchema.shape),
};

const SCHEMAS = { teams: TeamMetaSchema, players: PlayerMetaSchema, stints: StintSchema, events: SportEventSchema };
const KEY: Record<Table, string> = { teams: 'id', players: 'id', stints: 'stint_id', events: 'event_id' };
const NUMERIC_FIELDS = new Set([
  'jersey', 'period', 'start_sec', 'duration_sec', 'possessions', 'points', 'expected_points', 'fga', 'fgm', 'fg3a',
  'fg3m', 'fta', 'ftm', 'tov', 'oreb', 'score_diff', 'x', 'y', 'value', 'expected_value',
]);

export function formatIssue(i: DatasetIssue): string {
  const samples = i.samples.length > 0 ? ` (e.g. ${i.samples.slice(0, 3).join(', ')})` : '';
  return `[${i.code}] ${i.table}: ${i.message}; ${i.count} row(s)${samples}`;
}

const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;

export async function validateExternalDataset(
  dataDir: string,
  plugin: SportPlugin,
  options: ValidateDatasetOptions = {},
): Promise<DatasetValidationReport> {
  const issues: DatasetIssue[] = [];
  const add = (severity: DatasetIssueSeverity, code: string, table: Table, message: string, count = 1, samples: string[] = []) =>
    issues.push({ severity, code, table, message, count, samples: samples.map((s) => s.slice(0, 80)) });
  const done = (): DatasetValidationReport => {
    const errors = issues.filter((i) => i.severity === 'error');
    return { ok: errors.length === 0, issues, errors, warnings: issues.filter((i) => i.severity === 'warning') };
  };

  const instance = await DuckDBInstance.create(':memory:');
  let conn: DuckDBConnection | undefined;
  try {
    conn = await instance.connect();
    const db = conn;
    const rows = async (sql: string) => (await db.runAndReadAll(sql)).getRowObjectsJson();
    const columns = new Map<Table, Set<string>>();

    for (const file of DATASET_FILES) {
      const table = file.replace('.parquet', '') as Table;
      const full = path.resolve(dataDir, file);
      if (!fs.existsSync(full)) {
        add('error', 'missing_file', table, `${file} does not exist`);
        continue;
      }
      try {
        await db.run(`CREATE TABLE ${table} AS SELECT * FROM read_parquet(${lit(full)})`);
        const cols = new Set((await rows(`DESCRIBE ${table}`)).map((r) => String(r['column_name'])));
        columns.set(table, cols);
        const missing = REQUIRED_COLUMNS[table].filter((c) => !cols.has(c));
        if (missing.length > 0) add('error', 'missing_column', table, `missing required column(s) ${missing.join(', ')}`, missing.length, missing);
      } catch (err) {
        add('error', 'unreadable', table, `cannot read ${file}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
      }
    }
    // Every later check needs the full column contract.
    if (issues.length > 0) return done();

    /** `sql` selects the offending keys as column `k`. */
    const check = async (severity: DatasetIssueSeverity, code: string, table: Table, message: string, sql: string) => {
      try {
        const count = Number((await rows(`SELECT COUNT(*) AS n FROM (${sql})`))[0]?.['n'] ?? 0);
        if (count === 0) return;
        const samples = (await rows(`SELECT CAST(k AS VARCHAR) AS k FROM (${sql}) ORDER BY 1 LIMIT 5`)).map((r) => String(r['k']));
        add(severity, code, table, message, count, samples);
      } catch (err) {
        add('error', 'check_failed', table, `check "${code}" could not run (wrong column type?): ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
      }
    };

    const sport = lit(plugin.id);
    const size = Number(plugin.teamSize);
    for (const table of ['teams', 'players', 'stints', 'events'] as const) {
      const key = KEY[table];
      await check('error', 'duplicate_id', table, `duplicate ${key}`, `SELECT ${key} AS k FROM ${table} GROUP BY ${key} HAVING COUNT(*) > 1`);
      await check('error', 'unsafe_id', table, `${key} must match [A-Za-z0-9_-]{1,64}`, `SELECT ${key} AS k FROM ${table} WHERE NOT regexp_full_match(${key}, '[A-Za-z0-9_-]{1,64}')`);
      const nulls = REQUIRED_COLUMNS[table].map((c) => `"${c}" IS NULL`).join(' OR ');
      await check('error', 'null_value', table, 'NULL in a required column', `SELECT ${key} AS k FROM ${table} WHERE ${nulls}`);
      await check('error', 'sport_mismatch', table, `sport is not "${plugin.id}"`, `SELECT ${key} AS k FROM ${table} WHERE sport <> ${sport}`);
    }
    if (Number((await rows('SELECT COUNT(*) AS n FROM stints'))[0]?.['n'] ?? 0) === 0) add('error', 'empty_table', 'stints', 'no stints', 0);

    await check('error', 'orphan_id', 'players', 'teamId not in teams', 'SELECT id AS k FROM players WHERE teamId NOT IN (SELECT id FROM teams)');
    await check('error', 'orphan_id', 'stints', 'team not in teams', 'SELECT stint_id AS k FROM stints WHERE offense_team_id NOT IN (SELECT id FROM teams) OR defense_team_id NOT IN (SELECT id FROM teams)');
    for (const col of ['offense_ids', 'defense_ids']) {
      await check('error', 'orphan_id', 'stints', `${col} has a player not in players`,
        `SELECT DISTINCT stint_id AS k FROM (SELECT stint_id, UNNEST(${col}) AS pid FROM stints) WHERE pid NOT IN (SELECT id FROM players)`);
      await check('error', 'lineup_size', 'stints', `${col} must hold ${size} distinct players`,
        `SELECT stint_id AS k FROM stints WHERE len(${col}) <> ${size} OR len(list_distinct(${col})) <> ${size}`);
      const team = col === 'offense_ids' ? 'offense_team_id' : 'defense_team_id';
      await check('warning', 'lineup_team_mismatch', 'stints', `${col} has a player whose roster team differs from ${team} (expected after a trade; cohorts follow each player's tenure, ADR-0028)`,
        `SELECT DISTINCT s.stint_id AS k FROM (SELECT stint_id, ${team} AS t, UNNEST(${col}) AS pid FROM stints) s JOIN players p ON p.id = s.pid WHERE p.teamId <> s.t`);
    }
    await check('error', 'player_two_teams', 'stints', 'a player is in both teams\' lineups in one game',
      `SELECT pid AS k FROM (
         SELECT UNNEST(offense_ids) AS pid, offense_team_id AS t, game_id FROM stints
         UNION ALL SELECT UNNEST(defense_ids), defense_team_id, game_id FROM stints
       ) GROUP BY pid, game_id HAVING COUNT(DISTINCT t) > 1`);
    await check('error', 'negative_value', 'stints', 'duration must be > 0; start, possessions, points and counts must be >= 0 and finite',
      `SELECT stint_id AS k FROM stints WHERE NOT (duration_sec > 0 AND isfinite(duration_sec)) OR period < 1
        OR ${['start_sec', 'possessions', 'points', 'expected_points', 'fga', 'fgm', 'fg3a', 'fg3m', 'fta', 'ftm', 'tov', 'oreb']
          .map((c) => `NOT (${c} >= 0 AND isfinite(CAST(${c} AS DOUBLE)))`)
          .join(' OR ')}`);
    await check('warning', 'inconsistent_counts', 'stints', 'made exceeds attempted', 'SELECT stint_id AS k FROM stints WHERE fgm > fga OR fg3m > fg3a OR fg3a > fga OR ftm > fta');
    for (const table of ['stints', 'events'] as const) {
      await check('error', 'bad_date', table, 'game_date must be a real YYYY-MM-DD date',
        `SELECT ${KEY[table]} AS k FROM ${table} WHERE NOT regexp_full_match(game_date, '\\d{4}-\\d{2}-\\d{2}') OR TRY_CAST(game_date AS DATE) IS NULL`);
    }
    await check('error', 'bad_date', 'stints', 'one game carries several dates', 'SELECT game_id AS k FROM stints GROUP BY game_id HAVING COUNT(DISTINCT game_date) > 1');

    const overlap = (min: number, max: number) => `
      SELECT a.stint_id AS k FROM stints a JOIN stints b
        ON a.game_id = b.game_id AND a.period = b.period AND a.offense_team_id = b.offense_team_id AND a.stint_id < b.stint_id
      WHERE (LEAST(a.start_sec + a.duration_sec, b.start_sec + b.duration_sec) - GREATEST(a.start_sec, b.start_sec))
              / LEAST(a.duration_sec, b.duration_sec) > ${min}
        AND (LEAST(a.start_sec + a.duration_sec, b.start_sec + b.duration_sec) - GREATEST(a.start_sec, b.start_sec))
              / LEAST(a.duration_sec, b.duration_sec) <= ${max}`;
    await check('error', 'overlapping_stints', 'stints', 'two stints of one team cover the same time (double counting)', overlap(OVERLAP_ERROR_SHARE, 1e12));
    await check('warning', 'overlapping_stints', 'stints', 'partially overlapping stints', overlap(OVERLAP_WARN_SHARE, OVERLAP_ERROR_SHARE));

    const flags = plugin.contextFlags.map((f) => lit(f.id)).join(', ') || "''";
    const unknownFlags = (table: 'stints' | 'events', col: string) =>
      check('error', 'unknown_flag', table, `${col} has a flag the ${plugin.id} plugin does not define`,
        `SELECT DISTINCT f AS k FROM (SELECT UNNEST(${col}) AS f FROM ${table}) WHERE f NOT IN (${flags})`);
    await unknownFlags('stints', 'context_flags');
    if (columns.get('stints')?.has('defense_context_flags')) await unknownFlags('stints', 'defense_context_flags');
    await unknownFlags('events', 'context_flags');

    await check('error', 'orphan_id', 'events', 'stint_id not in stints', 'SELECT event_id AS k FROM events WHERE stint_id NOT IN (SELECT stint_id FROM stints)');
    await check('error', 'orphan_id', 'events', 'actor_id not in players', 'SELECT event_id AS k FROM events WHERE actor_id NOT IN (SELECT id FROM players)');
    const joined = (where: string) => `SELECT e.event_id AS k FROM events e JOIN stints s ON s.stint_id = e.stint_id WHERE ${where}`;
    await check('error', 'event_outside_stint', 'events', 'game, period, date, season or team differs from the parent stint',
      joined('e.game_id <> s.game_id OR e.period <> s.period OR e.game_date <> s.game_date OR e.season <> s.season OR e.team_id <> s.offense_team_id OR e.opponent_team_id <> s.defense_team_id'));
    await check('error', 'event_outside_stint', 'events', 'actor or lineups differ from the parent stint',
      joined('NOT list_has(s.offense_ids, e.actor_id) OR list_sort(e.offense_ids) <> list_sort(s.offense_ids) OR list_sort(e.defense_ids) <> list_sort(s.defense_ids)'));
    if (columns.get('events')?.has('event_sec')) {
      await check('error', 'event_outside_stint', 'events', 'event_sec is outside the stint window',
        joined('e.event_sec < s.start_sec - 0.001 OR e.event_sec > s.start_sec + s.duration_sec + 0.001'));
    }
    const zones = plugin.zones.map((z) => lit(z.id)).join(', ');
    await check('error', 'unknown_zone', 'events', 'shot_zone not defined by the plugin', `SELECT event_id AS k FROM events WHERE event_type IN ('shot_2', 'shot_3') AND shot_zone NOT IN (${zones})`);
    // A warning, not an error: the dataset still serves, but its zone chart and 3PA rate disagree.
    for (const { eventType, isThree } of plugin.shotValueTypes ?? []) {
      const wrong = plugin.zones.filter((z) => z.isThree !== isThree).map((z) => lit(z.id)).join(', ');
      await check('warning', 'shot_value_zone_mismatch', 'events', `${eventType} shots sit in zones worth a different value`,
        `SELECT event_id AS k FROM events WHERE event_type = ${lit(eventType)} AND shot_zone IN (${wrong})`);
    }
    await check('warning', 'event_flags_mismatch', 'events', 'context_flags differ from the parent stint (context filters would disagree between stints and shots)',
      joined('list_sort(e.context_flags) <> list_sort(s.context_flags)'));
    await check('error', 'negative_value', 'events', 'value / expected_value must be finite and >= 0', 'SELECT event_id AS k FROM events WHERE NOT (value >= 0 AND expected_value >= 0 AND isfinite(value) AND isfinite(expected_value))');

    const limit = Math.max(1, Math.floor(options.sampleRows ?? 500));
    for (const table of ['teams', 'players', 'stints', 'events'] as const) {
      const sample = await rows(`SELECT * FROM ${table} ORDER BY hash(${KEY[table]}) LIMIT ${limit}`);
      const bad: string[] = [];
      let first = '';
      for (const row of sample) {
        const record: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) {
          if (v === null) continue;
          record[k] = NUMERIC_FIELDS.has(k) && typeof v === 'string' ? Number(v) : v;
        }
        const parsed = SCHEMAS[table].safeParse(record);
        if (parsed.success) continue;
        first ||= `${parsed.error.issues[0]?.path.join('.')}: ${parsed.error.issues[0]?.message}`;
        bad.push(String(row[KEY[table]]));
      }
      if (bad.length > 0) add('error', 'schema', table, `sampled rows fail the core schema (${first})`, bad.length, bad.slice(0, 5));
    }
    return done();
  } finally {
    conn?.closeSync();
    instance.closeSync();
  }
}
