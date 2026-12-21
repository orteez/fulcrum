import path from 'node:path';
import { ensureDataset, parseBooleanEnv } from './bootstrap.js';

/**
 * `pnpm seed` — the production init step (ADR-0017). Idempotent: a valid dataset is left alone.
 * Pass `--force` (or FORCE_RESEED=1) to wipe dataset files and regenerate.
 */
async function main() {
  const defaultDir = path.resolve(process.cwd(), '../../data');
  const dataDir = process.env['DATA_DIR']?.trim() ? path.resolve(process.env['DATA_DIR'].trim()) : defaultDir;
  const forceReseed = process.argv.includes('--force') || parseBooleanEnv('FORCE_RESEED', process.env['FORCE_RESEED']) === true;
  const start = performance.now();

  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => controller.abort());

  const res = await ensureDataset(dataDir, { forceReseed, signal: controller.signal });
  const elapsed = ((performance.now() - start) / 1000).toFixed(2);
  if (!res.seeded) {
    console.info(`Dataset in ${dataDir} already present (source: ${res.source}); nothing to do. Use --force to regenerate.`);
    return;
  }
  const m = res.manifest;
  console.info(`Seeded Parquet dataset in ${dataDir} (${elapsed}s):`);
  if (m) {
    for (const key of ['teams', 'players', 'stints', 'events'] as const) {
      console.info(`  ${key}:`.padEnd(11) + ` ${m.counts[key]} rows (${m.files[`${key}.parquet`]?.bytes ?? 0} bytes)`);
    }
  }
}

main().catch((err) => {
  if (err instanceof Error && err.name === 'SeedAbortedError') {
    console.error('Seed aborted; temporary files cleaned up.');
    process.exit(130);
  }
  console.error('Seed failed:', err);
  process.exit(1);
});
