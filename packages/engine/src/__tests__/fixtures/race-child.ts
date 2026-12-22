/**
 * Child process used by integrity.test.ts to race several REAL processes for one data dir.
 * Prints `CHILD_RESULT seeded=<bool>` once `ensureDataset` returns, or `CHILD_ERROR:<name>`.
 */
import { ensureDataset } from '../../bootstrap.js';

const dataDir = process.argv[2] as string;
const games = Number(process.argv[3] ?? 8);

ensureDataset(dataDir, { generate: { games, seed: 7 }, lock: { pollMs: 20 }, log: () => undefined, warn: () => undefined }).then(
  (res) => {
    process.stdout.write(`CHILD_RESULT seeded=${res.seeded}\n`);
    process.exit(0);
  },
  (err: unknown) => {
    process.stdout.write(`CHILD_ERROR:${err instanceof Error ? `${err.name}:${err.message}` : String(err)}\n`);
    process.exit(1);
  },
);
