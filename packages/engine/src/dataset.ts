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
/** Constants measured on the dataset by `pnpm calibrate` (ADR-0019 Amendment B); not part of the dataset. */
export const CALIBRATION_FILE = 'CALIBRATION.json';
/** Bumped when the Parquet column contract changes incompatibly. */
export const DATASET_SCHEMA_VERSION = 1;
/** Bumped whenever the synthetic generator would emit different rows for the same seed. */
export const GENERATOR_VERSION = '1.2.0';

const SEED_MARKER = '.seed-in-progress';
const SEED_LOCK = '.seed.lock';
/** Brackets the commit phase of `pnpm ingest` (ADR-0024). Deliberately NOT the seed marker: real data is never auto-reseeded. */
const INGEST_MARKER = '.ingest-in-progress';

export type DatasetSource = 'synthetic' | 'external' | 'ingested';

export interface DatasetManifest {
  schemaVersion: number;
  generatorVersion: string;
  source: DatasetSource;
  seed: number;
  games: number;
  createdAt: string;
  counts: { teams: number; players: number; stints: number; events: number };
  files: Record<string, { bytes: number; sha256: string }>;
  /** `source: 'ingested'` only (ADR-0024). */
  sport?: string;
  adapter?: { name: string; version: string };
  /** sha256 over the adapter's source file names and contents. */
  sourceDigest?: string;
  shotQualityModel?: { name: string; version: string; shooterTalent?: boolean };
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

/**
 * Flushes a directory entry table (new names, renames, unlinks) to stable storage. Without it a power loss
 * after `rename` can resurrect the old name even though the file contents were fsynced. Best effort:
 * Windows and some network filesystems cannot open or fsync a directory.
 */
export function fsyncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // unsupported on this platform/filesystem
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Writes `contents` to `file` via a sibling temp file + fsync + rename + directory fsync so readers never see a torn file. */
export function writeFileAtomic(file: string, contents: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, contents);
  fsyncFile(tmp);
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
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
    (m.source !== 'synthetic' && m.source !== 'external' && m.source !== 'ingested') ||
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
  /** The seed-in-progress marker is present AND the manifest is absent: a previous seed died mid-commit. Safe to reseed. */
  | 'interrupted'
  /** The ingest marker is present AND the manifest is absent: `pnpm ingest` died mid-commit. Never auto-seeded. */
  | 'ingest-interrupted'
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

  if (entries.includes(INGEST_MARKER) && !entries.includes(MANIFEST_FILE)) {
    return { state: 'ingest-interrupted', manifest: null, reason: 'a previous `pnpm ingest` was interrupted while committing' };
  }
  if (meaningful.length === 0) return { state: 'empty', manifest: null };

