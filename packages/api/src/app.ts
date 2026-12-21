import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import {
  compileNaturalLanguageToAst,
  compileNaturalLanguageWithLlm,
  decodeAstFromUrlParam,
  getSportPlugin,
  QueryASTSchema,
  type MetaResponse,
} from '@fulcrum/core';
import {
  FulcrumQueryRunner,
  hasParquetDataset,
  writeDatasetToParquet,
} from '@fulcrum/engine';
import { NBA_PRESET_QUERIES } from './presets.js';

const NlRequestSchema = z.object({
  query: z.string().min(1).max(300),
  sport: z.string().default('nba'),
});

export interface CreateServerOptions {
  dataDir: string;
  staticDir?: string;
  autoSeed?: boolean;
  llmApiKey?: string;
  llmBaseUrl?: string;
  llmModel?: string;
}

export interface FulcrumServerContext {
  app: FastifyInstance;
  runner: FulcrumQueryRunner;
}

export async function createServer(options: CreateServerOptions): Promise<FulcrumServerContext> {
  const { dataDir, staticDir, autoSeed = true } = options;
  const llmApiKey = options.llmApiKey?.trim() || undefined;
  const llmBaseUrl = options.llmBaseUrl?.trim() || undefined;
  const llmModel = options.llmModel?.trim() || undefined;

  if (!hasParquetDataset(dataDir)) {
    if (!autoSeed) {
      throw new Error(`Parquet dataset missing in ${dataDir} and autoSeed=false`);
    }
    console.info(`No Parquet files found in ${dataDir}; generating default NBA dataset...`);
    await writeDatasetToParquet(dataDir);
  }

  const runner = await FulcrumQueryRunner.create(dataDir);
  const bootedAt = Date.now();
  const app = Fastify({ logger: false });

  await app.register(cors, { origin: true });

  app.get('/api/health', async () => {
    return {
      status: 'ok',
      engine: 'duckdb-parquet',
      uptimeSec: Math.round((Date.now() - bootedAt) / 1000),
      dataset: runner.stats,
      llmCompilerEnabled: Boolean(llmApiKey),
      cache: runner.cacheStats(),
    };
  });

  app.get('/api/meta', async (req, reply) => {
    const query = req.query as { sport?: string };
    const sportId = query.sport ?? 'nba';
    try {
      const plugin = getSportPlugin(sportId);
      const response: MetaResponse = {
        sport: {
          id: plugin.id,
          name: plugin.name,
          shortName: plugin.shortName,
          teamSize: plugin.teamSize,
          periodLabel: plugin.periodLabel,
          surface: plugin.surface,
          zones: plugin.zones,
          contextFlags: plugin.contextFlags,
          metrics: plugin.metrics,
        },
        teams: runner.teams,
        players: runner.players,
        presets: [...NBA_PRESET_QUERIES],
        dataset: runner.stats,
      };
      return response;
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Unknown sport plugin',
      });
    }
  });

  const runNlCompile = async (query: string, sport: string) => {
    const start = performance.now();
    const plugin = getSportPlugin(sport);
    const result = llmApiKey
      ? await compileNaturalLanguageWithLlm(query, runner.players, plugin, {
          apiKey: llmApiKey,
          baseUrl: llmBaseUrl,
          model: llmModel,
        })
      : compileNaturalLanguageToAst(query, runner.players, plugin);
    return {
      ...result,
      compileTimeMs: Number((performance.now() - start).toFixed(2)),
    };
  };

  app.post('/api/nl-to-ast', async (req, reply) => {
    const parsed = NlRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Invalid NL query payload',
        issues: parsed.error.issues,
      });
    }
    try {
      return await runNlCompile(parsed.data.query, parsed.data.sport);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to compile NL query',
      });
    }
  });

  app.get('/api/nl-to-ast', async (req, reply) => {
    const q = req.query as { q?: string; sport?: string };
    const parsed = NlRequestSchema.safeParse({ query: q.q, sport: q.sport ?? 'nba' });
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Missing or invalid "q" query parameter',
        issues: parsed.error.issues,
      });
    }
    try {
      return await runNlCompile(parsed.data.query, parsed.data.sport);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to compile NL query',
      });
    }
  });

  app.post('/api/query', async (req, reply) => {
    const parsed = QueryASTSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Invalid QueryAST payload',
        issues: parsed.error.issues,
      });
    }
    try {
      const result = await runner.executeQuery(parsed.data);
      return result;
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Query execution failed',
      });
    }
  });

  app.get('/api/query', async (req, reply) => {
    const query = req.query as { ast?: string };
    const decoded = decodeAstFromUrlParam(query.ast);
    if (!decoded) {
      return reply.status(400).send({
        error: 'Missing or invalid URL-encoded "ast" query parameter',
      });
    }
    try {
      const result = await runner.executeQuery(decoded);
      return result;
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Query execution failed',
      });
    }
  });

  app.post('/api/chemistry', async (req, reply) => {
    const parsed = QueryASTSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid QueryAST payload', issues: parsed.error.issues });
    }
    try {
      return await runner.executeChemistryQuery(parsed.data);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Chemistry query failed',
      });
    }
  });

  app.get('/api/chemistry', async (req, reply) => {
    const query = req.query as { ast?: string };
    const decoded = decodeAstFromUrlParam(query.ast);
    if (!decoded) {
      return reply.status(400).send({
        error: 'Missing or invalid URL-encoded "ast" query parameter',
      });
    }
    try {
      return await runner.executeChemistryQuery(decoded);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Chemistry query failed',
      });
    }
  });

  app.post('/api/ribbons', async (req, reply) => {
    const body = req.body;
    const isObj = body !== null && typeof body === 'object';
    const rawAst = isObj && 'ast' in body ? (body as { ast?: unknown }).ast : body;
    const gameId =
      isObj && typeof (body as { gameId?: unknown }).gameId === 'string'
        ? (body as { gameId: string }).gameId
        : undefined;
    const parsed = QueryASTSchema.safeParse(rawAst);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid QueryAST payload', issues: parsed.error.issues });
    }
    try {
      return await runner.executeRibbonQuery(parsed.data, gameId);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Ribbons query failed',
      });
    }
  });

  app.get('/api/ribbons', async (req, reply) => {
    const query = req.query as { ast?: string; gameId?: string };
    const decoded = decodeAstFromUrlParam(query.ast);
    if (!decoded) {
      return reply.status(400).send({
        error: 'Missing or invalid URL-encoded "ast" query parameter',
      });
    }
    try {
      return await runner.executeRibbonQuery(decoded, query.gameId);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Ribbons query failed',
      });
    }
  });

  if (staticDir && fs.existsSync(staticDir)) {
    const resolvedStatic = path.resolve(staticDir);
    await app.register(fastifyStatic, {
      root: resolvedStatic,
      prefix: '/',
      wildcard: false,
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) {
        return reply.status(404).send({ error: 'API route not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  app.addHook('onClose', async () => {
    runner.close();
  });

  return { app, runner };
}
