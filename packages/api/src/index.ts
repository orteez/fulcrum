import path from 'node:path';
import { parseBooleanEnv } from '@fulcrum/engine';
import { createServer } from './app.js';
import { parsePort, readEdgeEnv } from './config.js';
import { createShutdownController } from './lifecycle.js';

async function start() {
  const port = parsePort(process.env['PORT']);
  const host = process.env['HOST']?.trim() || '0.0.0.0';
  const defaultDataDir = path.resolve(process.cwd(), '../../data');
  const dataDir = process.env['DATA_DIR']?.trim() ? path.resolve(process.env['DATA_DIR'].trim()) : defaultDataDir;
  const staticDir = process.env['STATIC_DIR']?.trim() ? path.resolve(process.env['STATIC_DIR'].trim()) : undefined;

  // Signal handlers are installed BEFORE createServer so a SIGTERM during the (possibly long)
  // first-boot seed aborts it cleanly instead of killing the process mid-write.
  const boot: { promise?: ReturnType<typeof createServer> } = {};
  const lifecycle = createShutdownController({
    // Wait for an in-flight boot (seed) to unwind its temp files/lock before closing and exiting.
    close: async () => {
      const ctx = await boot.promise?.catch(() => undefined);
      await ctx?.app.close();
    },
    exit: (code) => process.exit(code),
    log: (m) => console.info(m),
  });
  process.on('SIGINT', () => void lifecycle.shutdown('SIGINT'));
  process.on('SIGTERM', () => void lifecycle.shutdown('SIGTERM'));

  boot.promise = createServer({
    dataDir,
    staticDir,
    autoSeed: parseBooleanEnv('AUTO_SEED', process.env['AUTO_SEED']),
    forceReseed: parseBooleanEnv('FORCE_RESEED', process.env['FORCE_RESEED']),
    signal: lifecycle.signal,
    llmApiKey: process.env['LLM_API_KEY']?.trim() || undefined,
    llmBaseUrl: process.env['LLM_BASE_URL']?.trim() || undefined,
    llmModel: process.env['LLM_MODEL']?.trim() || undefined,
    ...readEdgeEnv(process.env),
  });
  const { app } = await boot.promise;
  if (lifecycle.isShuttingDown) return; // shutdown raced the boot; close() will run via the handler

  await app.listen({ port, host });
  console.info(`Fulcrum API listening on http://${host}:${port} (data: ${dataDir})`);
}

start().catch((err) => {
  if (err instanceof Error && err.name === 'SeedAbortedError') {
    console.info('Startup aborted by shutdown signal; seed temp files cleaned up.');
    process.exit(0);
  }
  console.error('Failed to start Fulcrum API:', err);
  process.exit(1);
});
