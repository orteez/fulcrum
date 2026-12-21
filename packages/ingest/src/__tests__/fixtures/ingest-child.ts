/**
 * Child of ingest.test.ts: ingests the mini-league into argv[2] and freezes at phase argv[3] so the
 * parent can SIGKILL it at an exact point.
 */
import { fileURLToPath } from 'node:url';
import { NBAPlugin } from '@fulcrum/core';
import { buildDataset } from '../../pipeline.js';
import { nbaCsvAdapter } from '../../adapters/nba-csv.js';
import { writeIngestedDataset } from '../../writer.js';

const [dataDir, stopAt] = [process.argv[2]!, process.argv[3]!];
const source = fileURLToPath(new URL('../../../fixtures/mini-league', import.meta.url));

const dataset = await buildDataset(nbaCsvAdapter, source, NBAPlugin);
await writeIngestedDataset(dataDir, dataset, {
  force: true,
  onPhase: (phase) => {
    if (phase !== stopAt) return;
    process.stdout.write('AT_PHASE\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
  },
});