  let manifest: DatasetManifest | null = null;
  try {
    manifest = readManifest(dataDir);
  } catch (err) {
    // The manifest is written via temp file + rename, so an unreadable one is damage, not a torn seed.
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
    // A present manifest is never "our interrupted seed": the commit phase removes the manifest before it
    // renames any file and writes it last, so manifest + marker + mismatching files means later damage (or a
    // marker left by a crash between writeManifest and clearSeedInProgress) and must not trigger an auto-wipe.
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
  fsyncDir(dataDir);
}

export function clearSeedInProgress(dataDir: string): void {
  fs.rmSync(path.join(dataDir, SEED_MARKER), { force: true });
  fsyncDir(dataDir);
}

export function markIngestInProgress(dataDir: string): void {
  fs.writeFileSync(path.join(dataDir, INGEST_MARKER), `${process.pid}\n`);
  fsyncDir(dataDir);
}

export function clearIngestInProgress(dataDir: string): void {
  fs.rmSync(path.join(dataDir, INGEST_MARKER), { force: true });
  fsyncDir(dataDir);
}

/** Removes dataset files + manifest + marker (not unrelated user files). Used by FORCE_RESEED and recovery. */
export function removeDatasetFiles(dataDir: string): void {
  fs.rmSync(path.join(dataDir, MANIFEST_FILE), { force: true });
  for (const f of DATASET_FILES) fs.rmSync(path.join(dataDir, f), { force: true });
  fs.rmSync(path.join(dataDir, CALIBRATION_FILE), { force: true });
  clearSeedInProgress(dataDir);
  clearIngestInProgress(dataDir);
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
  /** Random per-PROCESS id. A restarted container reuses pid 1 AND its hostname; only this tells incarnations apart. */
  nonce?: string;
  /** Random per-ACQUISITION id; `release()`, the heartbeat and the takeover re-check compare it, never the pid. */
  token?: string;
}

/** Identifies THIS process incarnation inside every lock it writes (see `LockInfo.nonce`). */
const PROCESS_NONCE = randomBytes(8).toString('hex');

export interface SeedLockOptions {
  /** Max time to wait for another seeder to finish before giving up. Default 5 min. */
  waitTimeoutMs?: number;
  /**
   * A lock whose mtime (refreshed by the owner's heartbeat) is older than this is abandoned. Default 10 min.
   * Same-host locks of dead or previous-incarnation owners are additionally recovered immediately.
   */
  staleMs?: number;
  /** The owner `utimes()` the lock this often while seeding. Default 15s (must be well below `staleMs`). */
  heartbeatMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
}

export const DEFAULT_SEED_WAIT_MS = 5 * 60_000;
export const DEFAULT_SEED_LOCK_STALE_MS = 10 * 60_000;
export const DEFAULT_SEED_LOCK_HEARTBEAT_MS = 15_000;
/** A takeover guard older than this was left by a crashed waiter and is removed. */
const TAKEOVER_GUARD_STALE_MS = 30_000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLockInfo(lockPath: string): LockInfo | undefined {
  try {
    const info = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<LockInfo> | null;
    return info && typeof info === 'object' && typeof info.pid === 'number' && typeof info.host === 'string'
      ? (info as LockInfo)
      : undefined;
  } catch {
    return undefined; // missing, or a torn write (owner died between open and write) -> only mtime can judge it
  }
}

/**
 * Decides whether a lock may be taken over. Never steals from a live owner with a fresh heartbeat:
 *  - same host + same pid + a DIFFERENT nonce is a previous incarnation of this container (pid 1 and the
 *    hostname survive `docker restart`) and is stale immediately; with our own nonce it is a live sibling
 *    task of this process and is judged by its heartbeat;
 *  - same host + another pid is stale when that pid is dead;
 *  - everything else (other host, unparseable lock, live pid) is stale only when the heartbeat stopped.
 */
function lockIsStale(lockPath: string, staleMs: number): { stale: boolean; token?: string } {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(lockPath).mtimeMs;
  } catch {
    return { stale: false }; // vanished: the next acquire attempt will simply succeed
  }
  const info = readLockInfo(lockPath);
  const token = info?.token;
  if (info && info.host === os.hostname()) {
    if (info.pid === process.pid) {
      if (info.nonce !== PROCESS_NONCE) return { stale: true, token };
    } else if (!pidAlive(info.pid)) {
      return { stale: true, token };
    }
  }
  return { stale: Date.now() - mtimeMs > staleMs, token };
}

/**
 * Removes a lock judged stale without ever removing a lock someone else just created. Waiters
 * serialise on a short-lived `.takeover` guard, re-verify under it that the lock still carries the
 * token they judged, and move it aside with a unique name (a rename is atomic; the loser of a race
 * finds nothing to move). The moved file is re-read and put back if it turns out to be a fresh lock.
 */
