import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeAstToUrlParam } from '@fulcrum/core';
import { createServer } from '../app.js';
import { NBA_PRESET_QUERIES } from '../presets.js';

describe('@fulcrum/api', () => {
  const tmpDir = path.join(os.tmpdir(), `fulcrum-api-test-${Date.now()}`);
  let app: Awaited<ReturnType<typeof createServer>>['app'];

  beforeAll(async () => {
    const ctx = await createServer({ dataDir: tmpDir, autoSeed: true });
    app = ctx.app;
  });

  afterAll(async () => {
    await app?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GET /api/health returns ok with dataset metrics', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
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
    const ctx = await createServer({ dataDir: tmpDir, autoSeed: false, llmApiKey: '   ' });
    try {
      const res = await ctx.app.inject({ method: 'GET', url: '/api/health' });
      expect(res.statusCode).toBe(200);
      expect(res.json().llmCompilerEnabled).toBe(false);
    } finally {
      await ctx.app.close();
    }
  });
});
