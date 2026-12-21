import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import type { PlayerMeta, SportEvent, Stint, TeamMeta } from '@fulcrum/core';
import {
  DATASET_FILES,
  DATASET_SCHEMA_VERSION,
  GENERATOR_VERSION,
  MANIFEST_FILE,
  SeedAbortedError,
  clearSeedInProgress,
  fsyncDir,
  fsyncFile,
  markSeedInProgress,
  sha256File,
  writeManifest,
  type DatasetManifest,
} from './dataset.js';

function sqlEscape(value: string): string {
  return value.replace(/'/g, "''");
}

function sqlStringArray(arr: readonly string[]): string {
  return `[${arr.map((v) => `'${sqlEscape(v)}'`).join(', ')}]`;
}

export interface WriteParquetResult {
  dataDir: string;
  stintsCount: number;
  eventsCount: number;
  playersCount: number;
  teamsCount: number;
  files: Record<string, number>;
  manifest: DatasetManifest;
}

/** What a sport's generator hands the writer. */
export interface ParquetDatasetSource {
  seed: number;
  games: number;
  /** Recorded in MANIFEST.json when set (the NBA writer predates the field and omits it). */
  sport?: string;
  /** Runs once, after the temp dir exists. */
  generate: () => {
    teams: readonly TeamMeta[];
    players: readonly PlayerMeta[];
    stints: readonly Stint[];
    events: readonly SportEvent[];
  };
}

/**
 * Persists a generated dataset as native Parquet files via DuckDB.
 *
 * Crash-safe (ADR-0017): every file is first written into a private `.seed-<pid>-*` temp dir inside
 * `dataDir`, then renamed into place, and `MANIFEST.json` (sizes + sha256) is written LAST. A kill at
 * any point leaves either the previous valid dataset or no manifest, never a torn `events.parquet`
 * that looks valid.
 */
export async function writeParquetDataset(
  dataDir: string,
  source: ParquetDatasetSource,
  signal?: AbortSignal,
): Promise<WriteParquetResult> {
  const checkAbort = () => {
    if (signal?.aborted) throw new SeedAbortedError();
  };
  fs.mkdirSync(dataDir, { recursive: true });
  checkAbort();
  const tmpDir = path.join(dataDir, `.seed-${process.pid}-${randomBytes(4).toString('hex')}`);
  fs.mkdirSync(tmpDir);
  // Everything after the temp dir exists (including DuckDB startup) lives inside the try so the dir is always removed.
  let instance: DuckDBInstance | undefined;
  let conn: DuckDBConnection | undefined;

  try {
    const { teams, players, stints, events } = source.generate();
    checkAbort();
    instance = await DuckDBInstance.create(':memory:');
    conn = await instance.connect();
    await conn.run(`
      CREATE TABLE teams (
        id VARCHAR, sport VARCHAR, abbr VARCHAR, name VARCHAR, city VARCHAR,
        primaryColor VARCHAR, secondaryColor VARCHAR
      );
      CREATE TABLE players (
        id VARCHAR, sport VARCHAR, name VARCHAR, shortName VARCHAR, teamId VARCHAR,
        position VARCHAR, jersey INTEGER, aliases VARCHAR[], archetype VARCHAR
      );
      CREATE TABLE stints (
        stint_id VARCHAR, sport VARCHAR, game_id VARCHAR, game_date VARCHAR, season VARCHAR,
        period INTEGER, start_sec DOUBLE, duration_sec DOUBLE,
        offense_team_id VARCHAR, defense_team_id VARCHAR,
        offense_ids VARCHAR[], defense_ids VARCHAR[],
        possessions DOUBLE, points DOUBLE, expected_points DOUBLE,
        fga INTEGER, fgm INTEGER, fg3a INTEGER, fg3m INTEGER,
        fta INTEGER, ftm INTEGER, tov INTEGER, oreb INTEGER,
        score_diff INTEGER, context_flags VARCHAR[], defense_context_flags VARCHAR[]
      );
      CREATE TABLE events (
        event_id VARCHAR, stint_id VARCHAR, sport VARCHAR, game_id VARCHAR, game_date VARCHAR,
        season VARCHAR, period INTEGER, team_id VARCHAR, opponent_team_id VARCHAR,
        actor_id VARCHAR, event_type VARCHAR,
        x DOUBLE, y DOUBLE, value DOUBLE, expected_value DOUBLE,
        shot_zone VARCHAR, offense_ids VARCHAR[], defense_ids VARCHAR[],
        score_diff INTEGER, context_flags VARCHAR[]
      );
    `);

    const teamValues = teams.map(
      (t) =>
        `('${sqlEscape(t.id)}','${sqlEscape(t.sport)}','${sqlEscape(t.abbr)}','${sqlEscape(t.name)}','${sqlEscape(t.city)}','${sqlEscape(t.primaryColor)}','${sqlEscape(t.secondaryColor)}')`,
    ).join(',');
    await conn.run(`INSERT INTO teams VALUES ${teamValues}`);

    const playerValues = players.map(
      (p) =>
        `('${sqlEscape(p.id)}','${sqlEscape(p.sport)}','${sqlEscape(p.name)}','${sqlEscape(p.shortName)}','${sqlEscape(p.teamId)}','${sqlEscape(p.position)}',${p.jersey},${sqlStringArray(p.aliases)},'${sqlEscape(p.archetype)}')`,
    ).join(',');
    await conn.run(`INSERT INTO players VALUES ${playerValues}`);

    const BATCH = 500;
    for (let i = 0; i < stints.length; i += BATCH) {
      checkAbort();
      const slice = stints.slice(i, i + BATCH);
      const rows = slice
        .map(
          (s) =>
            `('${s.stint_id}','${s.sport}','${s.game_id}','${s.game_date}','${s.season}',${s.period},${s.start_sec},${s.duration_sec},'${s.offense_team_id}','${s.defense_team_id}',${sqlStringArray(s.offense_ids)},${sqlStringArray(s.defense_ids)},${s.possessions},${s.points},${s.expected_points},${s.fga},${s.fgm},${s.fg3a},${s.fg3m},${s.fta},${s.ftm},${s.tov},${s.oreb},${s.score_diff},${sqlStringArray(s.context_flags)},${sqlStringArray(s.defense_context_flags ?? s.context_flags)})`,
        )
        .join(',');
      await conn.run(`INSERT INTO stints VALUES ${rows}`);
    }

    for (let i = 0; i < events.length; i += BATCH) {
      checkAbort();
      const slice = events.slice(i, i + BATCH);
      const rows = slice
        .map(
          (e) =>
            `('${e.event_id}','${e.stint_id}','${e.sport}','${e.game_id}','${e.game_date}','${e.season}',${e.period},'${e.team_id}','${e.opponent_team_id}','${e.actor_id}','${e.event_type}',${e.x},${e.y},${e.value},${e.expected_value},'${e.shot_zone}',${sqlStringArray(e.offense_ids)},${sqlStringArray(e.defense_ids)},${e.score_diff},${sqlStringArray(e.context_flags)})`,
        )
        .join(',');
      await conn.run(`INSERT INTO events VALUES ${rows}`);
    }

    const files: Record<string, number> = {};
    const hashes: Record<string, { bytes: number; sha256: string }> = {};
    for (const name of DATASET_FILES) {
      checkAbort();
      const table = name.replace('.parquet', '');
      const tmpFile = path.join(tmpDir, name);
      await conn.run(`COPY ${table} TO '${sqlEscape(tmpFile)}' (FORMAT PARQUET, COMPRESSION ZSTD)`);
      fsyncFile(tmpFile);
      const bytes = fs.statSync(tmpFile).size;
      files[name] = bytes;
      hashes[name] = { bytes, sha256: sha256File(tmpFile) };
    }
    checkAbort();

    const manifest: DatasetManifest & { sport?: string } = {
      schemaVersion: DATASET_SCHEMA_VERSION,
      generatorVersion: GENERATOR_VERSION,
      source: 'synthetic',
      seed: source.seed,
      games: source.games,
      createdAt: new Date().toISOString(),
      counts: {
        teams: teams.length,
        players: players.length,
        stints: stints.length,
        events: events.length,
      },
      files: hashes,
      ...(source.sport !== undefined ? { sport: source.sport } : {}),
    };

    // Commit phase (synchronous: no await, so no abort point can interleave and tear it).
    // Marker first so a crash in here is recognisable as "our own interrupted seed" and auto-recovered.
    markSeedInProgress(dataDir);
    fs.rmSync(path.join(dataDir, MANIFEST_FILE), { force: true });
    for (const name of DATASET_FILES) {
      fs.renameSync(path.join(tmpDir, name), path.join(dataDir, name));
    }
    // Persist the renames BEFORE the manifest names them (and the manifest write fsyncs the dir again).
    fsyncDir(dataDir);
    writeManifest(dataDir, manifest);
    clearSeedInProgress(dataDir);

    return {
      dataDir,
      stintsCount: stints.length,
      eventsCount: events.length,
      playersCount: players.length,
      teamsCount: teams.length,
      files,
      manifest,
    };
  } finally {
    conn?.closeSync();
    instance?.closeSync();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
