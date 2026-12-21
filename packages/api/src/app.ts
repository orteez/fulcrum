import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import {
  collectFilterPlayerIds,
  compileNaturalLanguageToAst,
  compileNaturalLanguageWithLlm,
  decodeAstFromUrlParam,
  DEFAULT_SPORT_ID,
  exceedsJsonDepth,
  findAstContradiction,
  getSportPlugin,
  QueryASTSchema,
  summarizeZodIssues,
  type MetaResponse,
  type QueryAST,
} from '@fulcrum/core';
import { ensureDataset, FulcrumQueryRunner, LruCache, UnknownEntityError } from '@fulcrum/engine';
import { presetsForSport } from './presets.js';
import {
  DEFAULT_BODY_LIMIT_BYTES,
  parseCorsOrigins,
  resolveLogLevel,
  validateLlmBaseUrl,
  type TrustProxySetting,
} from './config.js';
import { BadRequestError, classifyError } from './errors.js';
import { FixedWindowRateLimiter } from './rate-limit.js';

const HEALTH_ROUTE = '/api/health';
const NL_ROUTE = '/api/nl-to-ast';
/** Raw request bodies nested deeper than this are rejected before any schema recursion. */
const MAX_BODY_JSON_DEPTH = 32;
const NL_CACHE_SIZE = 256;

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

const NlRequestSchema = z.object({
  query: z.string().min(1).max(300),
  sport: z.string().default(DEFAULT_SPORT_ID),
});

export interface CreateServerOptions {
  dataDir: string;
  staticDir?: string;
  /**
   * `false`: never seed (missing dataset is a startup error). `undefined`/`true`: seed only when the data
   * dir is empty/missing; a non-empty dir without a valid manifest is never overwritten. Env: AUTO_SEED.
   */
  autoSeed?: boolean;
  /** Wipe dataset files and regenerate synthetic data. Env: FORCE_RESEED=1. */
  forceReseed?: boolean;
  /** Aborts a first-boot seed (SIGTERM/SIGINT) so temp files and the seed lock are cleaned up. */
  signal?: AbortSignal;
  llmApiKey?: string;
  llmBaseUrl?: string;
  llmModel?: string;
  /** pino level; unset -> `info` (or `silent` under test runners). Env: LOG_LEVEL. */
  logLevel?: string;
  /** Comma-separated CORS origin allowlist; unset/blank/`*` -> permissive. Env: CORS_ORIGINS. */
  corsOrigins?: string | readonly string[];
  /** Max requests per client IP per minute on /api/* (except /api/health); 0/unset disables. Env: RATE_LIMIT_PER_MIN. */
  rateLimitPerMin?: number;
  /**
   * Stricter per-IP/min cap for /api/nl-to-ast (it can fan out to a paid LLM). Defaults to a tenth of
   * `rateLimitPerMin` (min 1) when the global limiter is on; 0 with the global limiter off disables it.
   */
  nlRateLimitPerMin?: number;
  /** Fastify `trustProxy` (hop count / CIDR list / boolean). Default false. Env: TRUST_PROXY. */
  trustProxy?: TrustProxySetting;
  /** Include `sqlPreview` in /api/query responses (debug aid; off by default). Env: EXPOSE_SQL_PREVIEW=1. */
  exposeSqlPreview?: boolean;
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
  const { dataDir, staticDir } = options;
  const llmApiKey = options.llmApiKey?.trim() || undefined;
  const llmBaseUrl = options.llmBaseUrl?.trim() ? validateLlmBaseUrl(options.llmBaseUrl) : undefined;
  const llmModel = options.llmModel?.trim() || undefined;

  const dataset = await ensureDataset(dataDir, {
    autoSeed: options.autoSeed,
    forceReseed: options.forceReseed,
    signal: options.signal,
  });

  const runner = await FulcrumQueryRunner.create(dataDir);
  const bootedAt = Date.now();
  const knownPlayerIds = new Set(runner.players.map((p) => p.id));

  const logLevel = resolveLogLevel(options.logLevel);
  const corsOrigins = parseCorsOrigins(options.corsOrigins);
  const rateLimitPerMin = options.rateLimitPerMin && options.rateLimitPerMin > 0 ? options.rateLimitPerMin : 0;
  const nlRateLimitPerMin =
    options.nlRateLimitPerMin !== undefined
      ? options.nlRateLimitPerMin
      : rateLimitPerMin > 0
        ? Math.max(1, Math.floor(rateLimitPerMin / 10))
        : 0;
  const bodyLimit = options.bodyLimitBytes && options.bodyLimitBytes > 0 ? options.bodyLimitBytes : DEFAULT_BODY_LIMIT_BYTES;

