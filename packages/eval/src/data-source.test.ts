import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, createSpecValidator, NBA_PRESET_QUERIES, presetsForRoster, type FulcrumServerContext } from '@fulcrum/api';
import { NBAPlugin } from '@fulcrum/core';
import { writeDatasetToParquet } from '@fulcrum/engine';
import { buildDataset, nbaCsvAdapter, writeIngestedDataset } from '@fulcrum/ingest';

const fixture = fileURLToPath(new URL('../../ingest/fixtures/mini-league', import.meta.url));

/** Contract + provenance on every dataset source the server can serve (ADR-0010 / ADR-0027 amendments). */
describe.each(['synthetic', 'ingested', 'external'] as const)('API provenance: %s dataset', (source) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fulcrum-source-${source}-`));
  const dataDir = path.join(dir, 'data');
  let ctx: FulcrumServerContext;
  let validator: ReturnType<typeof createSpecValidator>;
  let ast: Record<string, unknown>;

  beforeAll(async () => {
    if (source === 'synthetic') await writeDatasetToParquet(dataDir, { games: 12, seed: 3 });
    else await writeIngestedDataset(dataDir, await buildDataset(nbaCsvAdapter, fixture, NBAPlugin));
    // An external dataset is the same files without a manifest (ADR-0017).
    if (source === 'external') fs.rmSync(path.join(dataDir, 'MANIFEST.json'));
    if (source === 'external') fs.rmSync(path.join(dataDir, '.ingest-in-progress'), { force: true });
    ctx = await createServer({ dataDir, autoSeed: false, logLevel: 'silent' });
    validator = createSpecValidator((await ctx.app.inject({ method: 'GET', url: '/api/openapi.json' })).json());
    ast = {
      version: 1,
      sport: 'nba',
      subjectPlayerId: source === 'synthetic' ? 'nikola_jokic' : 'ada_arlo',
      wowy: { withIds: [], withoutIds: [] },
    };
  });
  afterAll(async () => {
    await ctx?.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const get = async (url: string) => (await ctx.app.inject({ method: 'GET', url })).json();
  const post = (url: string, payload: unknown = ast) => ctx.app.inject({ method: 'POST', url, payload: payload as object });
  const check = (name: string, body: unknown) => expect(validator.validateComponent(name, body).error ?? '').toBe('');

  it('meta and health name the source and validate', async () => {
    const meta = await get('/api/meta');
    expect(meta.dataSource).toBe(source);
    check('MetaResponse', meta);
    const health = await get('/api/health');
    expect(health.dataset.source).toBe(source);
    check('HealthResponse', health);
  });

  it('every served preset runs, and only presets the roster can answer are served', async () => {
    const { presets } = await get('/api/meta');
    expect(presets).toHaveLength(source === 'synthetic' ? NBA_PRESET_QUERIES.length : 0);
    for (const preset of presets) expect((await post('/api/query', preset.ast)).statusCode).toBe(200);
  });

  it('query, chemistry and ribbons validate; the fingerprint caveat follows the source', async () => {
    const result = (await post('/api/query')).json();
    check('QueryResult', result);
    const caveat: string = result.fingerprint.caveat;
    if (source === 'synthetic') {
      expect(caveat).toContain('synthetic league');
    } else {
      expect(caveat).not.toMatch(/synthetic|\b0-player/);
      expect(caveat).toContain(`${source} dataset`);
    }
    check('ChemistryGraphData', (await post('/api/chemistry')).json());
    check('StintRibbonData', (await post('/api/ribbons')).json());
  });

  it('every export format carries the source', async () => {
    for (const kind of ['query', 'chemistry', 'ribbons']) {
      const json = (await post(`/api/export?kind=${kind}&format=json`)).json();
      check('ExportJson', json);
      expect(json.dataSource).toBe(source);
      expect(json.rows.length).toBeGreaterThan(0);
      expect(json.rows.every((r: { dataSource: string }) => r.dataSource === source)).toBe(true);
      const csv = (await post(`/api/export?kind=${kind}&format=csv`)).body.trimEnd().split('\r\n');
      expect(csv[0]!.endsWith(',dataSource')).toBe(true);
      expect(csv.slice(1).every((line) => line.endsWith(`,${source}`))).toBe(true);
    }
    expect((await post('/api/export?kind=query&format=parquet')).statusCode).toBe(200);
  });
});

describe('presetsForRoster', () => {
  it('drops a preset when any one of its players is missing', () => {
    const all = new Set(
      NBA_PRESET_QUERIES.flatMap((p) => [p.ast.subjectPlayerId, ...p.ast.wowy.withIds, ...p.ast.wowy.withoutIds]),
    );
    expect(presetsForRoster('nba', all)).toHaveLength(NBA_PRESET_QUERIES.length);
    all.delete('aaron_gordon');
    expect(presetsForRoster('nba', all).map((p) => p.id)).not.toContain('jokic_murray_no_gordon');
    expect(presetsForRoster('nba', new Set())).toEqual([]);
  });
});
