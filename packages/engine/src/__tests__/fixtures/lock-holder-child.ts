/**
 * Child process used by integrity.test.ts: acquires the seed lock (with a fast heartbeat), prints
 * `LOCK_HELD`, and keeps it until killed. Lets the parent test staleness against a REAL live foreign pid.
 */
import { acquireSeedLock } from '../../dataset.js';

const dataDir = process.argv[2] as string;
const lock = await acquireSeedLock(dataDir, () => false, { heartbeatMs: 30, staleMs: 400 });
process.stdout.write(lock ? 'LOCK_HELD\n' : 'LOCK_NULL\n');
setInterval(() => undefined, 1_000);
