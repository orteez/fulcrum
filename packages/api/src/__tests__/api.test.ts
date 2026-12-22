import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Writable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeAstToUrlParam } from '@fulcrum/core';
import { UnknownEntityError } from '@fulcrum/engine';
import { createServer } from '../app.js';
import { NBA_PRESET_QUERIES } from '../presets.js';
import { classifyError, BadRequestError } from '../errors.js';
import { FixedWindowRateLimiter } from '../rate-limit.js';
import { parseCorsOrigins, readEdgeEnv, resolveLogLevel } from '../config.js';

describe('@fulcrum/api', () => {
  const tmpDir = path.join(os.tmpdir(), `fulcrum-api-test-${Date.now()}`);
  let app: Awaited<ReturnType<typeof createServer>>['app'];

  beforeAll(async () => {
    const ctx = await createServer({ dataDir: tmpDir, autoSeed: true, healthDetail: true });
    app = ctx.app;
  });

  afterAll(async () => {
    await app?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GET /api/health returns ok with dataset metrics', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health?detail=1' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.engine).toBe('duckdb-parquet');
    expect(body.dataset.stints).toBeGreaterThan(1000);
  });

  it('GET /api/meta returns NBA plugin, roster, and presets', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/meta' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sport.id).toBe('nba');
    expect(body.players.length).toBe(24);
    expect(body.presets.length).toBe(NBA_PRESET_QUERIES.length);
  });

  it('POST /api/nl-to-ast compiles natural language into strict QueryAST', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/nl-to-ast',
      payload: { query: 'Jokic with Murray without Gordon non-garbage' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ast.subjectPlayerId).toBe('nikola_jokic');
    expect(body.ast.wowy.withIds).toEqual(['jamal_murray']);
    expect(body.ast.wowy.withoutIds).toEqual(['aaron_gordon']);
    expect(body.mode).toBe('deterministic');
    expect(body.state).toBe('clear');
  });

  it('POST /api/nl-to-ast never invents a subject: no player returns ast null and needs_input', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/nl-to-ast',
      payload: { query: 'clutch non-garbage splits' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ast).toBeNull();
    expect(body.state).toBe('needs_input');
    expect(body.needs).toBe('needs_subject');
    expect(body.warnings.join(' ')).toMatch(/No player name recognized/);
  });

  it('POST /api/query and GET /api/query?ast= return matching analytics', async () => {
    const preset = NBA_PRESET_QUERIES[0]!;
    const postRes = await app.inject({
      method: 'POST',
      url: '/api/query',
      payload: preset.ast,
    });
    expect(postRes.statusCode).toBe(200);
    const postBody = postRes.json();
    expect(postBody.cohortA.possessions).toBeGreaterThan(0);
    expect(postBody.deltaCourt.zones.length).toBe(7);

    const encoded = encodeAstToUrlParam(preset.ast);
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/query?ast=${encodeURIComponent(encoded)}`,
    });
    expect(getRes.statusCode).toBe(200);
    const getBody = getRes.json();
    expect(getBody.cohortA.netRtg).toBeCloseTo(postBody.cohortA.netRtg, 5);
  });

  it('rejects malformed AST payloads with HTTP 400', async () => {
    const badPost = await app.inject({
      method: 'POST',
      url: '/api/query',
      payload: { subjectPlayerId: "'; DROP TABLE stints; --" },
    });
    expect(badPost.statusCode).toBe(400);

    const badGet = await app.inject({
      method: 'GET',
      url: '/api/query?ast=not-valid',
    });
    expect(badGet.statusCode).toBe(400);
  });

  it('GET /api/chemistry and GET /api/ribbons return valid graph and timeline data', async () => {
    const preset = NBA_PRESET_QUERIES[0]!;
    const encoded = encodeURIComponent(encodeAstToUrlParam(preset.ast));

    const chemRes = await app.inject({ method: 'GET', url: `/api/chemistry?ast=${encoded}` });
    expect(chemRes.statusCode).toBe(200);
    const chemBody = chemRes.json();
    expect(chemBody.nodes.length).toBe(6);
    expect(chemBody.edges.length).toBeGreaterThan(0);

    const ribRes = await app.inject({ method: 'GET', url: `/api/ribbons?ast=${encoded}` });
    expect(ribRes.statusCode).toBe(200);
    const ribBody = ribRes.json();
    expect(ribBody.seasonGames.length).toBeGreaterThan(0);
    expect(ribBody.continuityBands.length).toBe(6);
    expect(ribBody.gameSegments.length).toBeGreaterThan(0);

    const qRes = await app.inject({ method: 'GET', url: `/api/query?ast=${encoded}` });
    expect(qRes.statusCode).toBe(200);
    expect(qRes.json().fingerprint.items.length).toBe(16);
  });

  it('supports duration_sec range filters on query and chemistry routes', async () => {
    const ast = {
      ...NBA_PRESET_QUERIES[0]!.ast,
      filter: { type: 'range', field: 'duration_sec', min: 80 },
    };
    const qRes = await app.inject({ method: 'POST', url: '/api/query', payload: ast });
    expect(qRes.statusCode).toBe(200);

    const cRes = await app.inject({ method: 'POST', url: '/api/chemistry', payload: ast });
    expect(cRes.statusCode).toBe(200);
  });

  it('returns HTTP 400 for malformed non-object POST /api/ribbons body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/ribbons',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify('bad'),
    });
    expect(res.statusCode).toBe(400);
  });

  it('disables LLM compiler when llmApiKey is whitespace only', async () => {
    const ctx = await createServer({ dataDir: tmpDir, autoSeed: false, llmApiKey: '   ', healthDetail: true });
    try {
      const res = await ctx.app.inject({ method: 'GET', url: '/api/health?detail=1' });
      expect(res.statusCode).toBe(200);
      expect(res.json().llmCompilerEnabled).toBe(false);
    } finally {
      await ctx.app.close();
    }
  });

  describe('error semantics & edge hardening (ADR-0015)', () => {
    const withServer = async (
      opts: Partial<Parameters<typeof createServer>[0]>,
      fn: (ctx: Awaited<ReturnType<typeof createServer>>) => Promise<void>,
    ) => {
      const ctx = await createServer({ dataDir: tmpDir, autoSeed: false, ...opts });
      try {
        await fn(ctx);
      } finally {
        await ctx.app.close();
      }
    };

    it('adds an x-request-id header, echoing sane caller ids and replacing unsafe ones', async () => {
      const minted = await app.inject({ method: 'GET', url: '/api/health' });
      expect(minted.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);

      const echoed = await app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { 'x-request-id': 'trace-abc_123' },
      });
      expect(echoed.headers['x-request-id']).toBe('trace-abc_123');

      const unsafe = await app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { 'x-request-id': 'bad id with spaces' },
      });
      expect(unsafe.headers['x-request-id']).not.toBe('bad id with spaces');

      const bad = await app.inject({ method: 'POST', url: '/api/query', payload: { nope: 1 } });
      expect(bad.statusCode).toBe(400);
      expect(bad.headers['x-request-id']).toBeTruthy();
    });

    it('keeps client faults at 400 (unknown subject, unknown sport, bad payloads) without touching the engine', async () => {
      const preset = NBA_PRESET_QUERIES[0]!;
      const unknownSubject = await app.inject({
        method: 'POST',
        url: '/api/query',
        payload: { ...preset.ast, subjectPlayerId: 'nobody_here' },
      });
      expect(unknownSubject.statusCode).toBe(400);
      expect(unknownSubject.json().error).toContain('Unknown subjectPlayerId');

      const unknownSport = await app.inject({ method: 'GET', url: '/api/meta?sport=curling' });
      expect(unknownSport.statusCode).toBe(400);

      const invalidJson = await app.inject({
        method: 'POST',
        url: '/api/query',
        headers: { 'content-type': 'application/json' },
        payload: '{not json',
      });
      expect(invalidJson.statusCode).toBe(400);
    });

    it('returns a generic 500 (no SQL/stack leak) and logs the real error when the engine throws', async () => {
      const lines: string[] = [];
      const logStream = new Writable({
        write(chunk, _enc, cb) {
          lines.push(String(chunk));
          cb();
        },
      });
      await withServer({ logLevel: 'error', logStream }, async ({ app: a, runner }) => {
        const secret = 'SELECT * FROM stints WHERE secret_col /var/lib/fulcrum/data.parquet';
        const failure = () => {
          throw new Error(secret);
        };
        vi.spyOn(runner, 'executeQuery').mockImplementation(async () => failure());
        vi.spyOn(runner, 'executeChemistryQuery').mockImplementation(async () => failure());
        vi.spyOn(runner, 'executeRibbonQuery').mockImplementation(async () => failure());

        const preset = NBA_PRESET_QUERIES[0]!;
        const encoded = encodeURIComponent(encodeAstToUrlParam(preset.ast));
        const responses = await Promise.all([
          a.inject({ method: 'POST', url: '/api/query', payload: preset.ast }),
          a.inject({ method: 'GET', url: `/api/query?ast=${encoded}` }),
          a.inject({ method: 'POST', url: '/api/chemistry', payload: preset.ast }),
          a.inject({ method: 'GET', url: `/api/ribbons?ast=${encoded}` }),
        ]);
        for (const res of responses) {
          expect(res.statusCode).toBe(500);
          const body = res.json();
          expect(body.error).toBe('Internal Server Error');
          expect(body.requestId).toBe(res.headers['x-request-id']);
          expect(res.payload).not.toContain('SELECT');
          expect(res.payload).not.toContain('parquet');
          expect(res.payload).not.toContain('stack');
        }
        const logged = lines.join('');
        expect(logged).toContain('unhandled request error');
        expect(logged).toContain('secret_col');
      });
    });

    it('classifyError maps typed errors by class, not by message text', () => {
      expect(classifyError(new BadRequestError('x', [1])).statusCode).toBe(400);
      expect(classifyError(new Error('Unknown subjectPlayerId "x"')).statusCode).toBe(500);
      // The ONE mapping point for engine lookups: unknown player = client input (400); a dangling team is a dataset fault.
      expect(classifyError(new UnknownEntityError('player', 'x', 'Unknown subjectPlayerId "x"'))).toMatchObject({
        statusCode: 400,
        body: { error: 'Unknown subjectPlayerId "x"' },
        isServerFault: false,
      });
      expect(classifyError(new UnknownEntityError('team', 't9'))).toMatchObject({ statusCode: 500, isServerFault: true });
      const fastifyLike = Object.assign(new Error('too big'), { statusCode: 413 });
      expect(classifyError(fastifyLike)).toMatchObject({ statusCode: 413, isServerFault: false });
      expect(classifyError('weird')).toMatchObject({ statusCode: 500, isServerFault: true });
    });

    it('rejects oversized POST bodies with HTTP 413 (default and configured limits)', async () => {
      const huge = JSON.stringify({ subjectPlayerId: 'nikola_jokic', pad: 'x'.repeat(300 * 1024) });
      const res = await app.inject({
        method: 'POST',
        url: '/api/query',
        headers: { 'content-type': 'application/json' },
        payload: huge,
      });
      expect(res.statusCode).toBe(413);
      expect(res.headers['x-request-id']).toBeTruthy();

      await withServer({ bodyLimitBytes: 512 }, async ({ app: a }) => {
        const ok = await a.inject({
          method: 'POST',
          url: '/api/nl-to-ast',
          payload: { query: 'Jokic with Murray' },
        });
        expect(ok.statusCode).toBe(200);
        const tooBig = await a.inject({
          method: 'POST',
          url: '/api/nl-to-ast',
          headers: { 'content-type': 'application/json' },
          payload: JSON.stringify({ query: 'x'.repeat(600) }),
        });
        expect(tooBig.statusCode).toBe(413);
      });
    });

    it('rate limits /api/* with 429 + Retry-After while exempting /api/health; disabled by default', async () => {
      await withServer({ rateLimitPerMin: 3 }, async ({ app: a }) => {
        for (let i = 0; i < 3; i++) {
          expect((await a.inject({ method: 'GET', url: '/api/meta' })).statusCode).toBe(200);
        }
        const limited = await a.inject({ method: 'GET', url: '/api/meta' });
        expect(limited.statusCode).toBe(429);
        expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
        expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(60);
        expect(limited.headers['x-request-id']).toBeTruthy();
        expect(limited.json().error).toBe('Too many requests');

        const queryLimited = await a.inject({ method: 'POST', url: '/api/query', payload: {} });
        expect(queryLimited.statusCode).toBe(429);

        for (let i = 0; i < 10; i++) {
          expect((await a.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
        }
      });

      for (let i = 0; i < 20; i++) {
        expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
      }
    });

    it('FixedWindowRateLimiter resets after the window elapses and sweeps stale keys', () => {
      const limiter = new FixedWindowRateLimiter(2, 1000);
      expect(limiter.check('a', 0).allowed).toBe(true);
      expect(limiter.check('a', 10).allowed).toBe(true);
      const blocked = limiter.check('a', 20);
      expect(blocked.allowed).toBe(false);
      expect(blocked.retryAfterSec).toBe(1);
      expect(limiter.check('b', 30).allowed).toBe(true);
      expect(limiter.check('a', 1001).allowed).toBe(true);
    });

    it('enforces a CORS origin allowlist and stays permissive when CORS_ORIGINS is unset', async () => {
      await withServer({ corsOrigins: ' https://app.example.com , https://admin.example.com ' }, async ({ app: a }) => {
        const allowed = await a.inject({
          method: 'GET',
          url: '/api/health',
          headers: { origin: 'https://app.example.com' },
        });
        expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.com');

        const denied = await a.inject({
          method: 'GET',
          url: '/api/health',
          headers: { origin: 'https://evil.example.net' },
        });
        expect(denied.headers['access-control-allow-origin']).toBeUndefined();
      });

      const permissive = await app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { origin: 'https://anything.example.org' },
      });
      expect(permissive.headers['access-control-allow-origin']).toBe('https://anything.example.org');
    });

    it('normalizes edge env vars (blank/whitespace = unset) and rejects malformed numbers', () => {
      expect(readEdgeEnv({ LOG_LEVEL: '  ', CORS_ORIGINS: '', RATE_LIMIT_PER_MIN: '   ', BODY_LIMIT_BYTES: '' })).toEqual({
        logLevel: undefined,
        corsOrigins: undefined,
        rateLimitPerMin: undefined,
        nlRateLimitPerMin: undefined,
        bodyLimitBytes: undefined,
        trustProxy: false,
        exposeSqlPreview: undefined,
      });
      expect(readEdgeEnv({ RATE_LIMIT_PER_MIN: ' 120 ' }).rateLimitPerMin).toBe(120);
      expect(() => readEdgeEnv({ RATE_LIMIT_PER_MIN: 'lots' })).toThrow(/RATE_LIMIT_PER_MIN/);
      expect(parseCorsOrigins('   ')).toBeUndefined();
      expect(parseCorsOrigins('*')).toBeUndefined();
      expect(parseCorsOrigins('https://a.example,, https://b.example')).toEqual(['https://a.example', 'https://b.example']);
      expect(resolveLogLevel(undefined, { NODE_ENV: 'test' })).toBe('silent');
      expect(resolveLogLevel(undefined, { NODE_ENV: 'production' })).toBe('info');
      expect(resolveLogLevel(' WARN ', { NODE_ENV: 'test' })).toBe('warn');
      expect(() => resolveLogLevel('loud', {})).toThrow(/LOG_LEVEL/);
    });
  });
});