  const app = Fastify({
    logger: options.logStream ? { level: logLevel, stream: options.logStream } : { level: logLevel },
    bodyLimit,
    // Fastify accepts a hop count at runtime (proxy-addr) though its typings omit `number`.
    trustProxy: (options.trustProxy ?? false) as boolean | string | string[],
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

  app.setErrorHandler((err, req, reply) => {
    const http = classifyError(err);
    if (http.headers) reply.headers(http.headers);
    if (http.isServerFault) {
      // Full detail goes to the log only; the client gets a generic message + request id.
      req.log.error({ err }, 'unhandled request error');
      return reply.status(http.statusCode).send({ ...http.body, requestId: req.id });
    }
    req.log.info({ statusCode: http.statusCode, detail: http.body.error }, 'client error');
    return reply.status(http.statusCode).send(http.body);
  });

  // Registered BEFORE the limiter hook so 429s (sent from onRequest) still carry CORS headers.
  await app.register(cors, { origin: corsOrigins ?? true });

  // Rate limiting keys on the MATCHED ROUTE (`routeOptions.url`), never the raw request URL, so
  // `//api/query`, `/%61pi/query` or absolute-form request lines cannot dodge a path-prefix check
  // (ADR-0018). Only the exact health route is exempt; unmatched requests are counted too.
  const limiter = rateLimitPerMin > 0 ? new FixedWindowRateLimiter(rateLimitPerMin) : undefined;
  const nlLimiter = nlRateLimitPerMin > 0 ? new FixedWindowRateLimiter(nlRateLimitPerMin) : undefined;
  if (limiter || nlLimiter) {
    app.addHook('onRequest', async (req, reply) => {
      const route = req.routeOptions?.url;
      if (route === HEALTH_ROUTE) return;
      const isApiRoute = route === undefined || route.startsWith('/api/');
      if (!isApiRoute) return;
      const decisions = [limiter?.check(req.ip)];
      if (route === NL_ROUTE) decisions.push(nlLimiter?.check(`nl:${req.ip}`));
      const blocked = decisions.find((d) => d && !d.allowed);
      if (blocked) {
        return reply
          .header('retry-after', String(blocked.retryAfterSec))
          .status(429)
          .send({ error: 'Too many requests' });
      }
    });
  }

  const resolvePlugin = (sportId: string) => {
    try {
      return getSportPlugin(sportId);
    } catch (err) {
      throw new BadRequestError(err instanceof Error ? err.message : 'Unknown sport plugin');
    }
  };

  /**
   * Rejects ASTs the engine cannot serve for client-correctable reasons, before touching DuckDB:
   * unknown sport, unknown player ids anywhere (subject, wowy lists, lineup filters), and
   * contradictory wowy lists (subject or a with-id also listed under without).
   */
  const assertQueryable = (ast: QueryAST): QueryAST => {
    resolvePlugin(ast.sport);
    if (!knownPlayerIds.has(ast.subjectPlayerId)) {
      throw new UnknownEntityError('player', ast.subjectPlayerId, `Unknown subjectPlayerId "${ast.subjectPlayerId}"`);
    }
    const referenced = [...ast.wowy.withIds, ...ast.wowy.withoutIds, ...collectFilterPlayerIds(ast.filter)];
    const unknown = referenced.find((id) => !knownPlayerIds.has(id));
    if (unknown !== undefined) {
      throw new UnknownEntityError('player', unknown.slice(0, 64), `Unknown player id "${unknown.slice(0, 64)}"`);
    }
    const contradiction = findAstContradiction(ast);
    if (contradiction) throw new BadRequestError(contradiction);
    return ast;
  };

  /** The ONE parse per request: depth pre-check -> Zod (flattened issues) -> semantic checks. */
  const parseAstBody = (body: unknown): QueryAST => {
    if (exceedsJsonDepth(body, MAX_BODY_JSON_DEPTH)) {
      throw new BadRequestError('Request body is nested too deeply');
    }
    const parsed = QueryASTSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestError('Invalid QueryAST payload', summarizeZodIssues(parsed.error));
    return assertQueryable(parsed.data);
  };

  const parseAstParam = (raw: string | undefined): QueryAST => {
    const decoded = decodeAstFromUrlParam(raw);
    if (!decoded) throw new BadRequestError('Missing or invalid URL-encoded "ast" query parameter');
    return assertQueryable(decoded);
  };

  /** Strips the debug-only SQL preview from a query response unless explicitly enabled. */
  const shapeQueryResult = <T extends { sqlPreview?: unknown }>(result: T): T => {
    if (!options.exposeSqlPreview) delete result.sqlPreview;
    return result;
  };

  app.get(HEALTH_ROUTE, async (req, reply) => {
    // `SELECT 1` through the isolated-connection path: reflects DuckDB liveness, not just Node's.
    let duckdbOk = false;
    try {
      duckdbOk = await runner.ping();
    } catch (err) {
      req.log.error({ err }, 'health check query failed');
    }
    const manifest = dataset.manifest;
    if (!duckdbOk) reply.status(503);
    return {
      status: duckdbOk ? 'ok' : 'degraded',
      engine: 'duckdb-parquet',
      duckdb: duckdbOk ? 'ok' : 'unreachable',
      uptimeSec: Math.round((Date.now() - bootedAt) / 1000),
      dataset: {
        ...runner.stats,
        source: dataset.source,
        manifest: manifest
          ? {
              schemaVersion: manifest.schemaVersion,
              generatorVersion: manifest.generatorVersion,
              seed: manifest.seed,
              games: manifest.games,
              createdAt: manifest.createdAt,
            }
          : null,
      },
      llmCompilerEnabled: Boolean(llmApiKey),
      cache: runner.cacheStats(),
      queries: runner.governorStats(),
      nlCache: { size: nlCache.size, maxSize: nlCache.maxSize },
    };
  });

  app.get('/api/meta', async (req) => {
    const query = req.query as { sport?: string };
    const plugin = resolvePlugin(query.sport ?? DEFAULT_SPORT_ID);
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
      presets: [...presetsForSport(plugin.id)],
      dataset: runner.stats,
    };
    return response;
  });

  // Normalized-query LRU in the API layer (not the compiler): NL compiles are deterministic for a given
  // roster, and with an LLM configured each miss costs a paid network call.
  const nlCache = new LruCache<Awaited<ReturnType<typeof compileNl>>>(NL_CACHE_SIZE);
  const compileNl = async (query: string, sport: string) => {
    const plugin = resolvePlugin(sport);
    return llmApiKey
      ? await compileNaturalLanguageWithLlm(query, runner.players, plugin, {
          apiKey: llmApiKey,
          baseUrl: llmBaseUrl,
          model: llmModel,
        })
      : compileNaturalLanguageToAst(query, runner.players, plugin);
  };

  const runNlCompile = async (query: string, sport: string) => {
    const start = performance.now();
    resolvePlugin(sport);
    const cacheKey = `${sport}\u0000${query.trim().toLowerCase().replace(/\s+/g, ' ')}`;
    let result = nlCache.get(cacheKey);
    if (result) {
      result = structuredClone(result);
    } else {
      result = await compileNl(query, sport);
      // A transient LLM failure falls back to the deterministic compiler; never pin that fallback.
      const degraded = Boolean(llmApiKey) && result.mode !== 'llm';
      if (!degraded) nlCache.set(cacheKey, structuredClone(result));
    }
    return {
      ...result,
      compileTimeMs: Number((performance.now() - start).toFixed(2)),
    };
  };

  app.post(NL_ROUTE, async (req) => {
    const parsed = NlRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new BadRequestError('Invalid NL query payload', summarizeZodIssues(parsed.error));
    }
    return runNlCompile(parsed.data.query, parsed.data.sport);
  });

  app.get(NL_ROUTE, async (req) => {
    const q = req.query as { q?: string; sport?: string };
    const parsed = NlRequestSchema.safeParse({ query: q.q, sport: q.sport ?? DEFAULT_SPORT_ID });
    if (!parsed.success) {
      throw new BadRequestError('Missing or invalid "q" query parameter', summarizeZodIssues(parsed.error));
    }
    return runNlCompile(parsed.data.query, parsed.data.sport);
  });

  app.post('/api/query', async (req) => shapeQueryResult(await runner.executeQuery(parseAstBody(req.body))));

  app.get('/api/query', async (req) => {
    const query = req.query as { ast?: string };
    return shapeQueryResult(await runner.executeQuery(parseAstParam(query.ast)));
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
