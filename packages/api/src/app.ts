import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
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
  type QueryAST,
} from '@fulcrum/core';
import {
  FulcrumQueryRunner,
  hasParquetDataset,
  writeDatasetToParquet,
} from '@fulcrum/engine';
import { NBA_PRESET_QUERIES } from './presets.js';
import { DEFAULT_BODY_LIMIT_BYTES, parseCorsOrigins, resolveLogLevel } from './config.js';
import { BadRequestError, classifyError } from './errors.js';
import { FixedWindowRateLimiter } from './rate-limit.js';

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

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
  /** pino level; unset -> `info` (or `silent` under test runners). Env: LOG_LEVEL. */
  logLevel?: string;
  /** Comma-separated CORS origin allowlist; unset/blank/`*` -> permissive. Env: CORS_ORIGINS. */
  corsOrigins?: string | readonly string[];
  /** Max requests per client IP per minute on /api/* (except /api/health); 0/unset disables. Env: RATE_LIMIT_PER_MIN. */
  rateLimitPerMin?: number;
  /** Max request body size in bytes (default 256 KiB); larger bodies get HTTP 413. Env: BODY_LIMIT_BYTES. */
  bodyLimitBytes?: number;
  /** Destination for log lines (tests); defaults to stdout. */
  logStream?: Writable;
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
  const knownPlayerIds = new Set(runner.players.map((p) => p.id));

  const logLevel = resolveLogLevel(options.logLevel);
  const corsOrigins = parseCorsOrigins(options.corsOrigins);
  const rateLimitPerMin = options.rateLimitPerMin && options.rateLimitPerMin > 0 ? options.rateLimitPerMin : 0;
  const bodyLimit = options.bodyLimitBytes && options.bodyLimitBytes > 0 ? options.bodyLimitBytes : DEFAULT_BODY_LIMIT_BYTES;

  const app = Fastify({
    logger: options.logStream ? { level: logLevel, stream: options.logStream } : { level: logLevel },
    bodyLimit,
    // Honor a sane caller-supplied correlation id; otherwise mint one.
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
    },
  });

  // Registered first so every response (including 429/413/500) carries the id.
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  if (rateLimitPerMin > 0) {
    const limiter = new FixedWindowRateLimiter(rateLimitPerMin);
    app.addHook('onRequest', async (req, reply) => {
      const pathname = req.raw.url?.split('?', 1)[0] ?? '';
      if (!pathname.startsWith('/api/') || pathname === '/api/health') return;
      const decision = limiter.check(req.ip);
      if (!decision.allowed) {
        return reply
          .header('retry-after', String(decision.retryAfterSec))
          .status(429)
          .send({ error: 'Too many requests' });
      }
    });
  }

  app.setErrorHandler((err, req, reply) => {
    const http = classifyError(err);
    if (http.isServerFault) {
      // Full detail goes to the log only; the client gets a generic message + request id.
      req.log.error({ err }, 'unhandled request error');
      return reply.status(http.statusCode).send({ ...http.body, requestId: req.id });
    }
    req.log.info({ statusCode: http.statusCode, detail: http.body.error }, 'client error');
    return reply.status(http.statusCode).send(http.body);
  });

  await app.register(cors, { origin: corsOrigins ?? true });

  const resolvePlugin = (sportId: string) => {
    try {
      return getSportPlugin(sportId);
    } catch (err) {
      throw new BadRequestError(err instanceof Error ? err.message : 'Unknown sport plugin');
    }
  };

  /** Rejects ASTs the engine cannot serve for client-correctable reasons, before touching DuckDB. */
  const assertQueryable = (ast: QueryAST): QueryAST => {
    resolvePlugin(ast.sport);
    if (!knownPlayerIds.has(ast.subjectPlayerId)) {
      throw new BadRequestError(`Unknown subjectPlayerId "${ast.subjectPlayerId}"`);
    }
    return ast;
  };

  const parseAstBody = (body: unknown): QueryAST => {
    const parsed = QueryASTSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestError('Invalid QueryAST payload', parsed.error.issues);
    return assertQueryable(parsed.data);
  };

  const parseAstParam = (raw: string | undefined): QueryAST => {
    const decoded = decodeAstFromUrlParam(raw);
    if (!decoded) throw new BadRequestError('Missing or invalid URL-encoded "ast" query parameter');
    return assertQueryable(decoded);
  };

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

  app.get('/api/meta', async (req) => {
    const query = req.query as { sport?: string };
    const plugin = resolvePlugin(query.sport ?? 'nba');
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
  });

  const runNlCompile = async (query: string, sport: string) => {
    const start = performance.now();
    const plugin = resolvePlugin(sport);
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

  app.post('/api/nl-to-ast', async (req) => {
    const parsed = NlRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new BadRequestError('Invalid NL query payload', parsed.error.issues);
    }
    return runNlCompile(parsed.data.query, parsed.data.sport);
  });

  app.get('/api/nl-to-ast', async (req) => {
    const q = req.query as { q?: string; sport?: string };
    const parsed = NlRequestSchema.safeParse({ query: q.q, sport: q.sport ?? 'nba' });
    if (!parsed.success) {
      throw new BadRequestError('Missing or invalid "q" query parameter', parsed.error.issues);
    }
    return runNlCompile(parsed.data.query, parsed.data.sport);
  });

  app.post('/api/query', async (req) => runner.executeQuery(parseAstBody(req.body)));

  app.get('/api/query', async (req) => {
    const query = req.query as { ast?: string };
    return runner.executeQuery(parseAstParam(query.ast));
  });

  app.post('/api/chemistry', async (req) => runner.executeChemistryQuery(parseAstBody(req.body)));

  app.get('/api/chemistry', async (req) => {
    const query = req.query as { ast?: string };
    return runner.executeChemistryQuery(parseAstParam(query.ast));
  });

  app.post('/api/ribbons', async (req) => {
    const body = req.body;
    const isObj = body !== null && typeof body === 'object';
    const rawAst = isObj && 'ast' in body ? (body as { ast?: unknown }).ast : body;
    const gameId =
      isObj && typeof (body as { gameId?: unknown }).gameId === 'string'
        ? (body as { gameId: string }).gameId
        : undefined;
    return runner.executeRibbonQuery(parseAstBody(rawAst), gameId);
  });

  app.get('/api/ribbons', async (req) => {
    const query = req.query as { ast?: string; gameId?: string };
    return runner.executeRibbonQuery(parseAstParam(query.ast), query.gameId);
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
