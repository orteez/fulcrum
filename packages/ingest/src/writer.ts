import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { getSportPlugin } from '@fulcrum/core';
import {
  CALIBRATION_FILE,
  DATASET_FILES,
  DATASET_SCHEMA_VERSION,
  MANIFEST_FILE,
  SeedAbortedError,
  acquireSeedLock,
  cleanStaleSeedTempDirs,
  clearIngestInProgress,
  clearSeedInProgress,
  formatIssue,
  fsyncDir,
  fsyncFile,
  inspectDataset,
  markIngestInProgress,
  sha256File,
  validateExternalDataset,
  writeManifest,
  type DatasetManifest,
  type SeedLockOptions,
} from '@fulcrum/engine';
import type { IngestedDataset } from './pipeline.js';
import { IngestError } from './types.js';

export type IngestPhase = 'temp-written' | 'committing';

export interface WriteIngestOptions {
  /** Replace a non-empty data dir. */
  force?: boolean;
  signal?: AbortSignal;
  lock?: SeedLockOptions;
  /** Test hook, called synchronously at the two points where a crash matters. */
  onPhase?: (phase: IngestPhase) => void;
}

export interface WriteIngestResult {
  manifest: DatasetManifest;
  warnings: string[];
}

const TABLES: Record<string, { rows: keyof Pick<IngestedDataset, 'teams' | 'players' | 'stints' | 'events'>; columns: string[] }> = {
  teams: {
    rows: 'teams',
    columns: ['id VARCHAR', 'sport VARCHAR', 'abbr VARCHAR', 'name VARCHAR', 'city VARCHAR', 'primaryColor VARCHAR', 'secondaryColor VARCHAR'],
  },
  players: {
    rows: 'players',
    columns: ['id VARCHAR', 'sport VARCHAR', 'name VARCHAR', 'shortName VARCHAR', 'teamId VARCHAR', 'position VARCHAR', 'jersey INTEGER', 'aliases VARCHAR[]', 'archetype VARCHAR'],
  },
  stints: {
    rows: 'stints',
    columns: [
      'stint_id VARCHAR', 'sport VARCHAR', 'game_id VARCHAR', 'game_date VARCHAR', 'season VARCHAR', 'period INTEGER',
      'start_sec DOUBLE', 'duration_sec DOUBLE', 'offense_team_id VARCHAR', 'defense_team_id VARCHAR',
      'offense_ids VARCHAR[]', 'defense_ids VARCHAR[]', 'possessions DOUBLE', 'points DOUBLE', 'expected_points DOUBLE',
      'fga INTEGER', 'fgm INTEGER', 'fg3a INTEGER', 'fg3m INTEGER', 'fta INTEGER', 'ftm INTEGER', 'tov INTEGER',
      'oreb INTEGER', 'score_diff INTEGER', 'context_flags VARCHAR[]', 'defense_context_flags VARCHAR[]',
    ],
  },
  events: {
    rows: 'events',
    columns: [
      'event_id VARCHAR', 'stint_id VARCHAR', 'sport VARCHAR', 'game_id VARCHAR', 'game_date VARCHAR', 'season VARCHAR',
      'period INTEGER', 'team_id VARCHAR', 'opponent_team_id VARCHAR', 'actor_id VARCHAR', 'event_type VARCHAR',
      'x DOUBLE', 'y DOUBLE', 'value DOUBLE', 'expected_value DOUBLE', 'shot_zone VARCHAR', 'offense_ids VARCHAR[]',
      'defense_ids VARCHAR[]', 'score_diff INTEGER', 'context_flags VARCHAR[]', 'event_sec DOUBLE',
    ],
  },
};

const quote = (v: string) => `'${v.replace(/'/g, "''")}'`;

