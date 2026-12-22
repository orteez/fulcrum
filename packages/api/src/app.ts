import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import {
  collectFilterPlayerIds,
  compileNaturalLanguageToAst,
  compileNaturalLanguageWithLlm,
  decodeAstFromUrlParam,
  DEFAULT_SPORT_ID,
  exceedsJsonDepth,
  findAstContradiction,
  getSportPlugin,
  listSportPlugins,
  QueryASTSchema,
  summarizeZodIssues,
  type MetaResponse,
  type QueryAST,
} from '@fulcrum/core';
import {
  ensureDataset,
  FulcrumQueryRunner,
  LruCache,
  UnknownEntityError,
  type FulcrumQueryRunnerOptions,
} from '@fulcrum/engine';
import { presetsForRoster } from './presets.js';
import {
  parseCorsOrigins,
  resolveBodyLimit,
  resolveLogLevel,
  validateLlmBaseUrl,
  type TrustProxySetting,
} from './config.js';
import { BadRequestError, classifyError } from './errors.js';
import { FixedWindowRateLimiter, rateLimitKey } from './rate-limit.js';
import { NlRequestSchema } from './request-schemas.js';
import { createExportEngine, DEFAULT_EXPORT_MAX_ROWS, registerExportRoutes } from './export.js';
import { renderOpenApi } from './openapi.js';
import { bearerMatches, MetricsRegistry, METRICS_ROUTE } from './metrics.js';

const HEALTH_ROUTE = '/api/health';
const NL_ROUTE = '/api/nl-to-ast';
const EXPORT_ROUTE = '/api/export';
const OPENAPI_ROUTE = '/api/openapi.json';
/** Raw request bodies nested deeper than this are rejected before any schema recursion. */
const MAX_BODY_JSON_DEPTH = 32;
const NL_CACHE_SIZE = 256;
/** `/api/health` re-runs its `SELECT 1` at most this often, however many probes arrive. */
export const DEFAULT_HEALTH_PROBE_TTL_MS = 2_000;

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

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
  /** Max requests per client (IPv4 address / IPv6 /64) per minute on /api/* (except /api/health); 0/unset disables. Env: RATE_LIMIT_PER_MIN. */
  rateLimitPerMin?: number;
  /**
   * Stricter per-client/min cap for /api/nl-to-ast (it can fan out to a paid LLM). Defaults to a tenth of
   * `rateLimitPerMin` (min 1) when the global limiter is on. `0` while the global limiter is on is a startup
   * error (it would silently un-limit the paid endpoint); with the global limiter off, unset/0 disables it.
   */
  nlRateLimitPerMin?: number;
  /** Fastify `trustProxy` (hop count / CIDR list / boolean). Default false. Env: TRUST_PROXY. */
  trustProxy?: TrustProxySetting;
  /** Include `sqlPreview` in /api/query responses (debug aid; off by default). Env: EXPOSE_SQL_PREVIEW=1. */
  exposeSqlPreview?: boolean;
  /**
   * Max request body size in bytes (default 256 KiB, hard cap 8 MiB); larger bodies get HTTP 413. `0`, negative
   * or over-cap values are a startup error. Env: BODY_LIMIT_BYTES.
   */
  bodyLimitBytes?: number;
  /** Serve cache/governor/manifest/warning details at `/api/health?detail=1`. Default false. Env: HEALTH_DETAIL=1. */
  healthDetail?: boolean;
  /** How long a `/api/health` DuckDB liveness result is reused (default 2000 ms; `0` disables reuse). */
  healthProbeTtlMs?: number;
  /** Stricter per-client/min cap for /api/export (CPU + file work); same defaulting and `0` rule as `nlRateLimitPerMin`. Env: EXPORT_RATE_LIMIT_PER_MIN. */
  exportRateLimitPerMin?: number;
  /** Max rows in one export; larger results get HTTP 413 (default 10000). Env: EXPORT_MAX_ROWS. */
  exportMaxRows?: number;
  /** Serve Prometheus metrics at `/metrics` (ADR-0027). Default false. Env: METRICS_ENABLED=1. */
  metricsEnabled?: boolean;
  /** When set, `/metrics` requires `Authorization: Bearer <token>`. Env: METRICS_TOKEN. */
  metricsToken?: string;
  /** Passed to `FulcrumQueryRunner.create` (governor limits, cache size, DuckDB settings). */
  runnerOptions?: FulcrumQueryRunnerOptions;
  /** Destination for log lines (tests); defaults to stdout. */
  logStream?: Writable;
}

