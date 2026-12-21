import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DuckDBInstance } from '@duckdb/node-api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NBAPlugin } from '@fulcrum/core';
import {
  DATASET_FILES,
  ensureDataset,
  hasParquetDataset,
  inspectDataset,
  validateExternalDataset,
  verifyManifestChecksums,
  writeDatasetToParquet,
} from '@fulcrum/engine';
import { nbaCsvAdapter } from '../adapters/nba-csv.js';
import { parseCsv } from '../adapters/csv.js';
import { buildDataset, type IngestedDataset } from '../pipeline.js';
import { leagueZonePrior, type ShotInput } from '../shot-quality.js';
import { writeIngestedDataset } from '../writer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const source = path.resolve(here, '../../fixtures/mini-league');
const quiet = { log: () => undefined, warn: () => undefined };
const dirs: string[] = [];
const tmp = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fulcrum-ingest-${name}-`));
  dirs.push(dir);
  return dir;
};

let dataset: IngestedDataset;
let good: string;

beforeAll(async () => {
  dataset = await buildDataset(nbaCsvAdapter, source, NBAPlugin);
  good = tmp('good');
  await writeIngestedDataset(good, dataset);
});
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/** Copy of `from` without a manifest (an 'external' dataset), with one table rewritten by `sql`. */
async function mutated(table: string, sql: string, from = good): Promise<string> {
  const dir = tmp('mutated');
  for (const f of DATASET_FILES) fs.copyFileSync(path.join(from, f), path.join(dir, f));
  const instance = await DuckDBInstance.create(':memory:');
  const conn = await instance.connect();
  try {
    await conn.run(`CREATE TABLE t AS SELECT * FROM read_parquet('${path.join(from, `${table}.parquet`)}')`);
    await conn.run(sql);
    await conn.run(`COPY t TO '${path.join(dir, `${table}.parquet`)}' (FORMAT PARQUET)`);
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
  return dir;
}

describe('mini-league ingest', () => {
  it('keeps box-score totals consistent with the raw rows', () => {
    const lines = parseCsv(fs.readFileSync(path.join(source, 'pbp.csv'), 'utf8'), 'pbp.csv', ['event_type']);
    const count = (kind: string) => lines.filter((r) => r.get('event_type') === kind).length;
    const sum = (f: 'fga' | 'fta' | 'tov') => dataset.stints.reduce((a, s) => a + s[f], 0);
    expect(sum('fga')).toBe(count('shot'));
    expect(sum('fta')).toBe(count('free_throw'));
    expect(sum('tov')).toBe(count('turnover'));
    expect(dataset.events).toHaveLength(count('shot'));
    expect(dataset.events.every((e) => e.expected_value > 0 && e.expected_value < 3)).toBe(true);
    expect(dataset.stints.filter((s) => s.game_id === 'mini_002').every((s) => s.context_flags.includes('b2b'))).toBe(true);
    expect(dataset.stints.filter((s) => s.game_id === 'mini_003').every((s) => s.context_flags.includes('playoffs'))).toBe(true);
    expect(dataset.stints.some((s) => s.period === 5)).toBe(true);
  });

  it('writes a manifest-gated dataset the boot path accepts, and refuses to overwrite without force', async () => {
    expect(hasParquetDataset(good)).toBe(true);
    expect(verifyManifestChecksums(good)).toBe(true);
    const res = await ensureDataset(good, quiet);
    expect(res).toMatchObject({ source: 'ingested', seeded: false });
    expect(res.manifest).toMatchObject({ sport: 'nba', adapter: { name: 'nba-csv', version: '1.0.0' } });
    expect(res.manifest!.sourceDigest).toBe(dataset.sourceDigest);
    await expect(writeIngestedDataset(good, dataset)).rejects.toThrow(/--force/);
    await writeIngestedDataset(good, dataset, { force: true });
    expect(fs.readdirSync(good).filter((f) => f.startsWith('.'))).toEqual([]);
  });

  it('re-hashes an ingested dataset at boot', async () => {
    const dir = tmp('bitflip');
    await writeIngestedDataset(dir, dataset);
    const file = path.join(dir, 'events.parquet');
    const bytes = fs.readFileSync(file);
    bytes[20] = bytes[20]! ^ 0xff;
    fs.writeFileSync(file, bytes);
    await expect(ensureDataset(dir, quiet)).rejects.toThrow(/checksums/);
  });
});

describe('external dataset validation', () => {
  it('accepts the unmodified copy and the synthetic generator output', async () => {
    expect((await validateExternalDataset(good, NBAPlugin)).errors).toEqual([]);
    const synthetic = tmp('synthetic');
    await writeDatasetToParquet(synthetic, { games: 4, seed: 3 });
    expect((await validateExternalDataset(synthetic, NBAPlugin)).issues).toEqual([]);
  });

  const cases: Array<[string, string, string]> = [
    ['missing_column', 'stints', 'ALTER TABLE t DROP COLUMN possessions'],
    ['missing_column', 'events', 'ALTER TABLE t DROP COLUMN expected_value'],
    ['duplicate_id', 'stints', 'INSERT INTO t SELECT * FROM t LIMIT 1'],
    ['unsafe_id', 'teams', "UPDATE t SET id = 'a b' WHERE id = 'pin'"],
    ['null_value', 'events', 'UPDATE t SET expected_value = NULL'],
    ['sport_mismatch', 'players', "UPDATE t SET sport = 'nhl'"],
    ['orphan_id', 'players', "UPDATE t SET teamId = 'zzz' WHERE id = 'ada_arlo'"],
    ['orphan_id', 'events', "UPDATE t SET stint_id = 'nope'"],
    ['lineup_size', 'stints', 'UPDATE t SET offense_ids = offense_ids[1:4]'],
    ['negative_value', 'stints', 'UPDATE t SET duration_sec = -1'],
    ['negative_value', 'stints', 'UPDATE t SET possessions = -2'],
    ['bad_date', 'stints', "UPDATE t SET game_date = '2025-02-30'"],
    ['unknown_flag', 'stints', "UPDATE t SET context_flags = ['garbage-time']"],
    ['overlapping_stints', 'stints', "INSERT INTO t SELECT * REPLACE (stint_id || '_dup' AS stint_id) FROM t LIMIT 1"],
    ['event_outside_stint', 'events', 'UPDATE t SET period = period + 1'],
    ['event_outside_stint', 'events', 'UPDATE t SET event_sec = 5000'],
    ['unknown_zone', 'events', "UPDATE t SET shot_zone = 'moon'"],
    ['schema', 'players', 'UPDATE t SET jersey = 400'],
    ['empty_table', 'stints', 'DELETE FROM t'],
  ];

  it.each(cases)('reports %s for a mutated %s table', async (code, table, sql) => {
    const report = await validateExternalDataset(await mutated(table, sql), NBAPlugin);
    expect(report.ok).toBe(false);
    expect(report.errors.map((e) => e.code)).toContain(code);
  });

  it('boot refuses an invalid external dataset unless the unsafe override is set', async () => {
    const dir = await mutated('stints', 'UPDATE t SET possessions = -1');
    await expect(ensureDataset(dir, quiet)).rejects.toThrow(/failed validation.*\n.*negative_value/);
    const warned: string[] = [];
    const res = await ensureDataset(dir, { log: () => undefined, warn: (m) => warned.push(m), skipExternalValidation: true });
    expect(res.source).toBe('external');
    expect(res.warnings.join()).toMatch(/NOT validated/);
    expect(warned.join()).toMatch(/UNSAFE_SKIP_VALIDATION/);

    process.env['EXTERNAL_DATASET_UNSAFE_SKIP_VALIDATION'] = '  ';
    try {
      await expect(ensureDataset(dir, quiet)).rejects.toThrow(/failed validation/);
      process.env['EXTERNAL_DATASET_UNSAFE_SKIP_VALIDATION'] = '1';
      expect((await ensureDataset(dir, quiet)).source).toBe('external');
    } finally {
      delete process.env['EXTERNAL_DATASET_UNSAFE_SKIP_VALIDATION'];
    }
  });
});

describe('default shot quality model', () => {
  const shots: ShotInput[] = Array.from({ length: 400 }, (_, i) => ({
    gameId: `g${i % 20}`,
    actorId: 'p',
    zone: i % 2 ? 'rim' : 'atb_3',
    attemptValue: i % 2 ? 2 : 3,
    made: i % 3 === 0,
  }));

  it("never reads the outcomes of a shot's own fold", () => {
    const base = leagueZonePrior.estimate(shots);
    // Folds follow the sorted game ids: with 20 games and 10 folds, ids 0 and 10 share fold 0.
    const sorted = [...new Set(shots.map((s) => s.gameId))].sort();
    const fold = new Set([sorted[0]!, sorted[10]!]);
    const flipped = leagueZonePrior.estimate(shots.map((s) => (fold.has(s.gameId) ? { ...s, made: !s.made } : s)));
    shots.forEach((s, i) => {
      if (fold.has(s.gameId)) expect(flipped[i]).toBe(base[i]);
    });
    expect(flipped).not.toEqual(base);
  });

  it('falls back to the neutral prior when there is no other game, and ignores the shooter', () => {
    expect(leagueZonePrior.estimate([{ gameId: 'g', actorId: 'p', zone: 'rim', attemptValue: 2, made: true }])).toEqual([1.04]);
    expect(leagueZonePrior.estimate(shots.map((s, i) => ({ ...s, actorId: `q${i}` })))).toEqual(leagueZonePrior.estimate(shots));
  });
});

describe('SIGKILL mid-ingest (real child process)', () => {
  async function killAt(dir: string, phase: string): Promise<void> {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(here, 'fixtures/ingest-child.ts'), dir, phase], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve(signal ?? code)));
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (d: Buffer) => d.toString().includes('AT_PHASE') && resolve());
      child.on('exit', () => reject(new Error('child exited before the phase')));
    });
    child.kill('SIGKILL');
    expect(await exited).toBe('SIGKILL');
  }

  it('before the commit: nothing is published, a previous dataset is untouched', async () => {
    const dir = tmp('kill-temp');
    await writeDatasetToParquet(dir, { games: 4, seed: 3 });
    const before = fs.readFileSync(path.join(dir, 'MANIFEST.json'), 'utf8');
    await killAt(dir, 'temp-written');
    expect(inspectDataset(dir).state).toBe('valid');
    expect(fs.readFileSync(path.join(dir, 'MANIFEST.json'), 'utf8')).toBe(before);
    await writeIngestedDataset(dir, dataset, { force: true });
    expect(fs.readdirSync(dir).some((f) => f.startsWith('.'))).toBe(false);
  });

  it('mid-commit: the boot refuses (never auto-seeds over it) and a re-run recovers', async () => {
    const dir = tmp('kill-commit');
    await killAt(dir, 'committing');
    expect(inspectDataset(dir).state).toBe('ingest-interrupted');
    expect(hasParquetDataset(dir)).toBe(false);
    await expect(ensureDataset(dir, { ...quiet, autoSeed: true })).rejects.toThrow(/pnpm ingest/);
    await writeIngestedDataset(dir, dataset);
    expect(inspectDataset(dir).state).toBe('valid');
  });
});
