import {
  DatasetError,
  acquireSeedLock,
  cleanStaleSeedTempDirs,
  inspectDataset,
  removeDatasetFiles,
  type DatasetInspection,
  type DatasetManifest,
  type DatasetSource,
  type SeedLockOptions,
} from './dataset.js';
import { writeDatasetToParquet, type GenerateOptions } from './generator.js';

export interface EnsureDatasetOptions {
  /**
   * `false` never seeds (a missing dataset is a startup error). `undefined`/`true`: seed ONLY when the
   * directory is empty/missing or holds an interrupted seed of ours; a non-empty directory is never
   * overwritten without `forceReseed`.
   */
  autoSeed?: boolean;
  /** Wipe dataset files + manifest and regenerate (env FORCE_RESEED=1). */
  forceReseed?: boolean;
  signal?: AbortSignal;
  lock?: SeedLockOptions;
  generate?: GenerateOptions;
  log?: (message: string) => void;
  /** Receives operator-facing warnings (logged once per `ensureDataset` call). Defaults to `console.warn`. */
  warn?: (message: string) => void;
}

export interface EnsureDatasetResult {
  source: DatasetSource;
  manifest: DatasetManifest | null;
  /** True when this call generated the data (false for pre-existing or another replica's seed). */
  seeded: boolean;
  /** Operator-facing caveats about the served dataset (e.g. an external dataset without a manifest). */
  warnings: string[];
}

export const EXTERNAL_DATASET_WARNING =
  'External dataset has no MANIFEST.json: it is trusted by Parquet file magic only (no size/checksum/schema-version ' +
  'verification). Add a manifest with source "external" to enable integrity checks; it is never auto-migrated.';

/** Parses a boolean env flag; unset/blank -> undefined, malformed -> startup error. */
export function parseBooleanEnv(name: string, raw: string | undefined): boolean | undefined {
  const value = raw?.trim().toLowerCase() || undefined;
  if (value === undefined) return undefined;
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new Error(`Invalid ${name} "${raw}"; expected 1/0/true/false`);
}

function usable(i: DatasetInspection): EnsureDatasetResult | undefined {
  if (i.state === 'valid') {
    return { source: i.manifest?.source ?? 'synthetic', manifest: i.manifest, seeded: false, warnings: [] };
  }
  if (i.state === 'external') {
    return { source: 'external', manifest: null, seeded: false, warnings: [EXTERNAL_DATASET_WARNING] };
  }
  return undefined;
}

/**
 * Guarantees `dataDir` holds a servable dataset, seeding it exactly once across replicas
 * (exclusive lock + manifest wait) when policy allows. See ADR-0017.
 */
export async function ensureDataset(
  dataDir: string,
  options: EnsureDatasetOptions = {},
): Promise<EnsureDatasetResult> {
  const log = options.log ?? ((m: string) => console.info(m));
  const warn = options.warn ?? ((m: string) => console.warn(m));
  const { autoSeed, forceReseed = false } = options;

  const initial = inspectDataset(dataDir);
  const ready = forceReseed ? undefined : usable(initial);
  if (ready) {
    if (ready.source === 'external') {
      log(`Serving external dataset in ${dataDir} (no MANIFEST.json; it will never be overwritten without FORCE_RESEED=1).`);
      for (const w of ready.warnings) warn(`WARN ${w}`);
    }
    return ready;
  }

  if (!forceReseed) {
    if (initial.state === 'version-mismatch') {
      throw new DatasetError(
        `${initial.reason}. Refusing to serve it. Re-seed explicitly (FORCE_RESEED=1 or \`pnpm seed\` after deleting ${dataDir}) or run a matching build.`,
      );
    }
    if (initial.state === 'invalid') {
      throw new DatasetError(
        `Dataset in ${dataDir} is unusable: ${initial.reason}. Not overwriting a non-empty directory automatically; ` +
          `fix it or set FORCE_RESEED=1 to wipe the dataset files and regenerate synthetic data.`,
      );
    }
    if (autoSeed === false) {
      throw new DatasetError(`Parquet dataset missing in ${dataDir} and AUTO_SEED is disabled`);
    }
  }

  const lock = await acquireSeedLock(
    dataDir,
    () => {
      if (forceReseed) return false;
      return usable(inspectDataset(dataDir)) !== undefined;
    },
    { ...options.lock, signal: options.signal },
  );

  if (!lock) {
    // Another replica seeded while we waited.
    const done = usable(inspectDataset(dataDir)) as EnsureDatasetResult;
    log(`Dataset in ${dataDir} was seeded by another process; using it.`);
    for (const w of done.warnings) warn(`WARN ${w}`);
    return done;
  }

  try {
    // Re-inspect under the lock (state may have changed between our first look and the acquire).
    const locked = inspectDataset(dataDir);
    if (forceReseed || locked.state === 'interrupted') {
      log(
        forceReseed
          ? `FORCE_RESEED=1: wiping dataset files in ${dataDir} and regenerating.`
          : `Recovering interrupted seed in ${dataDir}.`,
      );
      removeDatasetFiles(dataDir);
    }
    const removed = cleanStaleSeedTempDirs(dataDir);
    if (removed > 0) log(`Removed ${removed} stale .seed-* temp dir(s) from ${dataDir}.`);

    log(
      `SYNTHETIC DATA: generating the default deterministic NBA dataset in ${dataDir}. ` +
        'This is generated data, not real play-by-play; use `pnpm seed` as an init step in production.',
    );
    const res = await writeDatasetToParquet(dataDir, { ...options.generate, signal: options.signal });
    return { source: 'synthetic', manifest: res.manifest, seeded: true, warnings: [] };
  } finally {
    lock.release();
  }
}
