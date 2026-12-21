import path from 'node:path';
import { writeDatasetToParquet } from './generator.js';

async function main() {
  const defaultDir = path.resolve(process.cwd(), '../../data');
  const dataDir = process.env['DATA_DIR'] ? path.resolve(process.env['DATA_DIR']) : defaultDir;
  const start = performance.now();
  const res = await writeDatasetToParquet(dataDir);
  const elapsed = ((performance.now() - start) / 1000).toFixed(2);
  console.info(`Seeded Parquet dataset in ${res.dataDir} (${elapsed}s):`);
  console.info(`  teams:   ${res.teamsCount} rows (${res.files['teams.parquet'] ?? 0} bytes)`);
  console.info(`  players: ${res.playersCount} rows (${res.files['players.parquet'] ?? 0} bytes)`);
  console.info(`  stints:  ${res.stintsCount} rows (${res.files['stints.parquet'] ?? 0} bytes)`);
  console.info(`  events:  ${res.eventsCount} rows (${res.files['events.parquet'] ?? 0} bytes)`);
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
