import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Dataset integrity primitives (ADR-0017): manifest, state inspection, atomic file helpers and an
 * exclusive seed lock. Nothing here imports the generator or DuckDB so it stays cheap to test.
 */

export const DATASET_FILES = ['teams.parquet', 'players.parquet', 'stints.parquet', 'events.parquet'] as const;
export const MANIFEST_FILE = 'MANIFEST.json';
/** Bumped when the Parquet column contract changes incompatibly. */
export const DATASET_SCHEMA_VERSION = 1;
/** Bumped whenever the synthetic generator would emit different rows for the same seed. */
export const GENERATOR_VERSION = '1.0.0';

const SEED_MARKER = '.seed-in-progress';
const SEED_LOCK = '.seed.lock';

export type DatasetSource = 'synthetic' | 'external';

export interface DatasetManifest {
  schemaVersion: number;
  generatorVersion: string;
  source: DatasetSource;
  seed: number;
  games: number;
  createdAt: string;
  counts: { teams: number; players: number; stints: number; events: number };
  files: Record<string, { bytes: number; sha256: string }>;
}

export class DatasetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatasetError';
  }
}

/** Thrown when a seed is cancelled by SIGTERM/SIGINT; the temp dir and lock are already cleaned. */
export class SeedAbortedError extends Error {
  constructor() {
    super('Dataset seeding aborted');
    this.name = 'SeedAbortedError';
  }
}

export function sha256File(file: string): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** Parquet files start and end with the 4-byte magic `PAR1`; zero-byte / torn files fail this. */
export function hasParquetMagic(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < 12) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(4);
      const tail = Buffer.alloc(4);
      fs.readSync(fd, head, 0, 4, 0);
      fs.readSync(fd, tail, 0, 4, stat.size - 4);
      return head.toString('latin1') === 'PAR1' && tail.toString('latin1') === 'PAR1';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Flushes a file's contents to stable storage so a rename cannot publish data the disk never received. */