function takeOverStaleLock(lockPath: string, judgedToken: string | undefined, staleMs: number): boolean {
  const guardPath = `${lockPath}.takeover`;
  try {
    fs.closeSync(fs.openSync(guardPath, 'wx'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    try {
      if (Date.now() - fs.statSync(guardPath).mtimeMs > TAKEOVER_GUARD_STALE_MS) fs.rmSync(guardPath, { force: true });
    } catch {
      // guard vanished: fine
    }
    return false;
  }
  try {
    const current = lockIsStale(lockPath, staleMs);
    if (!current.stale || current.token !== judgedToken) return false; // changed hands or recovered meanwhile
    const aside = `${lockPath}.stale-${randomBytes(6).toString('hex')}`;
    try {
      fs.renameSync(lockPath, aside);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
    const moved = readLockInfo(aside);
    if (moved?.token !== judgedToken) {
      // We displaced a lock that was created after our check: put it back (link fails if the path is taken again).
      try {
        fs.linkSync(aside, lockPath);
      } catch {
        // someone else already holds a new lock; the displaced owner's release() will see a foreign token and leave it alone
      }
      fs.rmSync(aside, { force: true });
      return false;
    }
    fs.rmSync(aside, { force: true });
    return true;
  } finally {
    fs.rmSync(guardPath, { force: true });
  }
}

export interface SeedLock {
  release(): void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockTimeout(dataDir: string, lockPath: string, waitTimeoutMs: number): DatasetError {
  return new DatasetError(
    `Timed out after ${waitTimeoutMs}ms waiting for another process to finish seeding ${dataDir}. ` +
      `If no seeder is running, delete ${lockPath} and retry.`,
  );
}

function ownsLock(lockPath: string, token: string): boolean {
  const info = readLockInfo(lockPath);
  return info?.nonce === PROCESS_NONCE && info.token === token;
}

/**
 * Takes an exclusive `wx` lockfile in the data dir. Returns the lock, or `null` if another live
 * seeder held it and `isDone()` became true while waiting (the loser then just uses the dataset).
 * Throws on timeout or abort. While held, the owner refreshes the lock's mtime (heartbeat) so a long
 * seed is never mistaken for an abandoned one; `release()` deletes the lock only if it is still ours.
 */
export async function acquireSeedLock(
  dataDir: string,
  isDone: () => boolean,
  options: SeedLockOptions = {},
): Promise<SeedLock | null> {
  const {
    waitTimeoutMs = DEFAULT_SEED_WAIT_MS,
    staleMs = DEFAULT_SEED_LOCK_STALE_MS,
    heartbeatMs = DEFAULT_SEED_LOCK_HEARTBEAT_MS,
    pollMs = 200,
    signal,
  } = options;
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, SEED_LOCK);
  const deadline = Date.now() + waitTimeoutMs;

  for (;;) {
    if (signal?.aborted) throw new SeedAbortedError();
    const token = randomBytes(8).toString('hex');
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        const info: LockInfo = { pid: process.pid, host: os.hostname(), startedAt: Date.now(), nonce: PROCESS_NONCE, token };
        fs.writeSync(fd, JSON.stringify(info));
      } finally {
        fs.closeSync(fd);
      }
      const release = () => {
        if (ownsLock(lockPath, token)) fs.rmSync(lockPath, { force: true });
      };
      // Re-check: the previous owner may have finished between our last poll and the acquire.
      if (isDone()) {
        release();
        return null;
      }
      const heartbeat = setInterval(() => {
        try {
          if (ownsLock(lockPath, token)) {
            const now = new Date();
            fs.utimesSync(lockPath, now, now);
          }
        } catch {
          // best effort: a failed touch only matters if the lock is also unreadable to waiters
        }
      }, heartbeatMs);
      heartbeat.unref();
      return {
        release: () => {
          clearInterval(heartbeat);
          release();
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (isDone()) return null;
    const verdict = lockIsStale(lockPath, staleMs);
    if (verdict.stale) {
      // Retry the wx immediately after a takeover; when another waiter holds the guard, back off briefly.
      if (!takeOverStaleLock(lockPath, verdict.token, staleMs)) await sleep(Math.min(pollMs, 10));
      if (Date.now() > deadline) throw lockTimeout(dataDir, lockPath, waitTimeoutMs);
      continue;
    }
    if (Date.now() > deadline) throw lockTimeout(dataDir, lockPath, waitTimeoutMs);
    await sleep(pollMs);
  }
}