function sqlValue(v: unknown): string {
  if (v === undefined || v === null) return 'NULL';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new IngestError('Non-finite number in dataset');
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(sqlValue).join(', ')}]`;
  return quote(String(v));
}

/**
 * ADR-0017 protocol for ingested data: write into a private `.seed-*` dir, fsync, validate, then
 * rename into place under the ingest marker with `MANIFEST.json` last.
 */
export async function writeIngestedDataset(
  dataDir: string,
  dataset: IngestedDataset,
  options: WriteIngestOptions = {},
): Promise<WriteIngestResult> {
  const { signal, force = false } = options;
  const checkAbort = () => {
    if (signal?.aborted) throw new SeedAbortedError();
  };
  fs.mkdirSync(dataDir, { recursive: true });
  const lock = await acquireSeedLock(dataDir, () => false, { ...options.lock, signal });
  if (!lock) throw new IngestError(`Could not lock ${dataDir}`);
  let tmpDir: string | undefined;
  let instance: DuckDBInstance | undefined;
  let conn: DuckDBConnection | undefined;
  try {
    const state = inspectDataset(dataDir).state;
    if (!force && state !== 'empty' && state !== 'ingest-interrupted') {
      throw new IngestError(`${dataDir} is not empty (state: ${state}). Pass --force to replace its dataset files.`);
    }
    cleanStaleSeedTempDirs(dataDir);
    tmpDir = path.join(dataDir, `.seed-${process.pid}-${randomBytes(4).toString('hex')}`);
    fs.mkdirSync(tmpDir);
    instance = await DuckDBInstance.create(':memory:');
    conn = await instance.connect();

    const files: DatasetManifest['files'] = {};
    for (const name of DATASET_FILES) {
      checkAbort();
      const table = name.replace('.parquet', '');
      const spec = TABLES[table]!;
      await conn.run(`CREATE TABLE ${table} (${spec.columns.join(', ')})`);
      const names = spec.columns.map((c) => c.split(' ')[0]!);
      const rows = dataset[spec.rows] as unknown as Array<Record<string, unknown>>;
      for (let i = 0; i < rows.length; i += 500) {
        checkAbort();
        const values = rows.slice(i, i + 500).map((r) => `(${names.map((n) => sqlValue(r[n])).join(',')})`);
        await conn.run(`INSERT INTO ${table} VALUES ${values.join(',')}`);
      }
      const tmpFile = path.join(tmpDir, name);
      await conn.run(`COPY ${table} TO ${quote(tmpFile)} (FORMAT PARQUET, COMPRESSION ZSTD)`);
      fsyncFile(tmpFile);
      files[name] = { bytes: fs.statSync(tmpFile).size, sha256: sha256File(tmpFile) };
    }
    fsyncDir(tmpDir);
    options.onPhase?.('temp-written');

    // Same checks an external dataset gets, before anything becomes visible.
    const report = await validateExternalDataset(tmpDir, getSportPlugin(dataset.sport));
    if (!report.ok) {
      throw new IngestError(`Built dataset failed validation:\n${report.errors.slice(0, 10).map((i) => `  - ${formatIssue(i)}`).join('\n')}`);
    }
    checkAbort();

    const manifest: DatasetManifest = {
      schemaVersion: DATASET_SCHEMA_VERSION,
      generatorVersion: `ingest:${dataset.adapter.name}@${dataset.adapter.version}`,
      source: 'ingested',
      seed: 0,
      games: dataset.games.length,
      createdAt: new Date().toISOString(),
      counts: {
        teams: dataset.teams.length,
        players: dataset.players.length,
        stints: dataset.stints.length,
        events: dataset.events.length,
      },
      files,
      sport: dataset.sport,
      adapter: dataset.adapter,
      sourceDigest: dataset.sourceDigest,
      shotQualityModel: dataset.model,
    };

    // Commit phase: synchronous, so no abort point can interleave.
    markIngestInProgress(dataDir);
    fs.rmSync(path.join(dataDir, MANIFEST_FILE), { force: true });
    fs.rmSync(path.join(dataDir, CALIBRATION_FILE), { force: true });
    clearSeedInProgress(dataDir);
    for (const [index, name] of DATASET_FILES.entries()) {
      fs.renameSync(path.join(tmpDir, name), path.join(dataDir, name));
      if (index === 0) options.onPhase?.('committing');
    }
    fsyncDir(dataDir);
    writeManifest(dataDir, manifest);
    clearIngestInProgress(dataDir);
    return { manifest, warnings: [...dataset.warnings, ...report.warnings.map(formatIssue)] };
  } finally {
    conn?.closeSync();
    instance?.closeSync();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    lock.release();
  }
}
