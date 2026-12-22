import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { encodeAstToUrlParam, QueryASTSchema } from '@fulcrum/core';
import { writeDatasetToParquet } from '@fulcrum/engine';
import { createServer, type CreateServerOptions } from '../app.js';
import { classifyError } from '../errors.js';
import { parseTrustProxy, readEdgeEnv, resolveBodyLimit, MAX_BODY_LIMIT_BYTES } from '../config.js';
import { FixedWindowRateLimiter, rateLimitKey } from '../rate-limit.js';

/**
 * Engine/API robustness defects found by the independent review (ADR-0015 / ADR-0017 / ADR-0018 amendments).
 */
const baseAst = {
  version: 1,
  sport: 'nba',
  subjectPlayerId: 'nikola_jokic',
  wowy: { withIds: ['jamal_murray'], withoutIds: [] },
  minPossessions: 10,
  customMetrics: [],
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('@fulcrum/api robustness amendments', () => {
  const dir = path.join(os.tmpdir(), `fulcrum-api-robust-${process.pid}-${Date.now()}`);
  beforeAll(async () => {
    await writeDatasetToParquet(dir, { games: 12, seed: 3 });
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  afterEach(() => vi.unstubAllGlobals());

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

  describe('repeated / structured ast query parameters (was a 500)', () => {
    const token = encodeAstToUrlParam(QueryASTSchema.parse(baseAst));
    it.each(['query', 'chemistry', 'ribbons'])('GET /api/%s with ?ast=a&ast=b and ?ast[x]=1 is a 400, never a 500', async (endpoint) => {
      await withServer({}, async ({ app }) => {
        for (const qs of [`ast=${token}&ast=${token}`, `ast=a&ast=b`, `ast[x]=1`, `ast=${token}&ast=`]) {
          const res = await app.inject({ method: 'GET', url: `/api/${endpoint}?${qs}` });
          expect(res.statusCode, qs).toBe(400);
          expect(res.json().error).toMatch(/ast/);
        }
        // the well-formed single parameter still works
        expect((await app.inject({ method: 'GET', url: `/api/${endpoint}?ast=${token}` })).statusCode).toBe(200);
      });
    });

    it('ribbons rejects an array gameId and the codec itself tolerates non-string input', async () => {
      await withServer({}, async ({ app }) => {
        const res = await app.inject({ method: 'GET', url: `/api/ribbons?ast=${token}&gameId=a&gameId=b` });
        expect(res.statusCode).toBe(400);
      });
      const { decodeAstFromUrlParam } = await import('@fulcrum/core');
      for (const bad of [['a', 'b'], { x: 1 }, 5, null, undefined, true]) expect(decodeAstFromUrlParam(bad)).toBeNull();
    });
  });

  describe('governor over HTTP: 504 on deadline, 503 on queue wait, client abort', () => {
    it.each([
      ['chemistry', 'POST', '/api/chemistry'],
      ['ribbons', 'POST', '/api/ribbons'],
      ['query', 'POST', '/api/query'],
    ])('a %s statement hitting the governor timeout answers 504 (no 500, no leaked detail)', async (_n, method, url) => {
      await withServer({ runnerOptions: { governor: { timeoutMs: 1 }, cacheSize: 0 } }, async ({ app, runner }) => {
        const res = await app.inject({ method: method as 'POST', url, payload: baseAst });
        expect(res.statusCode).toBe(504);
        expect(res.json()).toEqual({ error: 'Query timed out' });
        expect(res.payload).not.toMatch(/SELECT|parquet|stack/i);
        expect(runner.governorStats().timeouts).toBeGreaterThanOrEqual(1);
        expect(runner.governorStats().active).toBe(0);
      });
    });

    it('a request that cannot get a slot within MAX_QUEUE_WAIT_MS answers 503 + Retry-After (not an unbounded wait)', async () => {
      await withServer(
        { runnerOptions: { governor: { maxConcurrent: 1, maxQueued: 8, maxQueueWaitMs: 60, timeoutMs: 10_000 }, cacheSize: 0 } },
        async ({ app, runner }) => {
          let release!: () => void;
          const gate = new Promise<void>((r) => (release = r));
          const holder = runner.runGoverned(() => gate);
          await sleep(5);
          const t0 = performance.now();
          const res = await app.inject({ method: 'POST', url: '/api/query', payload: baseAst });
          expect(res.statusCode).toBe(503);
          expect(res.headers['retry-after']).toBe('1');
          expect(performance.now() - t0).toBeLessThan(2_000);
          expect(runner.governorStats()).toMatchObject({ queued: 0, rejected: 1 });
          release();
          await holder;
          // once the slot frees, the same request succeeds
          expect((await app.inject({ method: 'POST', url: '/api/query', payload: baseAst })).statusCode).toBe(200);
        },
      );
    });

    it('a client that disconnects while queued frees its queue slot (real socket)', async () => {
      await withServer(
        { runnerOptions: { governor: { maxConcurrent: 1, maxQueued: 4, maxQueueWaitMs: 30_000, timeoutMs: 10_000 }, cacheSize: 0 } },
        async ({ app, runner }) => {
          let release!: () => void;
          const gate = new Promise<void>((r) => (release = r));
          const holder = runner.runGoverned(() => gate);
          await app.listen({ port: 0, host: '127.0.0.1' });
          const { port } = app.server.address() as { port: number };

          const body = JSON.stringify(baseAst);
          const req = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/api/query',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
          });
          req.on('error', () => undefined);
          req.end(body);

          const waitFor = async (cond: () => boolean, ms = 5_000) => {
            const end = Date.now() + ms;
            while (!cond() && Date.now() < end) await sleep(10);
            return cond();
          };
          expect(await waitFor(() => runner.governorStats().queued === 1)).toBe(true);
          req.destroy(); // the client goes away
          expect(await waitFor(() => runner.governorStats().queued === 0)).toBe(true);
          expect(runner.governorStats()).toMatchObject({ aborted: 1, active: 1 });
          // the abandoned request never ran: releasing the slot leaves nothing behind
          release();
          await holder;
          expect(await waitFor(() => runner.governorStats().active === 0)).toBe(true);
          expect(runner.cacheStats().misses).toBe(0);
        },
      );
    });

    it('classifyError maps a cancelled request to 499 (not a server fault)', () => {
      return import('@fulcrum/engine').then(({ QueryAbortedError }) => {
        expect(classifyError(new QueryAbortedError())).toMatchObject({ statusCode: 499, isServerFault: false });
      });
    });
  });

  describe('/api/health stays cheap and minimal', () => {
    it('default body is {status, dataset.source} only; ?detail=1 is ignored unless HEALTH_DETAIL is enabled', async () => {
      await withServer({}, async ({ app }) => {
        for (const url of ['/api/health', '/api/health?detail=1']) {
          const res = await app.inject({ method: 'GET', url });
          expect(res.statusCode).toBe(200);
          expect(res.json()).toEqual({ status: 'ok', dataset: { source: 'synthetic' } });
        }
      });
    });

    it('detail (cache, governor, manifest, warnings) only with healthDetail=true AND ?detail=1', async () => {
      await withServer({ healthDetail: true }, async ({ app }) => {
        expect(Object.keys((await app.inject({ method: 'GET', url: '/api/health' })).json())).toEqual(['status', 'dataset']);
        const body = (await app.inject({ method: 'GET', url: '/api/health?detail=1' })).json();
        expect(body).toMatchObject({ status: 'ok', duckdb: 'ok', dataset: { source: 'synthetic', warnings: [] } });
        expect(body.cache).toBeDefined();
        expect(body.queries).toMatchObject({ maxQueueWaitMs: 5_000 });
        expect(body.dataset.manifest).toMatchObject({ games: 12 });
      });
    });

    it('reuses one SELECT 1 for the probe TTL so probes cannot open unbounded DuckDB connections', async () => {
      await withServer({ healthProbeTtlMs: 150 }, async ({ app, runner }) => {
        const ping = vi.spyOn(runner, 'ping');
        const burst = await Promise.all(Array.from({ length: 40 }, () => app.inject({ method: 'GET', url: '/api/health' })));
        expect(burst.every((r) => r.statusCode === 200)).toBe(true);
        for (let i = 0; i < 10; i++) await app.inject({ method: 'GET', url: '/api/health' });
        expect(ping).toHaveBeenCalledTimes(1);
        await sleep(200);
        await app.inject({ method: 'GET', url: '/api/health' });
        expect(ping).toHaveBeenCalledTimes(2);
      });
    });

    it('stays exempt from rate limiting while detail is off', async () => {
      await withServer({ rateLimitPerMin: 1 }, async ({ app }) => {
        for (let i = 0; i < 5; i++) expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
      });
    });
  });

  describe('sport field is bounded and never echoed', () => {
    it('rejects an over-long or unknown sport with a 400 that does not contain it, and does not log it', async () => {
      const lines: string[] = [];
      const logStream = new Writable({
        write(chunk, _enc, cb) {
          lines.push(String(chunk));
          cb();
        },
      });
      await withServer({ logLevel: 'info', logStream }, async ({ app }) => {
        const long = 'LEAK-'.padEnd(5_000, 'x');
        const unknown = 'quidditch-SECRETSPORT';
        const attempts = [
          app.inject({ method: 'POST', url: '/api/query', payload: { ...baseAst, sport: long } }),
          app.inject({ method: 'POST', url: '/api/query', payload: { ...baseAst, sport: unknown } }),
          app.inject({ method: 'POST', url: '/api/nl-to-ast', payload: { query: 'jokic', sport: long } }),
          app.inject({ method: 'POST', url: '/api/nl-to-ast', payload: { query: 'jokic', sport: unknown } }),
          app.inject({ method: 'GET', url: `/api/meta?sport=${unknown}` }),
          app.inject({ method: 'GET', url: `/api/nl-to-ast?q=jokic&sport=${unknown}` }),
          app.inject({ method: 'GET', url: '/api/meta?sport=a&sport=b' }),
        ];
        for (const res of await Promise.all(attempts)) {
          expect(res.statusCode).toBe(400);
          expect(res.payload).not.toContain('LEAK-');
          expect(res.payload).not.toContain('SECRETSPORT');
          expect(res.payload.length).toBeLessThan(1_000);
        }
      });
      const logged = lines.join('');
      expect(logged).toContain('client error'); // requests were logged...
      expect(logged).not.toContain('LEAK-'); // ...but not the attacker-controlled value
      expect(logged).not.toContain('SECRETSPORT');
      expect(QueryASTSchema.safeParse({ ...baseAst, sport: 'x'.repeat(33) }).success).toBe(false);
      expect(QueryASTSchema.safeParse({ ...baseAst, sport: 'x'.repeat(32) }).success).toBe(true);
    });
  });

  describe('config: consistent fail-fast parsing', () => {
    it('BODY_LIMIT_BYTES: 0 / negative / garbage / above the cap are startup errors', async () => {
      for (const bad of ['0', '-1', '1.5', 'big', String(MAX_BODY_LIMIT_BYTES + 1)]) {
        expect(() => readEdgeEnv({ BODY_LIMIT_BYTES: bad }), bad).toThrow(/BODY_LIMIT_BYTES/);
      }
      expect(readEdgeEnv({ BODY_LIMIT_BYTES: ' 1024 ' }).bodyLimitBytes).toBe(1024);
      expect(readEdgeEnv({ BODY_LIMIT_BYTES: String(MAX_BODY_LIMIT_BYTES) }).bodyLimitBytes).toBe(MAX_BODY_LIMIT_BYTES);
      expect(readEdgeEnv({ BODY_LIMIT_BYTES: '  ' }).bodyLimitBytes).toBeUndefined();
      expect(() => resolveBodyLimit(0)).toThrow(/BODY_LIMIT_BYTES/);
      expect(() => resolveBodyLimit(MAX_BODY_LIMIT_BYTES + 1)).toThrow(/BODY_LIMIT_BYTES/);
      await expect(createServer({ dataDir: dir, bodyLimitBytes: 0 })).rejects.toThrow(/BODY_LIMIT_BYTES/);
    });

    it('NL_RATE_LIMIT_PER_MIN=0 cannot silently un-limit the paid endpoint while global limiting is on', async () => {
      expect(() => readEdgeEnv({ NL_RATE_LIMIT_PER_MIN: '0' })).toThrow(/NL_RATE_LIMIT_PER_MIN/);
      expect(readEdgeEnv({ NL_RATE_LIMIT_PER_MIN: '' }).nlRateLimitPerMin).toBeUndefined();
      await expect(createServer({ dataDir: dir, rateLimitPerMin: 100, nlRateLimitPerMin: 0 })).rejects.toThrow(/NL_RATE_LIMIT_PER_MIN/);
      // unset still inherits a tenth of the global limit
      await withServer({ rateLimitPerMin: 20 }, async ({ app }) => {
        const codes: number[] = [];
        for (let i = 0; i < 3; i++) codes.push((await app.inject({ method: 'GET', url: '/api/nl-to-ast?q=jokic' })).statusCode);
        expect(codes).toEqual([200, 200, 429]);
      });
      await expect(createServer({ dataDir: dir, rateLimitPerMin: -1 })).rejects.toThrow(/RATE_LIMIT_PER_MIN/);
    });

    it('engine env limits fail fast through the server too (QUERY_TIMEOUT_MS=0 is not silently 10s)', async () => {
      const prev = process.env['QUERY_TIMEOUT_MS'];
      process.env['QUERY_TIMEOUT_MS'] = '0';
      try {
        await expect(createServer({ dataDir: dir })).rejects.toThrow(/QUERY_TIMEOUT_MS/);
      } finally {
        if (prev === undefined) delete process.env['QUERY_TIMEOUT_MS'];
        else process.env['QUERY_TIMEOUT_MS'] = prev;
      }
    });

    it('bare TRUST_PROXY=true is refused unless TRUST_PROXY_UNSAFE_ALLOW_ALL=1', () => {
      expect(() => readEdgeEnv({ TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY_UNSAFE_ALLOW_ALL/);
      expect(readEdgeEnv({ TRUST_PROXY: 'true', TRUST_PROXY_UNSAFE_ALLOW_ALL: '1' }).trustProxy).toBe(true);
      expect(() => readEdgeEnv({ TRUST_PROXY: 'true', TRUST_PROXY_UNSAFE_ALLOW_ALL: 'maybe' })).toThrow(/TRUST_PROXY_UNSAFE_ALLOW_ALL/);
      expect(readEdgeEnv({ TRUST_PROXY: '1' }).trustProxy).toBe(1);
      expect(readEdgeEnv({ TRUST_PROXY: '10.0.0.0/8' }).trustProxy).toEqual(['10.0.0.0/8']);
      expect(readEdgeEnv({}).trustProxy).toBe(false);
      expect(parseTrustProxy('true', { allowAll: true })).toBe(true);
    });

    it('HEALTH_DETAIL is parsed as a boolean flag', () => {
      expect(readEdgeEnv({ HEALTH_DETAIL: '1' }).healthDetail).toBe(true);
      expect(readEdgeEnv({ HEALTH_DETAIL: '' }).healthDetail).toBeUndefined();
      expect(() => readEdgeEnv({ HEALTH_DETAIL: 'sure' })).toThrow(/HEALTH_DETAIL/);
    });
  });

  describe('rate limiter keys and bounded map', () => {
    it('groups IPv6 clients by /64 and collapses IPv4-mapped addresses', () => {
      expect(rateLimitKey('203.0.113.9')).toBe('203.0.113.9');
      expect(rateLimitKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
      const a = rateLimitKey('2001:db8:abcd:12::1');
      expect(a).toBe('2001:db8:abcd:12::/64');
      expect(rateLimitKey('2001:db8:abcd:12:ffff:ffff:ffff:ffff')).toBe(a);
      expect(rateLimitKey('2001:0db8:abcd:0012:0000:0000:0000:0001')).toBe(a);
      expect(rateLimitKey('2001:db8:abcd:13::1')).not.toBe(a);
      expect(rateLimitKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
      expect(rateLimitKey('::1')).toBe('0:0:0:0::/64');
      expect(rateLimitKey('not an ip')).toBe('not an ip');
    });

    it('rotating addresses inside one IPv6 /64 share a single bucket end to end', async () => {
      await withServer({ rateLimitPerMin: 2, trustProxy: 1 }, async ({ app }) => {
        const codes: number[] = [];
        for (let i = 0; i < 4; i++) {
          codes.push((await app.inject({ method: 'GET', url: '/api/meta', headers: { 'x-forwarded-for': `2001:db8:1:2::${i + 1}` } })).statusCode);
        }
        expect(codes).toEqual([200, 200, 429, 429]);
        // a different /64 is a different client
        expect((await app.inject({ method: 'GET', url: '/api/meta', headers: { 'x-forwarded-for': '2001:db8:1:3::1' } })).statusCode).toBe(200);
      });
    });

    it('TRUST_PROXY=<hop count> really trusts that many hops (Fastify itself fails closed on numbers)', async () => {
      // one proxy hop: the client address is the LAST X-Forwarded-For entry; earlier (spoofed) ones are ignored
      await withServer({ rateLimitPerMin: 2, trustProxy: 1 }, async ({ app }) => {
        const hit = (xff: string) => app.inject({ method: 'GET', url: '/api/meta', headers: { 'x-forwarded-for': xff } });
        expect((await hit('9.9.9.9, 10.1.1.1')).statusCode).toBe(200);
        expect((await hit('8.8.8.8, 10.1.1.1')).statusCode).toBe(200);
        expect((await hit('7.7.7.7, 10.1.1.1')).statusCode).toBe(429); // same real client, spoofed prefix did not help
        expect((await hit('7.7.7.7, 10.1.1.2')).statusCode).toBe(200); // another real client
      });
      // hop count 0 / unset: X-Forwarded-For is never trusted
      await withServer({ rateLimitPerMin: 2 }, async ({ app }) => {
        const codes: number[] = [];
        for (let i = 0; i < 3; i++) codes.push((await app.inject({ method: 'GET', url: '/api/meta', headers: { 'x-forwarded-for': `5.5.5.${i}` } })).statusCode);
        expect(codes).toEqual([200, 200, 429]);
      });
    });

    it('a flood of fresh keys cannot evict an actively limited client (its limit is not reset)', () => {
      const limiter = new FixedWindowRateLimiter(3, 60_000, 50);
      const t = 1_000;
      for (let i = 0; i < 4; i++) limiter.check('attacker', t + i);
      expect(limiter.check('attacker', t + 5).allowed).toBe(false);
      for (let i = 0; i < 10_000; i++) limiter.check(`noise-${i}`, t + 10 + i);
      expect(limiter.size).toBeLessThanOrEqual(51);
      expect(limiter.check('attacker', t + 20_000).allowed).toBe(false); // still limited, was NOT evicted
      // window expiry still releases it
      expect(limiter.check('attacker', t + 61_000).allowed).toBe(true);
    });

    it('when every tracked key is limited, new keys share one overflow bucket instead of evicting', () => {
      const limiter = new FixedWindowRateLimiter(1, 60_000, 4);
      for (let k = 0; k < 4; k++) for (let i = 0; i < 3; i++) limiter.check(`k${k}`, 1_000);
      const decisions = Array.from({ length: 6 }, (_, i) => limiter.check(`new-${i}`, 1_100).allowed);
      expect(decisions).toEqual([true, false, false, false, false, false]); // shared bucket, limit 1
      expect(limiter.size).toBeLessThanOrEqual(5);
      for (let k = 0; k < 4; k++) expect(limiter.check(`k${k}`, 1_200).allowed).toBe(false);
    });
  });

  describe('NL single flight', () => {
    it('identical concurrent /api/nl-to-ast requests share one LLM call', async () => {
      let calls = 0;
      const content = JSON.stringify({ ...baseAst, wowy: { withIds: [], withoutIds: [] } });
      vi.stubGlobal('fetch', async () => {
        calls += 1;
        await sleep(80);
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
      await withServer({ llmApiKey: 'test-key' }, async ({ app }) => {
        const post = (q: string) => app.inject({ method: 'POST', url: '/api/nl-to-ast', payload: { query: q } });
        const results = await Promise.all([
          post('Jokic baseline'),
          post('  jokic   BASELINE '),
          post('jokic baseline'),
          post('Jokic baseline'),
          post('jokic baseline'),
        ]);
        expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
        expect(results.every((r) => r.json().mode === 'llm')).toBe(true);
        expect(calls).toBe(1);
        await post('Jokic baseline'); // now an LRU hit
        expect(calls).toBe(1);
        await post('a different question about jokic');
        expect(calls).toBe(2);
      });
    });

    it('a failing in-flight compile is not pinned: the next request retries', async () => {
      let calls = 0;
      vi.stubGlobal('fetch', async () => {
        calls += 1;
        await sleep(30);
        return new Response('nope', { status: 500 });
      });
      await withServer({ llmApiKey: 'test-key' }, async ({ app }) => {
        const post = () => app.inject({ method: 'POST', url: '/api/nl-to-ast', payload: { query: 'jokic with murray' } });
        const burst = await Promise.all([post(), post(), post()]);
        expect(calls).toBe(1);
        expect(burst.every((r) => r.statusCode === 200 && r.json().mode !== 'llm')).toBe(true); // deterministic fallback
        await post();
        expect(calls).toBe(2); // fallback results are never cached
      });
    });
  });
});
