/**
 * Child process used by integrity.test.ts: seeds `argv[2]` (small dataset) with SIGTERM/SIGINT wired to an
 * AbortController exactly like the API entrypoint, and prints markers the parent synchronises on.
 */
import { ensureDataset } from '../../bootstrap.js';

const dataDir = process.argv[2] as string;
const controller = new AbortController();
process.on('SIGTERM', () => controller.abort());
process.on('SIGINT', () => controller.abort());

process.stdout.write('CHILD_STARTED\n');
ensureDataset(dataDir, { signal: controller.signal, generate: { games: 60, seed: 7 }, log: () => undefined }).then(
  () => {
    process.stdout.write('CHILD_SEEDED\n');
    process.exit(0);
  },
  (err: unknown) => {
    process.stdout.write(`${err instanceof Error ? `CHILD_ERROR:${err.name}` : 'CHILD_ERROR'}\n`);
    process.exit(err instanceof Error && err.name === 'SeedAbortedError' ? 0 : 1);
  },
);
