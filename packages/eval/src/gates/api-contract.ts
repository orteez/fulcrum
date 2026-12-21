import { createServer, createSpecValidator, parseExposition } from '@fulcrum/api';
import { encodeAstToUrlParam } from '@fulcrum/core';

/** Mirrors `GateResult` in run-eval.ts (structural typing keeps this file independent of that one). */
export interface ApiContractGateResult {
  name: string;
  passed: boolean;
  metric: string;
  threshold: string;
  details?: Record<string, unknown>;
}

const AST = {
  version: 1,
  sport: 'nba',
  subjectPlayerId: 'nikola_jokic',
  wowy: { withIds: ['jamal_murray'], withoutIds: [] },
  minPossessions: 10,
  customMetrics: [],
};
const EMPTY_AST = { ...AST, filter: { type: 'range', field: 'score_diff', min: 1000 } };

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

/**
 * ADR-0027 gate: the OpenAPI document covers every registered route and its 200 shapes match real responses,
 * exports round-trip the JSON result (interval + no-data honesty, rules 15/16) and `/metrics` stays
 * cardinality-bounded under URL-spelling attacks (rule 13).
 */
export async function runApiContractGate(opts: { dataDir: string }): Promise<ApiContractGateResult> {
  const checks: Array<{ name: string; ok: boolean }> = [];
  const note = (name: string, ok: boolean) => checks.push({ name, ok });
  const { app, routes } = await createServer({
    dataDir: opts.dataDir,
    autoSeed: false,
    logLevel: 'silent',
    metricsEnabled: true,
    metricsToken: 'eval-token',
  });
  try {
    const spec = (await app.inject({ method: 'GET', url: '/api/openapi.json' })).json() as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const validator = createSpecValidator(spec);

    // (a) coverage: registered API routes == documented operations.
    const registered = routes
      .filter((r) => (r.url.startsWith('/api/') || r.url === '/metrics') && r.method !== 'HEAD' && r.method !== 'OPTIONS')
      .map((r) => `${r.method.toLowerCase()} ${r.url}`)
      .sort();
    const documented = Object.entries(spec['paths'] as Record<string, Record<string, unknown>>)
      .flatMap(([url, ops]) => Object.keys(ops).map((m) => `${m} ${url}`))
      .sort();
    note('openapi is 3.1 and covers every registered route', spec['openapi'] === '3.1.0' && JSON.stringify(registered) === JSON.stringify(documented));

    // (b) documented 200 shapes validate against real responses.
    const q = (await app.inject({ method: 'POST', url: '/api/query', payload: AST })).json();
    const shapes: Array<[string, unknown]> = [
      ['QueryResult', q],
      ['ChemistryGraphData', (await app.inject({ method: 'POST', url: '/api/chemistry', payload: AST })).json()],
      ['StintRibbonData', (await app.inject({ method: 'POST', url: '/api/ribbons', payload: AST })).json()],
      ['MetaResponse', (await app.inject({ method: 'GET', url: '/api/meta' })).json()],
      ['HealthResponse', (await app.inject({ method: 'GET', url: '/api/health' })).json()],
      ['NlCompileResponse', (await app.inject({ method: 'POST', url: '/api/nl-to-ast', payload: { query: 'Jokic with Murray' } })).json()],
    ];
    note('documented 200 shapes validate (query, chemistry, ribbons, meta, health, nl-to-ast)', shapes.every(([n, v]) => validator.validateComponent(n, v).ok));
    note('validator rejects a drifted QueryResult', !validator.validateComponent('QueryResult', { ...q, deltaHalos: undefined }).ok);

    // (c) export round trip: CSV equals the JSON result numerically, intervals present.
    const csv = await app.inject({ method: 'POST', url: '/api/export?kind=query&format=csv', payload: AST });
    const [header = [], ...rows] = parseCsv(csv.body);
    const col = (r: string[], c: string) => r[header.indexOf(c)] ?? '';
    const intervalCols = ['se', 'ci95Low', 'ci95High', 'distinguishable', 'noData'].every((c) => header.includes(c));
    const csvMatches =
      rows.length === 8 &&
      rows.every((r) => {
        const h = q.deltaHalos[col(r, 'metric')];
        return (
          h !== undefined &&
          col(r, 'noData') === String(h.noData) &&
          col(r, 'distinguishable') === String(h.distinguishable) &&
          (h.noData || (Math.abs(Number(col(r, 'delta')) - h.delta) < 1e-9 && Math.abs(Number(col(r, 'ci95High')) - h.ciHigh) < 1e-9 && Math.abs(Number(col(r, 'se')) - h.se) < 1e-9))
        );
      });
    note('csv export round-trips the JSON result with interval columns', csv.statusCode === 200 && intervalCols && csvMatches);
    const emptyRows = parseCsv((await app.inject({ method: 'POST', url: '/api/export?kind=query&format=csv', payload: EMPTY_AST })).body).slice(1);
    note(
      'no-data cohorts export as empty cells (never 0) and never distinguishable',
      emptyRows.length === 8 && emptyRows.every((r) => col(r, 'noData') === 'true' && col(r, 'distinguishable') === 'false' && ['cohortA', 'cohortB', 'delta', 'ci95Low', 'ci95High'].every((c) => col(r, c) === '')),
    );
    const pq = await app.inject({ method: 'POST', url: '/api/export?kind=query&format=parquet', payload: AST });
    note('parquet export is a Parquet file', pq.statusCode === 200 && pq.rawPayload.subarray(0, 4).toString() === 'PAR1');
    const js = (await app.inject({ method: 'GET', url: `/api/export?kind=chemistry&format=json&ast=${encodeURIComponent(encodeAstToUrlParam(AST as never))}` })).json();
    note('json export carries rows and warnings', Array.isArray(js.rows) && js.rows.length > 0 && Array.isArray(js.warnings));

    // (d) metrics: parseable, bounded label cardinality under URL-spelling variants.
    const auth = { authorization: 'Bearer eval-token' };
    const labels = async () =>
      new Set(parseExposition((await app.inject({ method: 'GET', url: '/metrics', headers: auth })).body).map((s) => s.labels['route']).filter((r): r is string => r !== undefined));
    await labels(); // warm-up scrape: the first one adds the `/metrics` label itself
    const before = await labels();
    for (const url of ['//api/query', '/%61pi/query', '/api/nope-1', '/api/nope-2', '/%61pi/%71uery', 'http://evil.example/api/query']) {
      await app.inject({ method: 'POST', url, payload: AST });
    }
    const after = await labels();
    const known = new Set(routes.map((r) => r.url));
    note('metrics parse and route labels stay bounded under URL variants', [...after].every((r) => r === 'unmatched' || r === 'static' || known.has(r)) && after.size <= before.size + 1);
    note('metrics without the bearer token are refused', (await app.inject({ method: 'GET', url: '/metrics' })).statusCode === 401);
  } finally {
    await app.close();
  }
  const passed = checks.filter((c) => c.ok).length;
  return {
    name: 'API Contract Audit',
    passed: passed === checks.length,
    metric: `${passed}/${checks.length} invariants hold`,
    threshold: '100% (ADR-0027)',
    details: { failed: checks.filter((c) => !c.ok).map((c) => c.name) },
  };
}
