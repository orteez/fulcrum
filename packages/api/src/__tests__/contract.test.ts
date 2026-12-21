import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { encodeAstToUrlParam } from '@fulcrum/core';
import { writeDatasetToParquet } from '@fulcrum/engine';
import { createServer, type FulcrumServerContext } from '../app.js';
import { buildOpenApiDocument, renderOpenApi } from '../openapi.js';
import { createSpecValidator } from '../openapi-validate.js';
import { parseExposition } from '../metrics.js';
import { readEdgeEnv } from '../config.js';

const ast = {
  version: 1,
  sport: 'nba',
  subjectPlayerId: 'nikola_jokic',
  wowy: { withIds: ['jamal_murray'], withoutIds: [] },
  minPossessions: 10,
  customMetrics: [],
};
const emptyAst = { ...ast, filter: { type: 'range', field: 'score_diff', min: 1000 } };
const param = (a: unknown) => encodeURIComponent(encodeAstToUrlParam(a as never));

/** RFC 4180 parser (CRLF rows, quoted cells with doubled quotes). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let k = 0; k < text.length; k++) {
    const ch = text[k] as string;
    if (quoted) {
      if (ch === '"' && text[k + 1] === '"') { cell += '"'; k++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\r' && text[k + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; k++; }
    else cell += ch;
  }
  return rows;
}

describe('public API contract: OpenAPI, export, metrics (ADR-0027)', () => {
  const dir = path.join(os.tmpdir(), `fulcrum-api-contract-${process.pid}-${Date.now()}`);
  let ctx: FulcrumServerContext;
  let validator: ReturnType<typeof createSpecValidator>;
  let spec: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

  beforeAll(async () => {
    await writeDatasetToParquet(dir, { games: 12, seed: 3 });
    ctx = await createServer({
      dataDir: dir,
      autoSeed: false,
      healthDetail: true,
      metricsEnabled: true,
      metricsToken: 's3cret',
      exportMaxRows: 500,
    });
    spec = (await ctx.app.inject({ method: 'GET', url: '/api/openapi.json' })).json();
    validator = createSpecValidator(spec);
  });
  afterAll(async () => {
    await ctx?.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('OpenAPI', () => {
    it('is OpenAPI 3.1, cacheable, and supports conditional GET', async () => {
      const res = await ctx.app.inject({ method: 'GET', url: '/api/openapi.json' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toContain('max-age');
      expect(res.headers['x-request-id']).toBeTruthy();
      expect(spec.openapi).toBe('3.1.0');
      const again = await ctx.app.inject({ method: 'GET', url: '/api/openapi.json', headers: { 'if-none-match': String(res.headers['etag']) } });
      expect(again.statusCode).toBe(304);
    });

    it('documents every registered API route and nothing that is not registered', () => {
      const registered = ctx.routes
        .filter((r) => (r.url.startsWith('/api/') || r.url === '/metrics') && r.method !== 'HEAD' && r.method !== 'OPTIONS')
        .map((r) => `${r.method.toLowerCase()} ${r.url}`)
        .sort();
      expect(registered.length).toBeGreaterThanOrEqual(13);
      const documented = Object.entries(spec['paths'] as Record<string, Record<string, unknown>>)
        .flatMap(([url, ops]) => Object.keys(ops).map((m) => `${m} ${url}`))
        .sort();
      expect(documented).toEqual(registered);
    });

    it('declares the error responses, x-request-id and Retry-After', () => {
      for (const code of ['400', '413', '429', '500', '503', '504']) {
        expect(spec['components'].responses[`Error${code}`].content['application/json'].schema.$ref).toBe('#/components/schemas/ErrorResponse');
        expect(spec['components'].responses[`Error${code}`].headers['x-request-id']).toBeTruthy();
      }
      expect(spec['components'].responses.Error429.headers['retry-after']).toBeTruthy();
      expect(spec['components'].responses.Error503.headers['retry-after']).toBeTruthy();
    });

    it('generates QueryAST from the Zod schema (limits and recursion survive)', () => {
      const q = spec['components'].schemas.QueryAST;
      expect(q.properties.wowy.properties.withIds.maxItems).toBe(30);
      expect(q.required).toContain('subjectPlayerId');
      expect(validator.validateComponent('QueryAST', ast).ok).toBe(true);
      expect(validator.validateComponent('QueryAST', { ...ast, subjectPlayerId: 'bad id!' }).ok).toBe(false);
      const nested = { ...ast, filter: { type: 'group', op: 'AND', children: [{ type: 'not', child: { type: 'context', flag: 'clutch', value: true } }] } };
      expect(validator.validateComponent('QueryAST', nested).ok).toBe(true);
    });

    const check = (name: string, body: unknown) => {
      const r = validator.validateComponent(name, body);
      expect(r.error ?? '').toBe('');
    };

    it('real 200 responses validate against their documented schemas', async () => {
      const health = (await ctx.app.inject({ method: 'GET', url: '/api/health' })).json();
      check('HealthResponse', health);
      check('HealthResponse', (await ctx.app.inject({ method: 'GET', url: '/api/health?detail=1' })).json());
      check('MetaResponse', (await ctx.app.inject({ method: 'GET', url: '/api/meta' })).json());
      const q = await ctx.app.inject({ method: 'POST', url: '/api/query', payload: ast });
      check('QueryResult', q.json());
      check('QueryResult', (await ctx.app.inject({ method: 'GET', url: `/api/query?ast=${param(ast)}` })).json());
      check('QueryResult', (await ctx.app.inject({ method: 'POST', url: '/api/query', payload: emptyAst })).json());
      check('ChemistryGraphData', (await ctx.app.inject({ method: 'POST', url: '/api/chemistry', payload: ast })).json());
      check('StintRibbonData', (await ctx.app.inject({ method: 'POST', url: '/api/ribbons', payload: ast })).json());
      check('StintRibbonData', (await ctx.app.inject({ method: 'GET', url: `/api/ribbons?ast=${param(ast)}` })).json());
      // LLM unconfigured: deterministic fallback, both a clear parse and a needs_input parse.
      const nl = (await ctx.app.inject({ method: 'POST', url: '/api/nl-to-ast', payload: { query: 'Jokic with Murray' } })).json();
      expect(nl.mode).toBe('deterministic');
      check('NlCompileResponse', nl);
      const none = (await ctx.app.inject({ method: 'GET', url: '/api/nl-to-ast?q=hello%20world' })).json();
      expect(none.ast).toBeNull();
      check('NlCompileResponse', none);
    });

    it('negative control: the validator rejects drifted shapes', async () => {
      const q = (await ctx.app.inject({ method: 'POST', url: '/api/query', payload: ast })).json();
      const { deltaHalos: _drop, ...missing } = q;
      expect(validator.validateComponent('QueryResult', missing).ok).toBe(false);
      expect(validator.validateComponent('QueryResult', { ...q, deltaHalos: { ...q.deltaHalos, netRtg: { ...q.deltaHalos.netRtg, distinguishable: 'yes' } } }).ok).toBe(false);
      expect(validator.validateComponent('QueryResult', { ...q, metricScopes: { ...q.metricScopes, rimFreq: 'galaxy' } }).ok).toBe(false);
      expect(validator.validateComponent('ErrorResponse', { message: 'x' }).ok).toBe(false);
    });

    it('error bodies validate as ErrorResponse (400 bad AST, 400 bad body, 404 is not documented)', async () => {
      for (const res of [
        await ctx.app.inject({ method: 'POST', url: '/api/query', payload: { nope: 1 } }),
        await ctx.app.inject({ method: 'POST', url: '/api/nl-to-ast', payload: { query: '' } }),
        await ctx.app.inject({ method: 'GET', url: '/api/export?kind=nope' }),
      ]) {
        expect(res.statusCode).toBe(400);
        check('ErrorResponse', res.json());
      }
    });

    it('buildOpenApiDocument hides /metrics unless it is enabled', () => {
      expect(buildOpenApiDocument({ metricsEnabled: false })['paths']).not.toHaveProperty('/metrics');
      expect(renderOpenApi().etag).toMatch(/^"[0-9a-f]{16}"$/);
    });
  });

  describe('export', () => {
    it('CSV round-trips the JSON result numerically, with intervals and empty-not-zero cells', async () => {
      const json = (await ctx.app.inject({ method: 'POST', url: '/api/query', payload: ast })).json();
      const res = await ctx.app.inject({ method: 'POST', url: '/api/export?kind=query&format=csv', payload: ast });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['content-disposition']).toMatch(/^attachment; filename="fulcrum-query-nikola_jokic-[0-9a-f]{8}\.csv"$/);
      const [header, ...rows] = parseCsv(res.body) as [string[], ...string[][]];
      for (const col of ['se', 'ci95Low', 'ci95High', 'distinguishable', 'noData', 'scope', 'warnings']) expect(header).toContain(col);
      expect(rows).toHaveLength(8);
      const at = (r: string[], c: string) => r[header.indexOf(c)] as string;
      for (const r of rows) {
        const metric = at(r, 'metric');
        const h = json.deltaHalos[metric];
        expect(at(r, 'noData')).toBe(String(h.noData));
        expect(at(r, 'distinguishable')).toBe(String(h.distinguishable));
        expect(at(r, 'scope')).toBe(json.metricScopes[metric]);
        for (const [col, v] of [['delta', h.delta], ['se', h.se], ['ci95Low', h.ciLow], ['ci95High', h.ciHigh], ['cohortA', json.cohortA[metric]], ['cohortB', json.cohortB[metric]]] as const) {
          if (!h.noData) expect(Number(at(r, col))).toBeCloseTo(v, 9);
        }
        expect(at(r, 'warnings')).toBe(json.warnings.join(' | '));
      }
    });

    it('exports no-data cohorts as EMPTY cells with noData=true and never distinguishable', async () => {
      const res = await ctx.app.inject({ method: 'POST', url: '/api/export?kind=query&format=csv', payload: emptyAst });
      const [header, ...rows] = parseCsv(res.body) as [string[], ...string[][]];
      expect(rows.length).toBe(8);
      for (const r of rows) {
        const at = (c: string) => r[header.indexOf(c)];
        expect(at('noData')).toBe('true');
        expect(at('distinguishable')).toBe('false');
        for (const c of ['cohortA', 'cohortB', 'delta', 'se', 'ci95Low', 'ci95High', 'p']) expect(at(c)).toBe('');
      }
    });

    it('JSON format carries rows, columns, warnings and metric scopes', async () => {
      const res = await ctx.app.inject({ method: 'GET', url: `/api/export?kind=query&format=json&ast=${param(ast)}` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.rows).toHaveLength(8);
      expect(body.rows[0]).toHaveProperty('ci95Low');
      expect(body.extra.metricScopes.rimFreq).toMatch(/team|subject/);
      expect(Array.isArray(body.warnings)).toBe(true);
    });

    it('chemistry and ribbons export too (default format csv)', async () => {
      const chem = await ctx.app.inject({ method: 'POST', url: '/api/export?kind=chemistry', payload: ast });
      const [h, ...rows] = parseCsv(chem.body) as [string[], ...string[][]];
      expect(rows.length).toBeGreaterThan(0);
      for (const c of ['netRtgDelta', 'se', 'ci95Low', 'ci95High', 'distinguishable', 'noData', 'lowSample']) expect(h).toContain(c);
      const graph = (await ctx.app.inject({ method: 'POST', url: '/api/chemistry', payload: ast })).json();
      expect(rows).toHaveLength(graph.edges.length);
      const rib = await ctx.app.inject({ method: 'POST', url: '/api/export?kind=ribbons&format=csv', payload: { ast } });
      expect(rib.statusCode).toBe(200);
      expect(parseCsv(rib.body)[0]).toContain('matchesCohortA');
    });

    it('Parquet reads back through DuckDB with typed interval columns and NULL for no data', async () => {
      const json = (await ctx.app.inject({ method: 'POST', url: '/api/query', payload: ast })).json();
      const res = await ctx.app.inject({ method: 'POST', url: '/api/export?kind=query&format=parquet', payload: ast });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('application/vnd.apache.parquet');
      const file = path.join(dir, 'roundtrip.parquet');
      fs.writeFileSync(file, res.rawPayload);
      expect(res.rawPayload.subarray(0, 4).toString()).toBe('PAR1');
      const inst = await DuckDBInstance.create(':memory:');
      try {
        const conn = await inst.connect();
        const read = await conn.runAndReadAll(`SELECT * FROM read_parquet('${file}') ORDER BY metric`);
        const out = read.getRowObjects() as Array<Record<string, unknown>>;
        expect(out).toHaveLength(8);
        expect(Object.keys(out[0] as object)).toEqual(expect.arrayContaining(['se', 'ci95Low', 'ci95High', 'distinguishable', 'noData']));
        const net = out.find((r) => r['metric'] === 'netRtg') as Record<string, unknown>;
        expect(Number(net['delta'])).toBeCloseTo(json.deltaHalos.netRtg.delta, 9);
        expect(Number(net['ci95Low'])).toBeCloseTo(json.deltaHalos.netRtg.ciLow, 9);
        expect(net['distinguishable']).toBe(json.deltaHalos.netRtg.distinguishable);
        conn.closeSync();
        const emptyRes = await ctx.app.inject({ method: 'POST', url: '/api/export?kind=query&format=parquet', payload: emptyAst });
        fs.writeFileSync(file, emptyRes.rawPayload);
        const c2 = await inst.connect();
        const e = (await c2.runAndReadAll(`SELECT count(*) AS n, count(delta) AS nd, bool_and(noData) AS nodata FROM read_parquet('${file}')`)).getRowObjects()[0] as Record<string, unknown>;
        expect(Number(e['n'])).toBe(8);
        expect(Number(e['nd'])).toBe(0);
        expect(e['nodata']).toBe(true);
        c2.closeSync();
      } finally {
        inst.closeSync();
      }
    });

    it('rejects bad selectors (400) and over-cap exports (413)', async () => {
      expect((await ctx.app.inject({ method: 'POST', url: '/api/export?kind=query&format=xml', payload: ast })).statusCode).toBe(400);
      expect((await ctx.app.inject({ method: 'POST', url: '/api/export?format=csv', payload: ast })).statusCode).toBe(400);
      expect((await ctx.app.inject({ method: 'POST', url: '/api/export?kind=query', payload: [1, 2] })).statusCode).toBe(400);
      const tiny = await createServer({ dataDir: dir, autoSeed: false, exportMaxRows: 3 });
      try {
        const res = await tiny.app.inject({ method: 'POST', url: '/api/export?kind=query', payload: ast });
        expect(res.statusCode).toBe(413);
        expect(res.json().error).toMatch(/EXPORT_MAX_ROWS/);
      } finally {
        await tiny.app.close();
      }
    });

    it('uses a strict limiter bucket like nl-to-ast', async () => {
      const limited = await createServer({ dataDir: dir, autoSeed: false, rateLimitPerMin: 20, exportRateLimitPerMin: 2 });
      try {
        const codes: number[] = [];
        for (let k = 0; k < 4; k++) codes.push((await limited.app.inject({ method: 'GET', url: `/%61pi/export?kind=query&ast=${param(ast)}` })).statusCode);
        expect(codes).toEqual([200, 200, 429, 429]);
      } finally {
        await limited.app.close();
      }
      await expect(createServer({ dataDir: dir, autoSeed: false, rateLimitPerMin: 10, exportRateLimitPerMin: 0 })).rejects.toThrow(/EXPORT_RATE_LIMIT_PER_MIN/);
    });

    it('parses the new env vars with the shared fail-fast policy', () => {
      expect(readEdgeEnv({ EXPORT_MAX_ROWS: ' 50 ', METRICS_ENABLED: '1', METRICS_TOKEN: ' tok ' })).toMatchObject({ exportMaxRows: 50, metricsEnabled: true, metricsToken: 'tok' });
      expect(readEdgeEnv({ EXPORT_MAX_ROWS: '', METRICS_TOKEN: '  ' }).exportMaxRows).toBeUndefined();
      expect(() => readEdgeEnv({ EXPORT_MAX_ROWS: '0' })).toThrow(/EXPORT_MAX_ROWS/);
    });
  });

  describe('metrics', () => {
    const auth = { authorization: 'Bearer s3cret' };

    it('requires the bearer token when METRICS_TOKEN is set', async () => {
      expect((await ctx.app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(401);
      expect((await ctx.app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
      expect((await ctx.app.inject({ method: 'GET', url: '/metrics', headers: auth })).statusCode).toBe(200);
    });

    it('is absent unless METRICS_ENABLED', async () => {
      const off = await createServer({ dataDir: dir, autoSeed: false });
      try {
        expect(off.routes.some((r) => r.url === '/metrics')).toBe(false);
        expect((await off.app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(404);
      } finally {
        await off.app.close();
      }
    });

    it('exposes the required families in parseable exposition format', async () => {
      await ctx.app.inject({ method: 'POST', url: '/api/query', payload: ast });
      const res = await ctx.app.inject({ method: 'GET', url: '/metrics', headers: auth });
      expect(res.headers['content-type']).toContain('text/plain');
      const samples = parseExposition(res.body);
      const names = new Set(samples.map((s) => s.name));
      for (const n of [
        'fulcrum_http_requests_total', 'fulcrum_http_request_duration_seconds_bucket', 'fulcrum_http_request_duration_seconds_count',
        'fulcrum_governor_in_flight', 'fulcrum_governor_queued', 'fulcrum_governor_shed_total', 'fulcrum_governor_timeouts_total',
        'fulcrum_cache_hits_total', 'fulcrum_cache_misses_total', 'fulcrum_cache_bytes', 'fulcrum_dataset_info', 'process_resident_memory_bytes',
        'fulcrum_rate_limit_rejections_total',
      ]) {
        if (n === 'fulcrum_rate_limit_rejections_total') continue; // series appear only after a 429
        expect(names, n).toContain(n);
      }
      const info = samples.find((s) => s.name === 'fulcrum_dataset_info');
      expect(info?.labels['source']).toBe('synthetic');
      expect(info?.labels['generator_version']).toBeTruthy();
      const q = samples.find((s) => s.name === 'fulcrum_http_requests_total' && s.labels['route'] === '/api/query' && s.labels['method'] === 'POST');
      expect(q?.labels['status_class']).toBe('2xx');
      expect(res.body).toMatch(/# TYPE fulcrum_http_request_duration_seconds histogram/);
    });

    it('URL spelling variants never create new route label values (cardinality bounded)', async () => {
      const routeLabels = async () => {
        const body = (await ctx.app.inject({ method: 'GET', url: '/metrics', headers: auth })).body;
        return new Set(parseExposition(body).map((s) => s.labels['route']).filter((r): r is string => r !== undefined));
      };
      await ctx.app.inject({ method: 'POST', url: '/api/query', payload: ast });
      const before = await routeLabels();
      for (const url of ['//api/query', '/%61pi/query', '/api/query/', '/api/nope-1', `/api/${'x'.repeat(40)}`, '/zzz?x=1', '/%2e%2e/api/query']) {
        await ctx.app.inject({ method: 'POST', url, payload: ast });
      }
      await ctx.app.inject({ method: 'GET', url: 'http://evil.example/api/query?ast=zz' });
      const after = await routeLabels();
      const added = [...after].filter((r) => !before.has(r));
      expect(added.every((r) => r === 'unmatched' || r === 'static')).toBe(true);
      expect(after.size).toBeLessThanOrEqual(before.size + 1);
      const all = [...after];
      expect(all.every((r) => r === 'unmatched' || r === 'static' || ctx.routes.some((x) => x.url === r))).toBe(true);
      // Spellings that normalise onto a real route are counted AS that route.
      expect(all).toContain('/api/query');
      expect(all.join(' ')).not.toMatch(/evil|%61|zzz|nope/);
    });

    it('static assets and the SPA fallback share ONE label value', async () => {
      const staticDir = path.join(dir, 'static-site');
      fs.mkdirSync(staticDir, { recursive: true });
      fs.writeFileSync(path.join(staticDir, 'index.html'), '<html></html>');
      fs.writeFileSync(path.join(staticDir, 'app.js'), '1');
      const s = await createServer({ dataDir: dir, autoSeed: false, metricsEnabled: true, staticDir });
      try {
        for (const url of ['/', '/app.js', '/some/spa/route', '/api/missing']) await s.app.inject({ method: 'GET', url });
        const routes = new Set(parseExposition((await s.app.inject({ method: 'GET', url: '/metrics' })).body).map((x) => x.labels['route']).filter(Boolean));
        for (const r of routes) expect(['static', 'unmatched', '/metrics']).toContain(r);
      } finally {
        await s.app.close();
      }
    });

    it('counts 429s per matched route', async () => {
      const limited = await createServer({ dataDir: dir, autoSeed: false, metricsEnabled: true, rateLimitPerMin: 1 });
      try {
        await limited.app.inject({ method: 'GET', url: '/api/meta' });
        const second = await limited.app.inject({ method: 'GET', url: '/api/meta' });
        expect(second.statusCode).toBe(429);
        const samples = parseExposition((await limited.app.inject({ method: 'GET', url: '/metrics' })).body);
        const rl = samples.find((s) => s.name === 'fulcrum_rate_limit_rejections_total');
        expect(rl?.labels['route']).toBe('/api/meta');
        expect(rl?.value).toBeGreaterThanOrEqual(1);
      } finally {
        await limited.app.close();
      }
    });
  });
});
