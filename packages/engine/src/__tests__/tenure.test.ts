import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DuckDBInstance } from '@duckdb/node-api';
import { NBAPlugin, QueryASTSchema, type QueryAST } from '@fulcrum/core';
import { validateExternalDataset } from '../dataset-validate.js';
import { FulcrumQueryRunner } from '../query-runner.js';
import { generateRandomAsts } from '../random-ast.js';
import { evaluateChemistryPairWithOracle, evaluateQueryWithOracle } from '../reference-oracle.js';
import { TenureIndex, type Appearance } from '../runner/tenure.js';
import { generateTradedDataset, TRADE, writeTradedDataset, type TradedDataset } from '../traded-fixture.js';

const ast = (subjectPlayerId: string, over: Record<string, unknown> = {}): QueryAST =>
  QueryASTSchema.parse({ version: 1, subjectPlayerId, wowy: { withIds: [], withoutIds: [] }, ...over });

describe('TenureIndex (ADR-0028)', () => {
  const game = (teamId: string, day: number, season = 's1') => ({
    teamId,
    season,
    gameId: `${teamId}${season}${day}`,
    gameDate: `2026-01-${String(day).padStart(2, '0')}`,
  });
  const schedule = ['x', 'y'].flatMap((t) => [1, 2, 3, 4, 5, 6].map((d) => game(t, d)));
  const played = (playerId: string, ...games: Array<[string, number]>): Appearance[] =>
    games.map(([t, d]) => ({ playerId, ...game(t, d) }));
  const days = (ids: readonly string[] | null) => ids?.map((id) => Number(id.slice(3))) ?? null;

  it('keeps DNP games for a one-team player, including before the first and after the last appearance', () => {
    const index = new TenureIndex(played('p', ['x', 3]), schedule);
    expect(index.gameIds({ id: 'p', teamId: 'x' }, 'x')).toBeNull();
  });

  it('cuts at the appearances on a side that faces another team, and drops the games in between', () => {
    const index = new TenureIndex(played('p', ['x', 2], ['y', 5]), schedule);
    const p = { id: 'p', teamId: 'y' };
    expect(index.analysedTeamId(p)).toBe('y');
    expect(days(index.gameIds(p, 'x'))).toEqual([1, 2]);
    expect(days(index.gameIds(p, 'y'))).toEqual([5, 6]);
  });

  it('handles a return to an earlier team', () => {
    const index = new TenureIndex(played('p', ['x', 1], ['y', 3], ['x', 5]), schedule);
    expect(days(index.gameIds({ id: 'p', teamId: 'x' }, 'x'))).toEqual([1, 5, 6]);
    expect(days(index.gameIds({ id: 'p', teamId: 'x' }, 'y'))).toEqual([3]);
  });

  it('falls back to the latest team until the player appears for the roster team', () => {
    const index = new TenureIndex(played('p', ['x', 2]), schedule);
    const p = { id: 'p', teamId: 'y' };
    expect(index.analysedTeamId(p)).toBe('x');
    expect(days(index.gameIds(p, 'x'))).toEqual([1, 2]);
  });

  it('excludes seasons without an appearance, and leaves a never-seen player unrestricted', () => {
    const index = new TenureIndex(played('p', ['x', 2]), [...schedule, game('x', 1, 's2')]);
    expect(days(index.gameIds({ id: 'p', teamId: 'x' }, 'x'))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(index.gameIds({ id: 'ghost', teamId: 'x' }, 'x')).toBeNull();
    expect(index.analysedTeamId({ id: 'ghost', teamId: 'x' })).toBe('x');
  });
});

/**
 * Domain invariants on a traded player, stated from the fixture's raw rows only: they assume neither the
 * SQL compiler's nor the reference oracle's cohort convention.
 */
describe('traded player (ADR-0028)', () => {
  let dir: string;
  let data: TradedDataset;
  let runner: FulcrumQueryRunner;
  /** Games of the new team from the mover's first appearance for it. */
  let tenureGames: Set<string>;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-trade-'));
    data = await writeTradedDataset(dir);
    runner = await FulcrumQueryRunner.create(dir, { cacheSize: 0 });
    const newTeam = data.stints.filter((s) => s.offense_team_id === TRADE.to);
    const debut = newTeam.filter((s) => s.offense_ids.includes(TRADE.playerId)).map((s) => s.game_date).sort()[0]!;
    expect(debut >= data.firstNewDate).toBe(true);
    tenureGames = new Set(newTeam.filter((s) => s.game_date >= debut).map((s) => s.game_id));
  }, 120_000);

  afterAll(() => {
    runner?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const possessions = (key: 'offense_team_id' | 'defense_team_id', ids: 'offense_ids' | 'defense_ids', onOnly = false) =>
    data.stints
      .filter((s) => s[key] === TRADE.to && tenureGames.has(s.game_id) && (!onOnly || s[ids].includes(TRADE.playerId)))
      .reduce((a, s) => a + s.possessions, 0);

  it('has the shape of a real trade', () => {
    const teams = new Set(
      data.stints.flatMap((s) => [
        ...(s.offense_ids.includes(TRADE.playerId) ? [s.offense_team_id] : []),
        ...(s.defense_ids.includes(TRADE.playerId) ? [s.defense_team_id] : []),
      ]),
    );
    expect([...teams].sort()).toEqual([TRADE.to, TRADE.from].sort());
    expect(tenureGames.size).toBeGreaterThan(8);
  });

  it('ON + OFF is exactly the new team over the tenure games, and card FGA equals court shots', async () => {
    const res = await runner.executeQuery(ast(TRADE.playerId));
    expect(res.team.id).toBe(TRADE.to);
    const { cohortA, cohortB } = res.rawTotals;
    expect(cohortA.off.possessions + cohortB.off.possessions).toBeCloseTo(possessions('offense_team_id', 'offense_ids'), 6);
    expect(cohortA.def.possessions + cohortB.def.possessions).toBeCloseTo(possessions('defense_team_id', 'defense_ids'), 6);
    expect(cohortA.off.possessions).toBeCloseTo(possessions('offense_team_id', 'offense_ids', true), 6);
    const court = (k: 'withAttempts' | 'withoutAttempts') => res.deltaCourt.zones.reduce((a, z) => a + z[k], 0);
    expect(cohortA.off.fga).toBeGreaterThan(0);
    expect(court('withAttempts')).toBe(cohortA.off.fga);
    expect(court('withoutAttempts')).toBe(cohortB.off.fga);
  });

  it('every cohort stint and shot belongs to the analysed team and tenure, with and without a teammate', async () => {
    const instance = await DuckDBInstance.create(':memory:');
    const conn = await instance.connect();
    try {
      for (const file of ['stints', 'events']) {
        await conn.run(`CREATE TABLE ${file} AS SELECT * FROM read_parquet('${path.join(dir, `${file}.parquet`)}')`);
      }
      for (const wowy of [
        { withIds: [], withoutIds: [] },
        { withIds: ['jayson_tatum'], withoutIds: [] },
        { withIds: [], withoutIds: ['jayson_tatum'] },
      ]) {
        const res = await runner.executeQuery(ast(TRADE.playerId, { wowy }));
        for (const where of [res.sqlPreview!.cohortAWhere, res.sqlPreview!.cohortBWhere]) {
          const rows = (
            await conn.runAndReadAll(`SELECT DISTINCT offense_team_id AS t, game_id FROM stints WHERE ${where}`)
          ).getRowObjects();
          expect(rows.length).toBeGreaterThan(0);
          for (const r of rows) {
            expect(r['t']).toBe(TRADE.to);
            expect(tenureGames.has(String(r['game_id']))).toBe(true);
          }
        }
        if (wowy.withIds.length + wowy.withoutIds.length > 0) {
          const { cohortA, cohortB } = res.rawTotals;
          expect(cohortA.off.possessions + cohortB.off.possessions).toBeCloseTo(
            possessions('offense_team_id', 'offense_ids', true),
            6,
          );
        }
      }
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  });

  it('ribbons list only tenure games, and a tenure game stays selectable', async () => {
    const q = ast(TRADE.playerId);
    const ribbons = await runner.executeRibbonQuery(q);
    expect(ribbons.availableGames.length).toBeGreaterThan(0);
    for (const g of ribbons.availableGames) expect(tenureGames.has(g.gameId)).toBe(true);
    const oldest = ribbons.availableGames[ribbons.availableGames.length - 1]!.gameId;
    expect((await runner.executeRibbonQuery(q, oldest)).selectedGameId).toBe(oldest);
  });

  it('ribbons never reach back before a late arrival to fill the game window', async () => {
    const late = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-late-trade-'));
    try {
      const trade = await writeTradedDataset(late, generateTradedDataset({ arrival: 0.85 }));
      const debut = trade.stints
        .filter((s) => s.offense_team_id === TRADE.to && s.offense_ids.includes(TRADE.playerId))
        .map((s) => s.game_date)
        .sort()[0]!;
      const lateRunner = await FulcrumQueryRunner.create(late, { cacheSize: 0 });
      try {
        const { availableGames } = await lateRunner.executeRibbonQuery(ast(TRADE.playerId));
        expect(availableGames.length).toBeGreaterThan(0);
        expect(availableGames.length).toBeLessThan(24);
        for (const g of availableGames) expect(g.gameDate >= debut).toBe(true);
      } finally {
        lateRunner.close();
      }
    } finally {
      fs.rmSync(late, { recursive: true, force: true });
    }
  }, 120_000);

  it('chemistry covers the subject tenure and includes departed teammates', async () => {
    const mine = await runner.executeChemistryQuery(ast(TRADE.playerId));
    const ids = mine.nodes.map((n) => n.playerId);
    expect(ids).toContain(TRADE.playerId);
    expect(ids).not.toContain('nikola_jokic');
    // The player the mover displaced never shared the floor with them.
    expect(ids).not.toContain(TRADE.replaced);
    const node = mine.nodes.find((n) => n.playerId === 'jayson_tatum')!;
    const tatum = data.stints
      .filter((s) => s.offense_team_id === TRADE.to && tenureGames.has(s.game_id) && s.offense_ids.includes('jayson_tatum'))
      .reduce((a, s) => a + s.possessions, 0);
    expect(node.possessions).toBe(Math.round(tatum));

    const den = await runner.executeChemistryQuery(ast('nikola_jokic'));
    expect(den.nodes.map((n) => n.playerId)).toContain(TRADE.playerId);
  });

  it('matches the independent oracle on random ASTs and chemistry pairs', async () => {
    const asts = [
      ...generateRandomAsts(28, 40, data.players),
      ...generateRandomAsts(29, 40, data.players.filter((p) => p.teamId === TRADE.to)).map((a) => ({
        ...a,
        subjectPlayerId: TRADE.playerId,
        wowy: {
          withIds: a.wowy.withIds.filter((id) => id !== TRADE.playerId),
          withoutIds: a.wowy.withoutIds.filter((id) => id !== TRADE.playerId),
        },
      })),
    ];
    for (const a of asts) {
      const subject = data.players.find((p) => p.id === a.subjectPlayerId)!;
      const res = await runner.executeQuery(a);
      const oracle = evaluateQueryWithOracle(a, subject.teamId, data.stints, data.events);
      for (const cohort of ['cohortA', 'cohortB'] as const) {
        for (const side of ['off', 'def'] as const) {
          for (const [field, value] of Object.entries(oracle[cohort][side])) {
            expect(res.rawTotals[cohort][side][field as keyof typeof oracle.cohortA.off]).toBeCloseTo(value, 6);
          }
        }
      }
      expect(res.deltaCourt.zones.reduce((n, z) => n + z.withAttempts, 0)).toBe(oracle.cohortA.shotAttempts);
      expect(res.deltaCourt.zones.reduce((n, z) => n + z.withoutAttempts, 0)).toBe(oracle.cohortB.shotAttempts);
    }

    const graph = await runner.executeChemistryQuery(ast(TRADE.playerId));
    const edge = graph.edges.find((e) => [e.source, e.target].includes(TRADE.playerId) && e.sharedPossessions > 0)!;
    const pair = evaluateChemistryPairWithOracle(TRADE.to, edge.source, edge.target, undefined, data.stints, {
      playerId: TRADE.playerId,
    });
    expect(edge.sharedPossessions).toBe(pair.sharedPossessions);
    expect(edge.netRtg).toBeCloseTo(pair.netRtg, 6);
  }, 120_000);

  it('validates clean, and rejects a player in both lineups of a game', async () => {
    const clean = await validateExternalDataset(dir, NBAPlugin);
    expect(clean.errors).toEqual([]);
    const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-two-teams-'));
    try {
      const den = data.stints.find((s) => s.offense_team_id === TRADE.from && s.offense_ids.includes('nikola_jokic'))!;
      const stints = data.stints.map((s) =>
        s.game_id === den.game_id && s.defense_team_id !== TRADE.from
          ? { ...s, defense_ids: ['nikola_jokic', ...s.defense_ids.slice(1)] }
          : s,
      );
      await writeTradedDataset(bad, { ...data, stints });
      const report = await validateExternalDataset(bad, NBAPlugin);
      expect(report.errors.map((e) => e.code)).toContain('player_two_teams');
    } finally {
      fs.rmSync(bad, { recursive: true, force: true });
    }
  }, 120_000);
});
