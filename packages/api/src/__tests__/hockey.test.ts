import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeAstToUrlParam, QueryASTSchema } from '@fulcrum/core';
import { writeHockeyDatasetToParquet } from '@fulcrum/engine';
import { createServer, type FulcrumServerContext } from '../app.js';

/** The API booted on a hockey data dir (ADR-0025). */
let dir: string;
let server: FulcrumServerContext;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-hockey-api-'));
  await writeHockeyDatasetToParquet(dir);
  server = await createServer({ dataDir: dir, autoSeed: false, logLevel: 'silent' });
}, 120_000);

afterAll(async () => {
  await server?.app.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const ast = (sport = 'hockey') =>
  QueryASTSchema.parse({
    sport,
    subjectPlayerId: 'tavio_brennholt',
    wowy: { withIds: ['oren_kastelvik'], withoutIds: [] },
  });

describe('hockey dataset over HTTP', () => {
  it('serves hockey meta', async () => {
    const res = await server.app.inject({ method: 'GET', url: '/api/meta?sport=hockey' });
    expect(res.statusCode).toBe(200);
    const meta = res.json() as { sport: { id: string; periodLabel: string }; players: unknown[]; teams: unknown[] };
    expect(meta.sport).toMatchObject({ id: 'hockey', periodLabel: 'P' });
    expect(meta.players).toHaveLength(48);
    expect(meta.teams).toHaveLength(4);
  });

  it('serves query, chemistry and ribbons (GET and POST)', async () => {
    for (const endpoint of ['query', 'chemistry', 'ribbons']) {
      const post = await server.app.inject({ method: 'POST', url: `/api/${endpoint}`, payload: ast() });
      expect(post.statusCode, endpoint).toBe(200);
      const get = await server.app.inject({ method: 'GET', url: `/api/${endpoint}?ast=${encodeAstToUrlParam(ast())}` });
      expect(get.statusCode, endpoint).toBe(200);
    }
  });

  it('compiles hockey NL into an AST the query endpoint accepts', async () => {
    const nl = await server.app.inject({
      method: 'POST',
      url: '/api/nl-to-ast',
      payload: { query: 'Brennholt without Quillfeather third period', sport: 'hockey' },
    });
    expect(nl.statusCode).toBe(200);
    const compiled = nl.json() as { state: string; ast: unknown };
    expect(compiled.state).toBe('clear');
    const res = await server.app.inject({ method: 'POST', url: '/api/query', payload: compiled.ast as object });
    expect(res.statusCode).toBe(200);
  });

  it('answers 400 to an AST for another sport', async () => {
    for (const endpoint of ['query', 'chemistry', 'ribbons']) {
      const res = await server.app.inject({ method: 'POST', url: `/api/${endpoint}`, payload: ast('nba') });
      expect(res.statusCode, endpoint).toBe(400);
    }
  });
});
