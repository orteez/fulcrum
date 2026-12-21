import path from 'node:path';
import { createServer } from './app.js';
import { readEdgeEnv } from './config.js';

async function start() {
  const port = Number(process.env['PORT'] ?? 3001);
  const host = process.env['HOST'] ?? '0.0.0.0';
  const defaultDataDir = path.resolve(process.cwd(), '../../data');
  const dataDir = process.env['DATA_DIR'] ? path.resolve(process.env['DATA_DIR']) : defaultDataDir;
  const staticDir = process.env['STATIC_DIR'] ? path.resolve(process.env['STATIC_DIR']) : undefined;

  const { app } = await createServer({
    dataDir,
    staticDir,
    autoSeed: true,
    llmApiKey: process.env['LLM_API_KEY']?.trim() || undefined,
    llmBaseUrl: process.env['LLM_BASE_URL']?.trim() || undefined,
    llmModel: process.env['LLM_MODEL']?.trim() || undefined,
    ...readEdgeEnv(process.env),
  });

  const shutdown = async (signal: string) => {
    console.info(`Received ${signal}, shutting down Fulcrum API...`);
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port, host });
  console.info(`Fulcrum API listening on http://${host}:${port} (data: ${dataDir})`);
}

start().catch((err) => {
  console.error('Failed to start Fulcrum API:', err);
  process.exit(1);
});
