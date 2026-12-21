import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSportPlugin } from '@fulcrum/core';
import { ADAPTERS } from './index.js';
import { buildDataset } from './pipeline.js';
import { writeIngestedDataset } from './writer.js';

const USAGE = `Usage: pnpm ingest <adapter> <source-dir> [--out DATA_DIR] [--force]
Adapters: ${[...ADAPTERS.values()].map((a) => `${a.name} (${a.description})`).join('; ')}`;

async function main(argv: string[]): Promise<number> {
  const positional: string[] = [];
  let out: string | undefined;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--force') force = true;
    else if (arg === '--out') {
      out = argv[++i];
      if (!out) throw new Error(`--out needs a directory\n${USAGE}`);
    } else if (arg === '--help') {
      console.info(USAGE);
      return 0;
    } else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}\n${USAGE}`);
    else positional.push(arg);
  }
  const [name, source, ...rest] = positional;
  const adapter = ADAPTERS.get(name ?? '');
  if (!adapter || !source || rest.length > 0) throw new Error(USAGE);

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const base = process.env['INIT_CWD'] ?? process.cwd();
  const env = process.env['DATA_DIR']?.trim() || undefined;
  const dataDir = out ? path.resolve(base, out) : env ? path.resolve(base, env) : path.join(repoRoot, 'data');

  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => controller.abort());

  const dataset = await buildDataset(adapter, path.resolve(base, source), getSportPlugin(adapter.sport));
  const { manifest, warnings } = await writeIngestedDataset(dataDir, dataset, { force, signal: controller.signal });
  for (const w of warnings) console.warn(`WARN ${w}`);
  console.info(
    `Ingested ${manifest.games} game(s), ${manifest.counts.stints} stints, ${manifest.counts.events} shots into ${dataDir}.\n` +
      'A running server keeps the old data in memory: restart it to serve this dataset.',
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
