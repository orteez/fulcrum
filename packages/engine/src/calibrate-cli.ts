import path from 'node:path';
import { calibrateDataset } from './calibration.js';

const USAGE = 'Usage: pnpm calibrate <data-dir>';

async function main(argv: string[]): Promise<number> {
  const [dir, ...rest] = argv;
  if (dir === '--help') {
    console.info(USAGE);
    return 0;
  }
  if (!dir || dir.startsWith('--') || rest.length > 0) throw new Error(USAGE);
  const dataDir = path.resolve(process.env['INIT_CWD'] ?? process.cwd(), dir);
  const c = await calibrateDataset(dataDir);
  console.info(
    `Measured on ${c.games} games, ${c.stints} stints, ${c.possessions} possessions (${c.sport}):\n` +
      Object.entries(c.sigmas)
        .map(([name, value]) => `  ${name.padEnd(10)} ${value.toFixed(2)}`)
        .join('\n') +
      `\nWrote CALIBRATION.json in ${dataDir}. A running server keeps the old constants: restart it.`,
  );
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
