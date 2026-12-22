import { afterEach, describe, expect, it, vi } from 'vitest';
import { DuckDBInstance } from '@duckdb/node-api';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DATASET_FILES,
  DATASET_SCHEMA_VERSION,
  FulcrumQueryRunner,
  acquireSeedLock,
  ensureDataset,
  hasParquetDataset,
  inspectDataset,
  parseBooleanEnv,
  readManifest,
  verifyManifestChecksums,
  writeDatasetToParquet,
  writeManifest,
} from '../index.js';

const SMALL = { games: 8, seed: 7 } as const;
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');

const dirs: string[] = [];
function tmp(label: string): string {
  const d = path.join(os.tmpdir(), `fulcrum-integrity-${label}-${process.pid}-${Date.now()}-${dirs.length}`);
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const quiet = { log: () => undefined };

describe('atomic seeding + manifest (ADR-0017)', () => {
  it('writes files via temp dir, manifest last, and leaves no temp debris', async () => {
    const dir = tmp('atomic');
    const res = await writeDatasetToParquet(dir, SMALL);
    expect(fs.readdirSync(dir).sort()).toEqual(['MANIFEST.json', ...DATASET_FILES].sort());
    const manifest = readManifest(dir)!;
    expect(manifest.schemaVersion).toBe(DATASET_SCHEMA_VERSION);
    expect(manifest.source).toBe('synthetic');
    expect(manifest.seed).toBe(7);
    expect(manifest.games).toBe(8);
    expect(manifest.counts.stints).toBe(res.stintsCount);
    expect(manifest.counts.events).toBe(res.eventsCount);
    for (const f of DATASET_FILES) {
      expect(manifest.files[f]?.bytes).toBe(fs.statSync(path.join(dir, f)).size);
      expect(manifest.files[f]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(hasParquetDataset(dir)).toBe(true);
    expect(verifyManifestChecksums(dir)).toBe(true);
  });

  it('hasParquetDataset requires a valid manifest, not just file existence', async () => {
    const dir = tmp('manifest-required');
    await writeDatasetToParquet(dir, SMALL);
    fs.rmSync(path.join(dir, 'MANIFEST.json'));
    expect(DATASET_FILES.every((f) => fs.existsSync(path.join(dir, f)))).toBe(true);
    expect(hasParquetDataset(dir)).toBe(false);
  });

  it('rejects a zero-byte events.parquet (the SIGTERM crash-loop) and a checksum-corrupted file', async () => {
    const dir = tmp('zero');
    await writeDatasetToParquet(dir, SMALL);
    const events = path.join(dir, 'events.parquet');
    const original = fs.readFileSync(events);
    fs.writeFileSync(events, '');
    expect(hasParquetDataset(dir)).toBe(false);
    expect(inspectDataset(dir).state).toBe('invalid');
    await expect(ensureDataset(dir, quiet)).rejects.toThrow(/FORCE_RESEED=1/);

    // same-size bit flip: sizes match (boot check passes) but the full verifier catches it
    const flipped = Buffer.from(original);
    flipped[100] = (flipped[100] ?? 0) ^ 0xff;
    fs.writeFileSync(events, flipped);
    expect(hasParquetDataset(dir)).toBe(true);
    expect(verifyManifestChecksums(dir)).toBe(false);
  });

  it('FORCE_RESEED recovers a torn directory; the recreated dataset is valid and queryable', async () => {
    const dir = tmp('force');
    await writeDatasetToParquet(dir, SMALL);
    fs.writeFileSync(path.join(dir, 'events.parquet'), '');
    const res = await ensureDataset(dir, { ...quiet, forceReseed: true, generate: SMALL });
    expect(res.seeded).toBe(true);
    expect(hasParquetDataset(dir)).toBe(true);
    const runner = await FulcrumQueryRunner.create(dir, { cacheSize: 0 });
    try {
      expect(runner.datasetInfo.source).toBe('synthetic');
      expect(runner.stats.events).toBeGreaterThan(0);
    } finally {
      runner.close();
    }
  });
});

describe('seed policy: AUTO_SEED / never overwrite (ADR-0017)', () => {
  it('seeds only an empty or missing directory; dot-files do not count as content', async () => {
    const missing = tmp('missing');
    expect((await ensureDataset(missing, { ...quiet, generate: SMALL })).seeded).toBe(true);

    const dotOnly = tmp('dotonly');
    fs.mkdirSync(path.join(dotOnly, 'lost+found'), { recursive: true });
    fs.writeFileSync(path.join(dotOnly, '.gitkeep'), '');
    expect((await ensureDataset(dotOnly, { ...quiet, generate: SMALL })).seeded).toBe(true);
  });

  it('never overwrites a non-empty dir lacking a manifest; serves complete external Parquet as-is', async () => {
    const junk = tmp('junk');
    fs.mkdirSync(junk, { recursive: true });
    fs.writeFileSync(path.join(junk, 'notes.txt'), 'precious');
    await expect(ensureDataset(junk, { ...quiet, generate: SMALL })).rejects.toThrow(/Not overwriting a non-empty directory/);
    expect(fs.readFileSync(path.join(junk, 'notes.txt'), 'utf8')).toBe('precious');

    const external = tmp('external');
    await writeDatasetToParquet(external, SMALL);
    const before = DATASET_FILES.map((f) => fs.readFileSync(path.join(external, f)));
    fs.rmSync(path.join(external, 'MANIFEST.json'));
    const res = await ensureDataset(external, { ...quiet, autoSeed: true });
    expect(res).toMatchObject({ source: 'external', manifest: null, seeded: false });
    DATASET_FILES.forEach((f, i) => expect(fs.readFileSync(path.join(external, f)).equals(before[i]!)).toBe(true));
    expect(fs.existsSync(path.join(external, 'MANIFEST.json'))).toBe(false);
  });

  it('autoSeed=false refuses to generate; unsupported versions fail fast with an actionable message', async () => {
    await expect(ensureDataset(tmp('noseed'), { ...quiet, autoSeed: false })).rejects.toThrow(/AUTO_SEED is disabled/);

    const dir = tmp('version');
    await writeDatasetToParquet(dir, SMALL);
    const manifest = readManifest(dir)!;
    writeManifest(dir, { ...manifest, schemaVersion: DATASET_SCHEMA_VERSION + 1 });
    await expect(ensureDataset(dir, quiet)).rejects.toThrow(/schemaVersion .* not supported.*FORCE_RESEED/s);
    writeManifest(dir, { ...manifest, generatorVersion: '0.0.1' });
    await expect(ensureDataset(dir, quiet)).rejects.toThrow(/generatorVersion 0\.0\.1/);
    // explicit reseed is the documented escape hatch
    expect((await ensureDataset(dir, { ...quiet, forceReseed: true, generate: SMALL })).seeded).toBe(true);
  });

  it('parseBooleanEnv normalizes blanks and rejects garbage', () => {
    expect(parseBooleanEnv('AUTO_SEED', undefined)).toBeUndefined();
    expect(parseBooleanEnv('AUTO_SEED', '   ')).toBeUndefined();
    expect(parseBooleanEnv('AUTO_SEED', ' 1 ')).toBe(true);
    expect(parseBooleanEnv('AUTO_SEED', 'FALSE')).toBe(false);
    expect(() => parseBooleanEnv('AUTO_SEED', 'maybe')).toThrow(/AUTO_SEED/);
  });
});

describe('durability and marker invariants (ADR-0017 amendment)', () => {
  it('auto-wipes ONLY when the seed-in-progress marker is present AND the manifest is absent', async () => {
    const dir = tmp('marker');
    await writeDatasetToParquet(dir, SMALL);
    // A crash between writeManifest and clearSeedInProgress leaves a stale marker next to a VALID dataset...
    fs.writeFileSync(path.join(dir, '.seed-in-progress'), '1\n');
    expect(inspectDataset(dir).state).toBe('valid');
    expect(hasParquetDataset(dir)).toBe(true);
    // ...which must never turn later damage (size mismatch) into an automatic wipe.
    fs.appendFileSync(path.join(dir, 'stints.parquet'), 'junk');
    expect(inspectDataset(dir).state).toBe('invalid');
    await expect(ensureDataset(dir, { ...quiet, generate: SMALL })).rejects.toThrow(/FORCE_RESEED=1/);
    expect(fs.existsSync(path.join(dir, 'MANIFEST.json'))).toBe(true); // nothing was deleted
    expect(fs.existsSync(path.join(dir, 'events.parquet'))).toBe(true);
    // an unreadable manifest plus a stale marker is damage too, not "our interrupted seed"
    fs.writeFileSync(path.join(dir, 'MANIFEST.json'), '{not json');
    expect(inspectDataset(dir).state).toBe('invalid');
    // marker without manifest is the one recoverable case
    fs.rmSync(path.join(dir, 'MANIFEST.json'));
    expect(inspectDataset(dir).state).toBe('interrupted');
  });

  it('removes the .seed-* temp dir even when DuckDB cannot start (instance creation is inside the try)', async () => {
    const dir = tmp('cleanup');
    const spy = vi.spyOn(DuckDBInstance, 'create').mockRejectedValueOnce(new Error('duckdb refused to start'));
    try {
      await expect(writeDatasetToParquet(dir, SMALL)).rejects.toThrow(/refused to start/);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readdirSync(dir).filter((e) => e.startsWith('.seed-'))).toEqual([]);
  });

  it('fsyncs the data dir after the commit renames (and after writing the manifest)', async () => {
    const dir = tmp('fsync');
    const opened: string[] = [];
    const realOpen = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      opened.push(String(p));
      return (realOpen as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync);
    try {
      await writeDatasetToParquet(dir, SMALL);
    } finally {
      spy.mockRestore();
    }
    // directory opens (O_RDONLY on the dir itself) happen for the renames and the manifest publish
    expect(opened.filter((p) => p === dir).length).toBeGreaterThanOrEqual(3);
  });

  it('serves an external pre-manifest dataset with a warning (logged once, surfaced in the result), never migrating it', async () => {
    const dir = tmp('external-warn');
    await writeDatasetToParquet(dir, SMALL);
    fs.rmSync(path.join(dir, 'MANIFEST.json'));
    const warnings: string[] = [];
    const res = await ensureDataset(dir, { ...quiet, warn: (m) => warnings.push(m) });
    expect(res.source).toBe('external');
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toMatch(/no MANIFEST\.json/);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^WARN /);
    expect(fs.existsSync(path.join(dir, 'MANIFEST.json'))).toBe(false); // not auto-migrated
    // a valid synthetic dataset carries no warnings
    const ok = tmp('no-warn');
    const seeded = await ensureDataset(ok, { ...quiet, generate: SMALL });
    expect(seeded.warnings).toEqual([]);
  });
});

describe('seed lock (ADR-0017)', () => {
  it('lets exactly one of several concurrent replicas generate; the rest wait and reuse the manifest', async () => {
    const dir = tmp('race');
    const results = await Promise.all(
      [0, 1, 2, 3].map(() => ensureDataset(dir, { ...quiet, generate: SMALL, lock: { pollMs: 20 } })),
    );
    expect(results.filter((r) => r.seeded)).toHaveLength(1);
    expect(results.every((r) => r.source === 'synthetic' && r.manifest !== null)).toBe(true);
    expect(hasParquetDataset(dir)).toBe(true);
    expect(fs.existsSync(path.join(dir, '.seed.lock'))).toBe(false);
  });

  it('recovers a stale lock held by a dead pid and times out on a live one (our own nonce)', async () => {
    const dir = tmp('stale');
    fs.mkdirSync(dir, { recursive: true });
    const lock = path.join(dir, '.seed.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), startedAt: Date.now() }));
    const acquired = await acquireSeedLock(dir, () => false, { pollMs: 10 });
    expect(acquired).not.toBeNull();
    acquired!.release();

    // A genuinely live owner is a lock written by THIS incarnation (same pid AND our process nonce): hold a real one.
    const live = await acquireSeedLock(dir, () => false, { pollMs: 10 });
    expect(live).not.toBeNull();
    await expect(acquireSeedLock(dir, () => false, { pollMs: 10, waitTimeoutMs: 150 })).rejects.toThrow(/Timed out/);
    // a lock whose heartbeat stopped (ancient mtime) is stale even if its owner looks alive
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(lock, old, old);
    const recovered = await acquireSeedLock(dir, () => false, { pollMs: 10, staleMs: 60_000 });
    expect(recovered).not.toBeNull();
    live!.release(); // the displaced owner must NOT delete the lock that now belongs to someone else
    expect(fs.existsSync(lock)).toBe(true);
    recovered!.release();
    expect(fs.existsSync(lock)).toBe(false);

    // another host: only the heartbeat (mtime) can judge it
    fs.writeFileSync(lock, JSON.stringify({ pid: 1, host: 'some-other-host', startedAt: Date.now(), nonce: 'x', token: 't' }));
    await expect(acquireSeedLock(dir, () => false, { pollMs: 10, waitTimeoutMs: 100 })).rejects.toThrow(/Timed out/);
    fs.utimesSync(lock, old, old);
    const crossHost = await acquireSeedLock(dir, () => false, { pollMs: 10, staleMs: 60_000 });
    expect(crossHost).not.toBeNull();
    crossHost!.release();
  });

  it('a lock left by a previous incarnation with the SAME pid and host but another nonce is stale immediately (docker restart)', async () => {
    // Inside Docker the entrypoint is pid 1 and the hostname survives `docker restart`: pid + host cannot tell
    // the dead incarnation from us. Before the nonce, this lock looked live for the whole 10 minute staleMs.
    const dir = tmp('same-pid');
    fs.mkdirSync(dir, { recursive: true });
    const lock = path.join(dir, '.seed.lock');
    fs.writeFileSync(
      lock,
      JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: Date.now(), nonce: 'previous-incarnation', token: 'old' }),
    );
    const t0 = Date.now();
    const acquired = await acquireSeedLock(dir, () => false, { pollMs: 10 });
    expect(acquired).not.toBeNull();
    expect(Date.now() - t0).toBeLessThan(2_000);
    acquired!.release();
    // a legacy lock (no nonce at all) with our pid cannot be ours either
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: Date.now() }));
    const legacy = await acquireSeedLock(dir, () => false, { pollMs: 10 });
    expect(legacy).not.toBeNull();
    legacy!.release();

    // end to end: boot recovers instead of crash-looping behind its predecessor's lock
    const boot = tmp('same-pid-boot');
    fs.mkdirSync(boot, { recursive: true });
    fs.writeFileSync(
      path.join(boot, '.seed.lock'),
      JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: Date.now(), nonce: 'previous-incarnation', token: 'old' }),
    );
    const res = await ensureDataset(boot, { ...quiet, generate: SMALL, lock: { pollMs: 10, waitTimeoutMs: 5_000 } });
    expect(res.seeded).toBe(true);
  });

  it('heartbeats the lock while held so a long seed is never stolen, and a displaced owner never deletes the new lock', async () => {
    const dir = tmp('heartbeat');
    const lock = path.join(dir, '.seed.lock');
    const owner = await acquireSeedLock(dir, () => false, { staleMs: 200, heartbeatMs: 30, pollMs: 10 });
    expect(owner).not.toBeNull();
    // 5x the staleness window: without the heartbeat this lock would have been abandoned after 200ms
    await expect(
      acquireSeedLock(dir, () => false, { staleMs: 200, heartbeatMs: 30, pollMs: 10, waitTimeoutMs: 1_000 }),
    ).rejects.toThrow(/Timed out/);
    expect(fs.existsSync(lock)).toBe(true);
    owner!.release();
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('many waiters racing for one stale lock: exactly one wins at a time (mutual exclusion)', async () => {
    const dir = tmp('stale-race');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.seed.lock'),
      JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: Date.now(), nonce: 'dead-incarnation', token: 'old' }),
    );
    let inside = 0;
    let maxInside = 0;
    let completed = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        const lock = await acquireSeedLock(dir, () => false, { pollMs: 5, waitTimeoutMs: 10_000 });
        inside += 1;
        maxInside = Math.max(maxInside, inside);
        await new Promise((r) => setTimeout(r, 15));
        inside -= 1;
        completed += 1;
        lock!.release();
      }),
    );
    expect(completed).toBe(8);
    expect(maxInside).toBe(1);
    expect(fs.readdirSync(dir).filter((e) => e.startsWith('.seed.lock'))).toEqual([]);
  });

  it('an interrupted seed (marker present) is recovered without FORCE_RESEED', async () => {
    const dir = tmp('interrupted');
    await writeDatasetToParquet(dir, SMALL);
    fs.rmSync(path.join(dir, 'MANIFEST.json'));
    fs.rmSync(path.join(dir, 'events.parquet'));
    fs.writeFileSync(path.join(dir, '.seed-in-progress'), '1\n');
    fs.mkdirSync(path.join(dir, '.seed-99999-dead'));
    expect(inspectDataset(dir).state).toBe('interrupted');
    const res = await ensureDataset(dir, { ...quiet, generate: SMALL });
    expect(res.seeded).toBe(true);
    expect(fs.readdirSync(dir).filter((e) => e.startsWith('.'))).toEqual([]);
    expect(hasParquetDataset(dir)).toBe(true);
  });
});