export interface RegisteredRoute {
  method: string;
  url: string;
}

export interface FulcrumServerContext {
  app: FastifyInstance;
  runner: FulcrumQueryRunner;
  /** Every route Fastify registered (method + url pattern); the OpenAPI coverage test reads it. */
  routes: readonly RegisteredRoute[];
}

function resolveRateLimit(name: string, value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${name} ${String(value)}; expected a non-negative integer`);
  }
  return value;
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

  const runner = await FulcrumQueryRunner.create(dataDir, options.runnerOptions);
  const bootedAt = Date.now();
  const knownPlayerIds = new Set(runner.players.map((p) => p.id));

  const logLevel = resolveLogLevel(options.logLevel);
  const corsOrigins = parseCorsOrigins(options.corsOrigins);
  const rateLimitPerMin = resolveRateLimit('RATE_LIMIT_PER_MIN', options.rateLimitPerMin);
  const nlOption = resolveRateLimit('NL_RATE_LIMIT_PER_MIN', options.nlRateLimitPerMin);
  if (options.nlRateLimitPerMin === 0 && rateLimitPerMin > 0) {
    throw new Error(
      'Invalid NL_RATE_LIMIT_PER_MIN 0: it would disable the /api/nl-to-ast limiter while RATE_LIMIT_PER_MIN is on. ' +
        'Unset it to use a tenth of the global limit, or set a positive value.',
    );
  }
  const nlRateLimitPerMin =
    nlOption > 0 ? nlOption : rateLimitPerMin > 0 ? Math.max(1, Math.floor(rateLimitPerMin / 10)) : 0;
  const exportOption = resolveRateLimit('EXPORT_RATE_LIMIT_PER_MIN', options.exportRateLimitPerMin);
  if (options.exportRateLimitPerMin === 0 && rateLimitPerMin > 0) {
    throw new Error(
      'Invalid EXPORT_RATE_LIMIT_PER_MIN 0: it would disable the /api/export limiter while RATE_LIMIT_PER_MIN is on. ' +
        'Unset it to use a tenth of the global limit, or set a positive value.',
    );
  }
  const exportRateLimitPerMin =
    exportOption > 0 ? exportOption : rateLimitPerMin > 0 ? Math.max(1, Math.floor(rateLimitPerMin / 10)) : 0;
  const exportMaxRows = options.exportMaxRows ?? DEFAULT_EXPORT_MAX_ROWS;
  if (!Number.isSafeInteger(exportMaxRows) || exportMaxRows <= 0) {
    throw new Error(`Invalid EXPORT_MAX_ROWS ${String(exportMaxRows)}; expected a positive integer`);
  }
  const metricsEnabled = options.metricsEnabled === true;
  const metricsToken = options.metricsToken?.trim() || undefined;
  const bodyLimit = resolveBodyLimit(options.bodyLimitBytes);
  const healthDetailEnabled = options.healthDetail === true;
  const healthProbeTtlMs = options.healthProbeTtlMs ?? DEFAULT_HEALTH_PROBE_TTL_MS;

  const loggerOptions = {
    level: logLevel,
    serializers: {
      // Log the path only: query strings carry client-controlled free text (`sport`, `ast`, `gameId`) that must
      // never reach the logs raw. The request id still correlates a 4xx/5xx to its client.
      req: (req: { method?: string; url?: string; host?: string; remoteAddress?: string; socket?: { remoteAddress?: string } }) => ({
        method: req.method,
        url: (req.url ?? '').split('?')[0],
        host: req.host,
        remoteAddress: req.remoteAddress ?? req.socket?.remoteAddress,
      }),
    },
  };
  const trustProxy = options.trustProxy ?? false;
  const app = Fastify({
    logger: options.logStream ? { ...loggerOptions, stream: options.logStream } : loggerOptions,
    bodyLimit,
    // Fastify (>= 5.x) fails CLOSED on a numeric hop count (it trusts nothing), which would make `TRUST_PROXY=1`
    // a silent no-op behind a proxy. Implement the documented proxy-addr semantics ourselves: trust the
    // `n` hops nearest to this server (hop 0 is the socket peer).
    trustProxy: typeof trustProxy === 'number' ? (_address: string, hop: number) => hop < trustProxy : trustProxy,
    // Honor a sane caller-supplied correlation id; otherwise mint one.
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
    },
  });

  // Route table: feeds the bounded metrics `route` label allow-list and the OpenAPI coverage test.
  const routes: RegisteredRoute[] = [];
  app.addHook('onRoute', (r) => {
    for (const method of Array.isArray(r.method) ? r.method : [r.method]) routes.push({ method, url: r.url });
  });
  const knownRoutes = () =>
    new Set(routes.map((r) => r.url).filter((u) => u.startsWith('/api/') || u === METRICS_ROUTE));
  const metrics = metricsEnabled ? new MetricsRegistry(knownRoutes) : undefined;
  if (metrics) {
    // Labelled by the MATCHED route (never the raw URL), so URL spellings cannot mint label values (rule 13).
    app.addHook('onResponse', async (req, reply) => {
      metrics.observeRequest(req.routeOptions?.url, req.method, reply.statusCode, reply.elapsedTime / 1000);
    });
  }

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
  const exportLimiter = exportRateLimitPerMin > 0 ? new FixedWindowRateLimiter(exportRateLimitPerMin) : undefined;
  if (limiter || nlLimiter || exportLimiter) {
    app.addHook('onRequest', async (req, reply) => {
      const route = req.routeOptions?.url;
      if (route === HEALTH_ROUTE) return;
      const isApiRoute = route === undefined || route.startsWith('/api/');
      if (!isApiRoute) return;
      // IPv6 clients are bucketed by /64 so one network cannot mint unlimited keys by rotating addresses.
      const clientKey = rateLimitKey(req.ip);
      const decisions = [limiter?.check(clientKey)];
      if (route === NL_ROUTE) decisions.push(nlLimiter?.check(`nl:${clientKey}`));
      if (route === EXPORT_ROUTE) decisions.push(exportLimiter?.check(`export:${clientKey}`));
      const blocked = decisions.find((d) => d && !d.allowed);
      if (blocked) {
        return reply
          .header('retry-after', String(blocked.retryAfterSec))
          .status(429)
          .send({ error: 'Too many requests' });
      }
    });
  }

  const resolvePlugin = (sportId: unknown) => {
    try {
      if (typeof sportId !== 'string') throw new Error('not a string');
      return getSportPlugin(sportId);
    } catch {
      // Never echo (or log) the caller-supplied value: it is attacker-controlled free text.
      throw new BadRequestError(`Unknown sport; supported: ${listSportPlugins().map((p) => p.id).join(', ')}`);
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

  const parseAstParam = (raw: unknown): QueryAST => {
    // Repeated (`?ast=a&ast=b`) or bracketed (`?ast[x]=1`) parameters arrive as arrays/objects: a client fault.
    if (typeof raw !== 'string') throw new BadRequestError('Missing or invalid URL-encoded "ast" query parameter');
    const decoded = decodeAstFromUrlParam(raw);
    if (!decoded) throw new BadRequestError('Missing or invalid URL-encoded "ast" query parameter');
    return assertQueryable(decoded);
  };

  /** Strips the debug-only SQL preview from a query response unless explicitly enabled. */
  const shapeQueryResult = <T extends { sqlPreview?: unknown }>(result: T): T => {
    if (!options.exposeSqlPreview) delete result.sqlPreview;
    return result;
  };

  /**
   * Aborts when the client goes away before the response finished (socket closed mid-request), so a queued
   * request frees its slot and a running one is interrupted instead of burning DuckDB CPU for nobody.
   */
  const clientAbortSignal = (reply: FastifyReply): AbortSignal => {
    const controller = new AbortController();
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) controller.abort();
    });
    return controller.signal;
  };

  /** Reuses one DuckDB liveness probe for `healthProbeTtlMs` and collapses concurrent probes into one. */
  let lastProbe: { at: number; ok: boolean } | undefined;
  let probing: Promise<boolean> | undefined;
  const probeDuckDb = (): Promise<boolean> => {
    if (lastProbe && healthProbeTtlMs > 0 && Date.now() - lastProbe.at < healthProbeTtlMs) {
      return Promise.resolve(lastProbe.ok);
    }
    probing ??= (async () => {
      let ok = false;
      try {
        // `SELECT 1` through the isolated-connection path: reflects DuckDB liveness, not just Node's.
        ok = await runner.ping();
      } catch (err) {
        app.log.error({ err }, 'health check query failed');
      }
      lastProbe = { at: Date.now(), ok };
      return ok;
    })().finally(() => {
      probing = undefined;
    });
    return probing;
  };

  app.get(HEALTH_ROUTE, async (req, reply) => {
    const duckdbOk = await probeDuckDb();
    if (!duckdbOk) reply.status(503);
    // Default: cheap and minimal, because this route is exempt from rate limiting (orchestrators need it).
    const wantsDetail = healthDetailEnabled && (req.query as { detail?: unknown } | undefined)?.detail === '1';
    if (!wantsDetail) {
      return { status: duckdbOk ? 'ok' : 'degraded', dataset: { source: dataset.source } };
    }
    const manifest = dataset.manifest;
    return {
      status: duckdbOk ? 'ok' : 'degraded',
      engine: 'duckdb-parquet',
      duckdb: duckdbOk ? 'ok' : 'unreachable',
      uptimeSec: Math.round((Date.now() - bootedAt) / 1000),
      dataset: {
        ...runner.stats,
        source: dataset.source,
        warnings: dataset.warnings,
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
      dataSource: dataset.source,
      sport: {
        id: plugin.id,
        name: plugin.name,
        shortName: plugin.shortName,
        teamSize: plugin.teamSize,
        periodLabel: plugin.periodLabel,
        surface: plugin.surface,
        zones: plugin.zones,
        // Flags the data cannot answer are not offered (ADR-0029).
        contextFlags: plugin.contextFlags.filter(
          (f) => !f.requiresRecording || runner.coverage.recordedFlags.has(f.id),
        ),
        metrics: plugin.metrics,
      },
      teams: runner.teams,
      players: runner.players,
      presets: presetsForRoster(plugin.id, knownPlayerIds),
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

  // Identical concurrent compiles share ONE in-flight call (each miss can cost a paid LLM request).
  const nlInflight = new Map<string, Promise<Awaited<ReturnType<typeof compileNl>>>>();

  const runNlCompile = async (query: string, sport: string) => {
    const start = performance.now();
    resolvePlugin(sport);
    const cacheKey = `${sport}\u0000${query.trim().toLowerCase().replace(/\s+/g, ' ')}`;
    let result = nlCache.get(cacheKey);
    if (result) {
      result = structuredClone(result);
    } else {
      let pending = nlInflight.get(cacheKey);
      if (!pending) {
        pending = (async () => {
          const compiled = await compileNl(query, sport);
          // A transient LLM failure falls back to the deterministic compiler; never pin that fallback.
          const degraded = Boolean(llmApiKey) && compiled.mode !== 'llm';
          if (!degraded) nlCache.set(cacheKey, structuredClone(compiled));
          return compiled;
        })().finally(() => nlInflight.delete(cacheKey));
        nlInflight.set(cacheKey, pending);
      }
      result = structuredClone(await pending);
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

  app.post('/api/query', async (req, reply) =>
    shapeQueryResult(await runner.executeQuery(parseAstBody(req.body), { signal: clientAbortSignal(reply) })),
  );

  app.get('/api/query', async (req, reply) => {
    const query = req.query as { ast?: unknown };
    return shapeQueryResult(await runner.executeQuery(parseAstParam(query.ast), { signal: clientAbortSignal(reply) }));
  });

  app.post('/api/chemistry', async (req, reply) =>
    runner.executeChemistryQuery(parseAstBody(req.body), { signal: clientAbortSignal(reply) }),
  );

  app.get('/api/chemistry', async (req, reply) => {
    const query = req.query as { ast?: unknown };
    return runner.executeChemistryQuery(parseAstParam(query.ast), { signal: clientAbortSignal(reply) });
  });

  app.post('/api/ribbons', async (req, reply) => {
    const body = req.body;
    const isObj = body !== null && typeof body === 'object';
    const rawAst = isObj && 'ast' in body ? (body as { ast?: unknown }).ast : body;
    const gameId =
      isObj && typeof (body as { gameId?: unknown }).gameId === 'string'
        ? (body as { gameId: string }).gameId
        : undefined;
    return runner.executeRibbonQuery(parseAstBody(rawAst), gameId, { signal: clientAbortSignal(reply) });
  });

  app.get('/api/ribbons', async (req, reply) => {
    const query = req.query as { ast?: unknown; gameId?: unknown };
    if (query.gameId !== undefined && typeof query.gameId !== 'string') {
      throw new BadRequestError('Invalid "gameId" query parameter');
    }
    return runner.executeRibbonQuery(parseAstParam(query.ast), query.gameId, { signal: clientAbortSignal(reply) });
  });

  const exportEngine = createExportEngine(runner);
  registerExportRoutes(app, {
    runner,
    maxRows: exportMaxRows,
    engine: exportEngine,
    parseAstBody,
    parseAstParam,
    abortSignal: clientAbortSignal,
  });

  // Built once: the document only depends on the registered schemas and whether `/metrics` exists.
  const openApi = renderOpenApi({ metricsEnabled });
  app.get(OPENAPI_ROUTE, async (req, reply) => {
    reply.header('etag', openApi.etag).header('cache-control', 'public, max-age=300');
    if (req.headers['if-none-match'] === openApi.etag) return reply.status(304).send();
    return reply.type('application/json; charset=utf-8').send(openApi.body);
  });

  if (metrics) {
    app.get(METRICS_ROUTE, async (req, reply) => {
      if (metricsToken && !bearerMatches(req.headers.authorization, metricsToken)) {
        return reply.header('www-authenticate', 'Bearer').status(401).send({ error: 'Unauthorized' });
      }
      const gov = runner.governorStats();
      const cache = runner.cacheStats() as ReturnType<typeof runner.cacheStats> & { evictions?: number };
      const manifest = dataset.manifest;
      return reply.type('text/plain; version=0.0.4; charset=utf-8').send(
        metrics.render({
          governor: gov,
          cache,
          dataset: {
            source: dataset.source,
            generatorVersion: String(manifest?.generatorVersion ?? 'none'),
            schemaVersion: String(manifest?.schemaVersion ?? 'none'),
          },
          rssBytes: process.memoryUsage.rss(),
          uptimeSec: Math.round((Date.now() - bootedAt) / 1000),
        }),
      );
    });
  }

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
    exportEngine.close();
    runner.close();
  });

  return { app, runner, routes };
}
