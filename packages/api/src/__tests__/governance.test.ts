import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QueryGovernanceError, QueryOverloadedError, QueryTimeoutError, QueryRejectedError, writeDatasetToParquet } from '@fulcrum/engine';
import { createServer, type CreateServerOptions } from '../app.js';
import { classifyError } from '../errors.js';
import { FixedWindowRateLimiter } from '../rate-limit.js';
import { createShutdownController } from '../lifecycle.js';
import { parseCorsOrigins, parsePort, parseTrustProxy, validateLlmBaseUrl } from '../config.js';

const baseAst = {
  version: 1,
  sport: 'nba',
  subjectPlayerId: 'nikola_jokic',
  wowy: { withIds: ['jamal_murray'], withoutIds: [] },
  minPossessions: 10,
  customMetrics: [],
};

describe('@fulcrum/api resource governance (ADR-0018)', () => {
  const dir = path.join(os.tmpdir(), `fulcrum-api-gov-${process.pid}-${Date.now()}`);

  beforeAll(async () => {
    await writeDatasetToParquet(dir, { games: 12, seed: 3 });
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const withServer = async (
    opts: Partial<CreateServerOptions>,
    fn: (ctx: Awaited<ReturnType<typeof createServer>>) => Promise<void>,
  ) => {
    const ctx = await createServer({ dataDir: dir, ...opts });
    try {
      await fn(ctx);
    } finally {
      await ctx.app.close();
    }
  };

  describe('input limits and error amplification', () => {
    it('an 11.5KB nested invalid body gets a small 400 with at most 10 flat issues (was ~15MB)', async () => {
      await withServer({}, async ({ app }) => {
        let filter: unknown = { type: 'bogus' };
        for (let i = 0; i < 7; i++) {
          filter = { type: 'group', op: 'AND', children: Array.from({ length: 2 }, () => filter) };
        }
        // pad with sibling garbage until the body is ~11.5KB
        const junk = Array.from({ length: 60 }, () => ({ type: 'nope', x: 'y'.repeat(100) }));
        const payload = { ...baseAst, filter: { type: 'group', op: 'AND', children: [filter, ...junk] } };
        const body = JSON.stringify(payload);
        expect(body.length).toBeGreaterThan(5_000);
        const res = await app.inject({ method: 'POST', url: '/api/query', headers: { 'content-type': 'application/json' }, payload: body });
        expect(res.statusCode).toBe(400);
        expect(res.body.length).toBeLessThan(4_000);
        const json = res.json();
        expect(json.issues.length).toBeLessThanOrEqual(10);
        expect(res.body).not.toContain('unionErrors');
        expect(Object.keys(json.issues[0]).sort()).toEqual(['message', 'path']);
      });
    });

    it('rejects a 100k-deep filter body with a 400 (no stack overflow, no 500)', async () => {
      await withServer({ bodyLimitBytes: 4 * 1024 * 1024 }, async ({ app }) => {
        const depth = 100_000;
        const body = `{"version":1,"subjectPlayerId":"nikola_jokic","filter":${'{"type":"not","child":'.repeat(depth)}{"type":"context","flag":"clutch","value":true}${'}'.repeat(depth)}}`;
        const res = await app.inject({ method: 'POST', url: '/api/query', headers: { 'content-type': 'application/json' }, payload: body });
        expect(res.statusCode).toBe(400);
        expect(res.body.length).toBeLessThan(1_000);
      });
    });

    it('enforces filter depth 8, 100 nodes and 30 ids per list at the HTTP edge', async () => {
      await withServer({}, async ({ app }) => {
        let deep: unknown = { type: 'context', flag: 'clutch', value: true };
        for (let i = 0; i < 8; i++) deep = { type: 'not', child: deep }; // depth 9
        const tooDeep = await app.inject({ method: 'POST', url: '/api/query', payload: { ...baseAst, filter: deep } });
        expect(tooDeep.statusCode).toBe(400);

        const leaf = { type: 'context', flag: 'clutch', value: true };
        const wide = { type: 'group', op: 'AND', children: Array.from({ length: 100 }, () => leaf) };
        expect((await app.inject({ method: 'POST', url: '/api/query', payload: { ...baseAst, filter: wide } })).statusCode).toBe(400);

        const ids = Array.from({ length: 31 }, (_, i) => `p${i}`);
        const manyIds = await app.inject({ method: 'POST', url: '/api/query', payload: { ...baseAst, wowy: { withIds: ids, withoutIds: [] } } });
        expect(manyIds.statusCode).toBe(400);

        const ok = await app.inject({ method: 'POST', url: '/api/query', payload: baseAst });
        expect(ok.statusCode).toBe(200);
      });
    });

    it('rejects ids outside the roster and contradictory wowy lists with 400', async () => {
      await withServer({}, async ({ app }) => {
        const post = (p: unknown) => app.inject({ method: 'POST', url: '/api/query', payload: p as object });
        const unknownWith = await post({ ...baseAst, wowy: { withIds: ['not_a_player'], withoutIds: [] } });
        expect(unknownWith.statusCode).toBe(400);
        expect(unknownWith.json().error).toMatch(/Unknown player id/);
        expect((await post({ ...baseAst, wowy: { withIds: [], withoutIds: ['ghost'] } })).statusCode).toBe(400);
        const lineup = await post({
          ...baseAst,
          filter: { type: 'lineup', side: 'opponent', op: 'has_any', playerIds: ['ghost'] },
        });
        expect(lineup.statusCode).toBe(400);
        const overlap = await post({ ...baseAst, wowy: { withIds: ['jamal_murray'], withoutIds: ['jamal_murray'] } });
        expect(overlap.statusCode).toBe(400);
        expect(overlap.json().error).toMatch(/overlap/);
        const subjectWithout = await post({ ...baseAst, wowy: { withIds: [], withoutIds: ['nikola_jokic'] } });
        expect(subjectWithout.statusCode).toBe(400);
        // routes that go through the same single parse
        expect((await app.inject({ method: 'POST', url: '/api/chemistry', payload: { ...baseAst, wowy: { withIds: ['x1'], withoutIds: [] } } })).statusCode).toBe(400);
        expect((await app.inject({ method: 'POST', url: '/api/ribbons', payload: { ast: { ...baseAst, wowy: { withIds: ['x1'], withoutIds: [] } } } })).statusCode).toBe(400);
      });
    });

    it('omits sqlPreview unless EXPOSE_SQL_PREVIEW is on', async () => {
      await withServer({}, async ({ app }) => {
        const res = await app.inject({ method: 'POST', url: '/api/query', payload: baseAst });
        expect(res.statusCode).toBe(200);
        expect(res.json().sqlPreview).toBeUndefined();
        // a cache hit must not resurrect it either
        expect((await app.inject({ method: 'POST', url: '/api/query', payload: baseAst })).json().sqlPreview).toBeUndefined();
      });
      await withServer({ exposeSqlPreview: true }, async ({ app }) => {
        const res = await app.inject({ method: 'POST', url: '/api/query', payload: baseAst });
        expect(res.json().sqlPreview.cohortAWhere).toContain('nikola_jokic');
      });
    });
  });

  describe('error mapping for governance failures', () => {
    it('maps timeout -> 504, overload -> 503 + Retry-After, DuckDB rejection -> 400 (never 500)', () => {
      expect(classifyError(new QueryTimeoutError(10_000))).toMatchObject({ statusCode: 504, isServerFault: false });
      expect(classifyError(new QueryOverloadedError(3))).toMatchObject({
        statusCode: 503,
        headers: { 'retry-after': '3' },
        isServerFault: false,
      });
      expect(classifyError(new QueryRejectedError('Parser Error'))).toMatchObject({ statusCode: 400 });
      expect(classifyError(new QueryGovernanceError('x', 'timeout')).statusCode).toBe(504);
    });

    it('serves 504 / 503 + Retry-After over HTTP when the engine reports them', async () => {
      await withServer({}, async ({ app, runner }) => {
        const spy = vi.spyOn(runner, 'executeQuery');
        spy.mockRejectedValueOnce(new QueryTimeoutError(10_000));
        const timeout = await app.inject({ method: 'POST', url: '/api/query', payload: baseAst });
        expect(timeout.statusCode).toBe(504);
        spy.mockRejectedValueOnce(new QueryOverloadedError(2));
        const busy = await app.inject({ method: 'POST', url: '/api/query', payload: baseAst });
        expect(busy.statusCode).toBe(503);
        expect(busy.headers['retry-after']).toBe('2');
      });
    });
  });

  describe('health reflects dataset provenance and DuckDB liveness', () => {
    it('reports dataset.source + manifest version and runs SELECT 1; 503 when DuckDB is unreachable', async () => {
      await withServer({ healthDetail: true, healthProbeTtlMs: 0 }, async ({ app, runner }) => {
        const ok = await app.inject({ method: 'GET', url: '/api/health?detail=1' });
        expect(ok.statusCode).toBe(200);
        const body = ok.json();
        expect(body).toMatchObject({ status: 'ok', duckdb: 'ok', dataset: { source: 'synthetic' } });
        expect(body.dataset.manifest).toMatchObject({ schemaVersion: 1, seed: 3, games: 12 });
        expect(body.queries).toMatchObject({ maxConcurrent: 8, timeoutMs: 10_000 });

        vi.spyOn(runner, 'ping').mockRejectedValueOnce(new Error('duckdb gone'));
        const down = await app.inject({ method: 'GET', url: '/api/health?detail=1' });
        expect(down.statusCode).toBe(503);
        expect(down.json()).toMatchObject({ status: 'degraded', duckdb: 'unreachable' });
      });
    });

    it('never overwrites a non-empty dir without a manifest and logs/serves per AUTO_SEED policy', async () => {
      const junk = path.join(os.tmpdir(), `fulcrum-api-junk-${process.pid}-${Date.now()}`);
      fs.mkdirSync(junk, { recursive: true });
      fs.writeFileSync(path.join(junk, 'mine.txt'), 'keep');
      try {
        await expect(createServer({ dataDir: junk, autoSeed: true })).rejects.toThrow(/FORCE_RESEED=1/);
        expect(fs.readdirSync(junk)).toEqual(['mine.txt']);
        await expect(createServer({ dataDir: path.join(junk, 'sub'), autoSeed: false })).rejects.toThrow(/AUTO_SEED is disabled/);
      } finally {
        fs.rmSync(junk, { recursive: true, force: true });
      }
    });
  });

  describe('rate limiter keyed on the matched route (no URL-normalization bypass)', () => {
    const hammer = async (app: Awaited<ReturnType<typeof createServer>>['app'], url: string, n: number) => {
      const codes: number[] = [];
      for (let i = 0; i < n; i++) codes.push((await app.inject({ method: 'GET', url })).statusCode);
      return codes;
    };

    it.each([
      ['/api/meta'],
      ['//api/meta'],
      ['/%61pi/meta'],
      ['/api/%6deta'],
      ['/api//meta'],
      ['http://localhost/api/meta'],
      ['/api/meta?x=1'],
    ])('%s cannot dodge a limit of 3/min', async (url) => {
      await withServer({ rateLimitPerMin: 3 }, async ({ app }) => {
        const codes = await hammer(app, url, 8);
        expect(codes).toContain(429);
        expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(3);
      });
    });

    it('shares one bucket across URL spellings of the same route and exempts only the exact health route', async () => {
      await withServer({ rateLimitPerMin: 4 }, async ({ app }) => {
        const spellings = ['/api/meta', '/%61pi/meta', '/api/meta?a=1', '/api/meta', '/api/meta'];
        const codes: number[] = [];
        for (const u of spellings) codes.push((await app.inject({ method: 'GET', url: u })).statusCode);
        expect(codes.slice(0, 4).every((c) => c === 200)).toBe(true);
        expect(codes[4]).toBe(429);
        // health stays exempt even while the client is limited; its look-alikes are not exempt
        for (let i = 0; i < 10; i++) expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
        expect((await app.inject({ method: 'GET', url: '//api/health' })).statusCode).toBe(429);
        expect((await app.inject({ method: 'GET', url: '/api/health/' })).statusCode).not.toBe(200);
      });
    });

    it('429 responses carry CORS headers so browsers can read them', async () => {
      await withServer({ rateLimitPerMin: 1, corsOrigins: 'https://app.example.com/' }, async ({ app }) => {
        const headers = { origin: 'https://app.example.com' };
        await app.inject({ method: 'GET', url: '/api/meta', headers });
        const limited = await app.inject({ method: 'GET', url: '/api/meta', headers });
        expect(limited.statusCode).toBe(429);
        expect(limited.headers['access-control-allow-origin']).toBe('https://app.example.com');
      });
    });

    it('applies a stricter per-route limit to /api/nl-to-ast', async () => {
      await withServer({ rateLimitPerMin: 1000, nlRateLimitPerMin: 2 }, async ({ app }) => {
        const nl = () => app.inject({ method: 'GET', url: '/api/nl-to-ast?q=jokic' });
        expect((await nl()).statusCode).toBe(200);
        expect((await nl()).statusCode).toBe(200);
        expect((await nl()).statusCode).toBe(429);
        expect((await app.inject({ method: 'GET', url: '/api/meta' })).statusCode).toBe(200);
      });
      // default: a tenth of the global limit (min 1)
      await withServer({ rateLimitPerMin: 20 }, async ({ app }) => {
        const codes: number[] = [];
        for (let i = 0; i < 4; i++) codes.push((await app.inject({ method: 'GET', url: '/api/nl-to-ast?q=jokic' })).statusCode);
        expect(codes).toEqual([200, 200, 429, 429]);
      });
    });

    it('trusts X-Forwarded-For only when TRUST_PROXY is set (default: spoofed headers share one bucket)', async () => {
      const hit = (app: Awaited<ReturnType<typeof createServer>>['app'], ip: string) =>
        app.inject({ method: 'GET', url: '/api/meta', headers: { 'x-forwarded-for': ip } });
      await withServer({ rateLimitPerMin: 2 }, async ({ app }) => {
        const codes = [];
        for (let i = 0; i < 4; i++) codes.push((await hit(app, `10.1.1.${i}`)).statusCode);
        expect(codes).toEqual([200, 200, 429, 429]);
      });
      await withServer({ rateLimitPerMin: 2, trustProxy: true }, async ({ app }) => {
        const codes = [];
        for (let i = 0; i < 4; i++) codes.push((await hit(app, `10.1.1.${i}`)).statusCode);
        expect(codes).toEqual([200, 200, 200, 200]);
      });
    });

    it('bounds the limiter map and evicts the oldest window instead of growing', () => {
      const limiter = new FixedWindowRateLimiter(5, 60_000, 100);
      for (let i = 0; i < 10_000; i++) limiter.check(`ip-${i}`, 1_000 + i);
      expect(limiter.size).toBeLessThanOrEqual(100);
      expect(limiter.check('ip-9999', 20_000).allowed).toBe(true);
    });
  });

  describe('NL endpoint cache', () => {
    it('serves whitespace/case variants from one normalized-query cache entry', async () => {
      await withServer({ healthDetail: true }, async ({ app }) => {
        const a = await app.inject({ method: 'POST', url: '/api/nl-to-ast', payload: { query: 'Jokic with Murray' } });
        const b = await app.inject({ method: 'POST', url: '/api/nl-to-ast', payload: { query: '  jokic   WITH murray ' } });
        expect(a.statusCode).toBe(200);
        expect(b.json().ast.wowy).toEqual(a.json().ast.wowy);
        expect((await app.inject({ method: 'GET', url: '/api/health?detail=1' })).json().nlCache.size).toBe(1);
      });
    });
  });

  describe('config normalization', () => {
    it('PORT: blank -> default (never 0), invalid -> error', () => {
      expect(parsePort(undefined)).toBe(3001);
      expect(parsePort('')).toBe(3001);
      expect(parsePort('  ')).toBe(3001);
      expect(parsePort(' 8080 ')).toBe(8080);
      for (const bad of ['0', '70000', 'abc', '-1', '3001.5']) expect(() => parsePort(bad)).toThrow(/PORT/);
    });

    it('TRUST_PROXY: booleans, hop counts, CIDR lists; garbage rejected', () => {
      expect(parseTrustProxy(undefined)).toBe(false);
      expect(parseTrustProxy('')).toBe(false);
      expect(parseTrustProxy('false')).toBe(false);
      // bare `true` trusts every hop (any client can spoof its IP): refused unless explicitly acknowledged
      expect(() => parseTrustProxy(' TRUE ')).toThrow(/TRUST_PROXY_UNSAFE_ALLOW_ALL/);
      expect(parseTrustProxy(' TRUE ', { allowAll: true })).toBe(true);
      expect(parseTrustProxy('2')).toBe(2);
      expect(parseTrustProxy('10.0.0.0/8, loopback, 2001:db8::/32')).toEqual(['10.0.0.0/8', 'loopback', '2001:db8::/32']);
      expect(() => parseTrustProxy('evil;rm -rf')).toThrow(/TRUST_PROXY/);
    });

    it('CORS origins ignore trailing slashes; LLM_BASE_URL must be https (localhost may be http)', () => {
      expect(parseCorsOrigins('https://a.example/, https://b.example//')).toEqual(['https://a.example', 'https://b.example']);
      expect(validateLlmBaseUrl('https://api.openai.com/v1')).toBe('https://api.openai.com/v1');
      expect(validateLlmBaseUrl('http://localhost:11434/v1')).toBe('http://localhost:11434/v1');
      expect(validateLlmBaseUrl('http://127.0.0.1:8080/v1')).toBeTruthy();
      expect(() => validateLlmBaseUrl('http://api.example.com/v1')).toThrow(/https/);
      expect(() => validateLlmBaseUrl('ftp://x')).toThrow();
      expect(() => validateLlmBaseUrl('not a url')).toThrow(/LLM_BASE_URL/);
      expect(() => validateLlmBaseUrl('https://user:pw@api.example.com')).toThrow(/credentials/);
    });

    it('createServer refuses a plain-http remote LLM_BASE_URL', async () => {
      await expect(createServer({ dataDir: dir, llmApiKey: 'k', llmBaseUrl: 'http://evil.example/v1' })).rejects.toThrow(/https/);
    });
  });

  describe('shutdown lifecycle', () => {
    it('is re-entrant-safe, aborts boot work, and force-exits after the watchdog deadline', async () => {
      vi.useFakeTimers();
      try {
        const exits: number[] = [];
        let closes = 0;
        const hang = createShutdownController({
          close: () => {
            closes += 1;
            return new Promise<void>(() => undefined); // never resolves
          },
          exit: (c) => exits.push(c),
          forceExitMs: 10_000,
        });
        expect(hang.signal.aborted).toBe(false);
        void hang.shutdown('SIGTERM');
        void hang.shutdown('SIGINT'); // second signal while shutting down
        void hang.shutdown('SIGTERM');
        expect(closes).toBe(1);
        expect(hang.signal.aborted).toBe(true);
        expect(hang.isShuttingDown).toBe(true);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(exits).toEqual([]);
        await vi.advanceTimersByTimeAsync(2);
        expect(exits).toEqual([1]);

        const exits2: number[] = [];
        const clean = createShutdownController({ close: async () => undefined, exit: (c) => exits2.push(c) });
        await clean.shutdown('SIGTERM');
        expect(exits2).toEqual([0]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