/** Child processes run under plain node + tsx (no vitest alias): map `@fulcrum/core` to source via tsconfig paths. */
const childEnv = { ...process.env, TSX_TSCONFIG_PATH: path.join(repoRoot, 'packages/engine/tsconfig.test.json') };

describe('kill during seed: real child process (ADR-0017)', () => {
  function startChild(dir: string) {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(here, 'fixtures/seed-child.ts'), dir], {
      cwd: repoRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.on('exit', (code, signal) => resolve({ code, signal })),
    );
    return { child, exited, output: () => out };
  }

  async function waitForTempDir(dir: string, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(dir) && fs.readdirSync(dir).some((e) => e.startsWith('.seed-') && e !== '.seed-in-progress')) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('seed temp dir never appeared');
  }

  it('SIGTERM mid-seed aborts cleanly: no torn files, no manifest, no lock, no temp dir; next boot succeeds', async () => {
    const dir = tmp('sigterm');
    const { child, exited, output } = startChild(dir);
    await waitForTempDir(dir);
    child.kill('SIGTERM');
    const { code } = await exited;
    expect(code).toBe(0);
    expect(output()).toContain('CHILD_ERROR:SeedAbortedError');
    expect(fs.readdirSync(dir)).toEqual([]);

    const res = await ensureDataset(dir, { ...quiet, generate: SMALL });
    expect(res.seeded).toBe(true);
    expect(hasParquetDataset(dir)).toBe(true);
  }, 90_000);

  it('SIGKILL mid-seed (no handler possible) leaves debris that the next boot recovers from', async () => {
    const dir = tmp('sigkill');
    const { child, exited } = startChild(dir);
    await waitForTempDir(dir);
    child.kill('SIGKILL');
    await exited;
    const left = fs.readdirSync(dir);
    expect(left.some((e) => e.startsWith('.seed-'))).toBe(true);
    for (const f of DATASET_FILES) expect(left).not.toContain(f); // nothing torn is visible at the final paths
    expect(hasParquetDataset(dir)).toBe(false);

    // The dead owner's lock (same host, dead pid) is stale and the leftover temp dir is swept.
    const res = await ensureDataset(dir, { ...quiet, generate: SMALL, lock: { pollMs: 20 } });
    expect(res.seeded).toBe(true);
    expect(fs.readdirSync(dir).filter((e) => e.startsWith('.'))).toEqual([]);
    expect(hasParquetDataset(dir)).toBe(true);
  }, 90_000);
});