export function fsyncFile(file: string): void {
  const fd = fs.openSync(file, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Writes `contents` to `file` via a sibling temp file + fsync + rename so readers never see a torn file. */
export function writeFileAtomic(file: string, contents: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, contents);
  fsyncFile(tmp);
  fs.renameSync(tmp, file);
}

export function writeManifest(dataDir: string, manifest: DatasetManifest): void {
  writeFileAtomic(path.join(dataDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Parses MANIFEST.json; returns null when absent, throws DatasetError when present but malformed. */
export function readManifest(dataDir: string): DatasetManifest | null {
  const file = path.join(dataDir, MANIFEST_FILE);
  if (!fs.existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new DatasetError(`${file} is not valid JSON`);
  }
  const m = raw as Partial<DatasetManifest> | null;
  if (
    !m ||
    typeof m !== 'object' ||
    typeof m.schemaVersion !== 'number' ||
    typeof m.generatorVersion !== 'string' ||
    (m.source !== 'synthetic' && m.source !== 'external') ||
    !m.files ||
    typeof m.files !== 'object' ||
    !m.counts
  ) {
    throw new DatasetError(`${file} is missing required manifest fields`);
  }
  return m as DatasetManifest;
}

/** True when the manifest's files all exist with the recorded sizes. Does not hash (see verifyManifestChecksums). */
export function manifestFilesMatch(dataDir: string, manifest: DatasetManifest): boolean {
  return DATASET_FILES.every((name) => {
    const entry = manifest.files[name];
    if (!entry) return false;
    try {
      return fs.statSync(path.join(dataDir, name)).size === entry.bytes;
    } catch {
      return false;
    }
  });
}

/** Full integrity check: sizes AND sha256 of every file. Used by `pnpm seed --verify` and tests. */
export function verifyManifestChecksums(dataDir: string): boolean {
  const manifest = readManifest(dataDir);
  if (!manifest || !manifestFilesMatch(dataDir, manifest)) return false;
  return DATASET_FILES.every((name) => sha256File(path.join(dataDir, name)) === manifest.files[name]?.sha256);
}

/**
 * Strict readiness check: a parseable manifest at the supported schema version whose files exist
 * and match the recorded sizes. File existence alone is NOT enough (a SIGTERM during a seed used to
 * leave a 0-byte events.parquet that crash-looped the server).
 */
export function hasParquetDataset(dataDir: string): boolean {
  try {
    const manifest = readManifest(dataDir);
    return (
      manifest !== null &&
      manifest.schemaVersion === DATASET_SCHEMA_VERSION &&
      manifestFilesMatch(dataDir, manifest)
    );
  } catch {
    return false;
  }
}

export type DatasetState =
  /** Missing, or contains only dot-files/dirs (temp dirs, lock, lost+found). Safe to seed. */
  | 'empty'
  /** Valid manifest, files match. */
  | 'valid'
  /** Valid manifest but unsupported schema/generator version. Needs explicit reseed. */
  | 'version-mismatch'
  /** All four Parquet files present and well-formed but no manifest: user-supplied data. Never overwritten. */
  | 'external'
  /** A previous seed died between its first rename and the manifest write. Safe to reseed. */
  | 'interrupted'
  /** Non-empty and not recognisable as any of the above. Refused unless FORCE_RESEED=1. */
  | 'invalid';

export interface DatasetInspection {
  state: DatasetState;
  manifest: DatasetManifest | null;
  reason?: string;
}

function isIgnorableEntry(name: string): boolean {
  return name.startsWith('.') || name === 'lost+found';
}

export function inspectDataset(dataDir: string): DatasetInspection {
  if (!fs.existsSync(dataDir)) return { state: 'empty', manifest: null };
  const entries = fs.readdirSync(dataDir);
  const meaningful = entries.filter((e) => !isIgnorableEntry(e));
  const interrupted = entries.includes(SEED_MARKER);

  if (meaningful.length === 0) return { state: 'empty', manifest: null };

  let manifest: DatasetManifest | null = null;
  try {
    manifest = readManifest(dataDir);
  } catch (err) {
    if (interrupted) return { state: 'interrupted', manifest: null, reason: String(err) };
    return { state: 'invalid', manifest: null, reason: err instanceof Error ? err.message : String(err) };
  }

  if (manifest) {
    if (manifest.schemaVersion !== DATASET_SCHEMA_VERSION) {
      return {
        state: 'version-mismatch',
        manifest,
        reason: `dataset schemaVersion ${manifest.schemaVersion} is not supported (expected ${DATASET_SCHEMA_VERSION})`,
      };
    }
    if (manifest.source === 'synthetic' && manifest.generatorVersion !== GENERATOR_VERSION) {
      return {
        state: 'version-mismatch',
        manifest,
        reason: `dataset was generated by generatorVersion ${manifest.generatorVersion} but this build is ${GENERATOR_VERSION}`,
      };
    }
    if (manifestFilesMatch(dataDir, manifest)) return { state: 'valid', manifest };
    if (interrupted) return { state: 'interrupted', manifest, reason: 'files do not match manifest' };
    return { state: 'invalid', manifest, reason: 'files do not match MANIFEST.json sizes (torn or modified dataset)' };
  }

  if (interrupted) return { state: 'interrupted', manifest: null, reason: 'previous seed was interrupted' };
  if (DATASET_FILES.every((f) => hasParquetMagic(path.join(dataDir, f)))) {
    return { state: 'external', manifest: null };
  }
  return {
    state: 'invalid',
    manifest: null,
    reason: `directory is not empty but has no MANIFEST.json and is not a complete Parquet dataset (${DATASET_FILES.filter((f) => !hasParquetMagic(path.join(dataDir, f))).join(', ')} missing or malformed)`,
  };
}

export function markSeedInProgress(dataDir: string): void {
  fs.writeFileSync(path.join(dataDir, SEED_MARKER), `${process.pid}\n`);
}

export function clearSeedInProgress(dataDir: string): void {
  fs.rmSync(path.join(dataDir, SEED_MARKER), { force: true });
}

/** Removes dataset files + manifest + marker (not unrelated user files). Used by FORCE_RESEED and recovery. */
export function removeDatasetFiles(dataDir: string): void {
  fs.rmSync(path.join(dataDir, MANIFEST_FILE), { force: true });
  for (const f of DATASET_FILES) fs.rmSync(path.join(dataDir, f), { force: true });
  clearSeedInProgress(dataDir);
}

/** Deletes `.seed-*` temp dirs left by crashed seeders. Only call while holding the seed lock. */
export function cleanStaleSeedTempDirs(dataDir: string): number {
  let removed = 0;
  for (const entry of fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : []) {
    if (entry.startsWith('.seed-') && entry !== SEED_MARKER) {
      fs.rmSync(path.join(dataDir, entry), { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

/* -------------------------------------------------------------------------- */
/* Exclusive seed lock with stale recovery                                      */
/* -------------------------------------------------------------------------- */

interface LockInfo {
  pid: number;
  host: string;
  startedAt: number;
}

export interface SeedLockOptions {
  /** Max time to wait for another seeder to finish before giving up. Default 5 min. */
  waitTimeoutMs?: number;
  /**
   * A lock whose file mtime is older than this is considered abandoned (cross-host recovery;
   * same-host locks are additionally recovered immediately when the owner pid is dead).
   * Seeding blocks the event loop for tens of seconds at large scale, so no heartbeat is relied on.
   */
  staleMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
}

export const DEFAULT_SEED_WAIT_MS = 5 * 60_000;
export const DEFAULT_SEED_LOCK_STALE_MS = 10 * 60_000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function lockIsStale(lockPath: string, staleMs: number): boolean {
  try {
    const stat = fs.statSync(lockPath);
    let info: LockInfo | undefined;
    try {
      info = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockInfo;
    } catch {
      // Torn lock write (owner died between open and write) -> only mtime can judge it.
    }
    if (info && info.host === os.hostname() && !pidAlive(info.pid)) return true;
    return Date.now() - stat.mtimeMs > staleMs;
  } catch {
    return false; // vanished: the next acquire attempt will simply succeed
  }
}

export interface SeedLock {
  release(): void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Takes an exclusive `wx` lockfile in the data dir. Returns the lock, or `null` if another live
 * seeder held it and `isDone()` became true while waiting (the loser then just uses the dataset).
 * Throws on timeout or abort.
 */
export async function acquireSeedLock(
  dataDir: string,
  isDone: () => boolean,
  options: SeedLockOptions = {},
): Promise<SeedLock | null> {
  const { waitTimeoutMs = DEFAULT_SEED_WAIT_MS, staleMs = DEFAULT_SEED_LOCK_STALE_MS, pollMs = 200, signal } = options;
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, SEED_LOCK);
  const deadline = Date.now() + waitTimeoutMs;

  for (;;) {
    if (signal?.aborted) throw new SeedAbortedError();
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        const info: LockInfo = { pid: process.pid, host: os.hostname(), startedAt: Date.now() };
        fs.writeSync(fd, JSON.stringify(info));
      } finally {
        fs.closeSync(fd);
      }
      // Re-check: the previous owner may have finished between our last poll and the acquire.
      if (isDone()) {
        fs.rmSync(lockPath, { force: true });
        return null;
      }
      return {
        release: () => {
          fs.rmSync(lockPath, { force: true });
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (isDone()) return null;
    if (lockIsStale(lockPath, staleMs)) {
      fs.rmSync(lockPath, { force: true });
      continue;
    }
    if (Date.now() > deadline) {
      throw new DatasetError(
        `Timed out after ${waitTimeoutMs}ms waiting for another process to finish seeding ${dataDir}. ` +
          `If no seeder is running, delete ${lockPath} and retry.`,
      );
    }
    await sleep(pollMs);
  }
}