describe('seed lock across real processes (ADR-0017 amendment)', () => {
  function run(script: string, args: string[]) {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(here, 'fixtures', script), ...args], {
      cwd: repoRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    return { child, exited, output: () => out };
  }

  it('N real processes booting against one empty data dir seed exactly once', async () => {
    const dir = tmp('proc-race');
    const kids = Array.from({ length: 4 }, () => run('race-child.ts', [dir, '8']));
    const codes = await Promise.all(kids.map((k) => k.exited));
    expect(codes).toEqual([0, 0, 0, 0]);
    const outputs = kids.map((k) => k.output());
    expect(outputs.filter((o) => o.includes('seeded=true'))).toHaveLength(1);
    expect(outputs.filter((o) => o.includes('seeded=false'))).toHaveLength(3);
    expect(hasParquetDataset(dir)).toBe(true);
    expect(fs.readdirSync(dir).filter((e) => e.startsWith('.'))).toEqual([]);
  }, 120_000);

  it('N real processes racing for a lock left by a dead incarnation: still exactly one seeder', async () => {
    const dir = tmp('proc-race-stale');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.seed.lock'),
      JSON.stringify({ pid: 2 ** 22 + 4242, host: os.hostname(), startedAt: Date.now(), nonce: 'gone', token: 'gone' }),
    );
    const kids = Array.from({ length: 4 }, () => run('race-child.ts', [dir, '8']));
    expect(await Promise.all(kids.map((k) => k.exited))).toEqual([0, 0, 0, 0]);
    expect(kids.filter((k) => k.output().includes('seeded=true'))).toHaveLength(1);
    expect(hasParquetDataset(dir)).toBe(true);
  }, 120_000);

  it('never steals from a live foreign owner whose heartbeat is fresh; steals once it is killed', async () => {
    const dir = tmp('proc-live');
    const holder = run('lock-holder-child.ts', [dir]);
    const deadline = Date.now() + 30_000;
    while (!holder.output().includes('LOCK_HELD') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(holder.output()).toContain('LOCK_HELD');
    // staleMs is 400ms in the holder; 1.5s of waiting proves the HEARTBEAT, not luck, kept it ours
    await expect(acquireSeedLock(dir, () => false, { staleMs: 400, pollMs: 20, waitTimeoutMs: 1_500 })).rejects.toThrow(/Timed out/);
    holder.child.kill('SIGKILL');
    await holder.exited;
    const lock = await acquireSeedLock(dir, () => false, { staleMs: 400, pollMs: 20, waitTimeoutMs: 5_000 });
    expect(lock).not.toBeNull();
    lock!.release();
  }, 60_000);
});

describe('runner boot hygiene (ADR-0017)', () => {
  it('closes the DuckDB instance when create() fails (corrupt Parquet) and surfaces the error', async () => {
    const dir = tmp('corrupt');
    await writeDatasetToParquet(dir, SMALL);
    fs.writeFileSync(path.join(dir, 'stints.parquet'), '');
    const closeSpy = vi.spyOn(DuckDBInstance.prototype, 'closeSync');
    try {
      await expect(FulcrumQueryRunner.create(dir, { cacheSize: 0 })).rejects.toThrow();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      closeSpy.mockRestore();
    }
    // A fresh runner on a valid dir still works, proving the failed attempt left no global state behind.
    const ok = tmp('ok');
    await writeDatasetToParquet(ok, SMALL);
    const runner = await FulcrumQueryRunner.create(ok, { cacheSize: 0 });
    expect(await runner.ping()).toBe(true);
    runner.close();
  });
});
