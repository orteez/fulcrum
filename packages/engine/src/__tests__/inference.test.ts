import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { buildCohortMetrics, NBAPlugin, QueryASTSchema, regulationDurationSec, type QueryAST, type RawTeamTotals } from '@fulcrum/core';
import {
  compileQueryAstToSql,
  evaluateChemistryPairWithOracle,
  evaluateQueryWithOracle,
  FulcrumQueryRunner,
  generateNbaDataset,
  generateRandomAsts,
  writeDatasetToParquet,
} from '../index.js';
import { expectRawParity, refMetrics } from './oracle-helpers.js';

const GAMES = 40;
const SEED = 20260421;

describe('statistical inference & oracle independence (ADR-0019)', () => {
  const tmpDir = path.join(os.tmpdir(), `fulcrum-inference-test-${Date.now()}`);
  let runner: FulcrumQueryRunner;
  let raw: ReturnType<typeof generateNbaDataset>;
  let instance: DuckDBInstance;
  const teamOf = (id: string) => runner.players.find((p) => p.id === id)!.teamId;
  const shortName = (id: string) => runner.players.find((p) => p.id === id)?.shortName ?? id;

  beforeAll(async () => {
    raw = generateNbaDataset({ games: GAMES, seed: SEED });
    await writeDatasetToParquet(tmpDir, { games: GAMES, seed: SEED });
    runner = await FulcrumQueryRunner.create(tmpDir, { cacheSize: 0 });
    instance = await DuckDBInstance.create(':memory:');
    const conn = await instance.connect();
    try {
      const p = (f: string) => path.join(tmpDir, f).replace(/'/g, "''");
      await conn.run(`CREATE TABLE stints AS SELECT * FROM read_parquet('${p('stints.parquet')}')`);
      // Mirror FulcrumQueryRunner: events carry their parent stint's duration_sec / possessions.
      await conn.run(
        `CREATE TABLE events AS SELECT e.*, COALESCE(s.duration_sec, 0) AS duration_sec, COALESCE(s.possessions, 0) AS possessions
         FROM read_parquet('${p('events.parquet')}') e
         LEFT JOIN (SELECT stint_id, ANY_VALUE(duration_sec) AS duration_sec, ANY_VALUE(possessions) AS possessions FROM stints GROUP BY stint_id) s
         ON s.stint_id = e.stint_id`,
      );
    } finally {
      conn.closeSync();
    }
  });

  afterAll(() => {
    runner?.close();
    instance?.closeSync();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('seeded random-AST property test: SQL vs oracle RAW totals', () => {
    it('matches the brute-force oracle on RawTeamTotals for 100 random ASTs, and cohorts are disjoint', async () => {
      const asts = generateRandomAsts(7_001, 100, runner.players);
      expect(asts).toHaveLength(100);
      // Deterministic: the generator is a pure function of its seed.
      expect(JSON.stringify(generateRandomAsts(7_001, 100, runner.players))).toBe(JSON.stringify(asts));

      let withFilter = 0;
      let nonEmpty = 0;
      const conn = await instance.connect();
      try {
        for (const [i, ast] of asts.entries()) {
          const teamId = teamOf(ast.subjectPlayerId);
          if (ast.filter) withFilter++;
          const sql = await runner.executeQuery(ast);
          const oracle = evaluateQueryWithOracle(ast, teamId, raw.stints, raw.events);
          expectRawParity(`random#${i}`, sql.rawTotals, oracle);
          expect(sql.deltaCourt.totalWithShots, `random#${i} shots A`).toBe(oracle.cohortA.shotAttempts);
          expect(sql.deltaCourt.totalWithoutShots, `random#${i} shots B`).toBe(oracle.cohortB.shotAttempts);
          if (oracle.cohortA.off.possessions + oracle.cohortB.off.possessions > 0) nonEmpty++;

          // Cohort A and B are disjoint stint sets (so the A-B delta SE may add variances).
          const c = compileQueryAstToSql(ast, teamId, shortName);
          for (const [a, b] of [
            [c.offenseAWhere, c.offenseBWhere],
            [c.defenseAWhere, c.defenseBWhere],
            [c.eventAWhere, c.eventBWhere],
          ] as const) {
            const table = a === c.eventAWhere ? 'events' : 'stints';
            const res = await conn.runAndReadAll(`SELECT COUNT(*) AS n FROM ${table} WHERE (${a}) AND (${b})`);
            expect(Number(res.getRowObjects()[0]!['n']), `random#${i} overlap in ${table}`).toBe(0);
          }
        }
      } finally {
        conn.closeSync();
      }
      expect(withFilter).toBeGreaterThan(60);
      expect(nonEmpty).toBeGreaterThan(70);
    });

    it('independent metric reimplementation agrees with buildCohortMetrics on oracle raw totals', () => {
      const asts = generateRandomAsts(7_002, 40, runner.players);
      let checked = 0;
      for (const ast of asts) {
        const oracle = evaluateQueryWithOracle(ast, teamOf(ast.subjectPlayerId), raw.stints, raw.events);
        for (const c of [oracle.cohortA, oracle.cohortB]) {
          if (c.off.possessions === 0 || c.def.possessions === 0 || c.off.fga === 0) continue;
          const m = buildCohortMetrics({
            label: 'x',
            regulationSec: regulationDurationSec(NBAPlugin),
            off: c.off as RawTeamTotals,
            def: c.def as RawTeamTotals,
            subjectRimAttempts: c.rimAttempts,
            subjectTotalAttempts: c.shotAttempts,
          });
          const ref = refMetrics(c);
          expect(m.offRtg).toBeCloseTo(ref.offRtg, 9);
          expect(m.defRtg).toBeCloseTo(ref.defRtg, 9);
          expect(m.xOffRtg).toBeCloseTo(ref.xOffRtg, 9);
          expect(m.xDefRtg).toBeCloseTo(ref.xDefRtg, 9);
          expect(m.tsPct).toBeCloseTo(ref.tsPct, 9);
          expect(m.efgPct).toBeCloseTo(ref.efgPct, 9);
          expect(m.xEfgPct).toBeCloseTo(ref.xEfgPct, 9);
          expect(m.threeFreq).toBeCloseTo(ref.threeFreq, 9);
          expect(m.pace).toBeCloseTo(ref.pace, 9);
          expect(m.rimFreq).toBeCloseTo(ref.rimFreq, 9);
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(40);
    });
  });

  describe('expected-points ("luck") calibration', () => {
    it('stint expected points = sum(shot expected_value) + FTA x league FT prior (no turnover artifact)', () => {
      let stintX = 0;
      let fta = 0;
      let tov = 0;
      for (const s of raw.stints) {
        stintX += s.expected_points;
        fta += s.fta;
        tov += s.tov;
      }
      const shotX = raw.events.reduce((a, e) => a + e.expected_value, 0);
      expect(tov).toBeGreaterThan(500);
      // The old generator added 0.08 xPts per turnover (~ +0.08 * tov). Only 4-dp rounding remains here.
      expect(Math.abs(stintX - (shotX + 0.8 * fta))).toBeLessThan(2);
    });

    it('league-wide sum(actual - expected) is ~0 pooled over 5 independent seeds (|z| < 2.5)', () => {
      let sum = 0;
      let ssq = 0;
      let n = 0;
      let poss = 0;
      let shotSum = 0;
      let shotSsq = 0;
      let shotN = 0;
      for (const seed of [11, 22, 33, 44, 55]) {
        const d = generateNbaDataset({ games: 168, seed });
        for (const e of d.events) {
          const r = e.value - e.expected_value;
          shotSum += r;
          shotSsq += r * r;
          shotN++;
        }
        for (const s of d.stints) {
          const r = s.points - s.expected_points;
          sum += r;
          ssq += r * r;
          n++;
          poss += s.possessions;
        }
      }
      const mean = sum / n;
      const se = Math.sqrt((ssq / n - mean * mean) / n);
      const z = mean / se;
      expect(Math.abs(z), `z=${z.toFixed(2)} (luck ${((sum / poss) * 100).toFixed(3)} pts/100)`).toBeLessThan(2.5);
      expect(Math.abs((sum / poss) * 100)).toBeLessThan(0.5);
      // Shot level (where the old model's perfect-knowledge luck bias lived: +0.8 pts/100, pooled z ~ 3.5).
      const shotMean = shotSum / shotN;
      const shotZ = shotMean / Math.sqrt((shotSsq / shotN - shotMean * shotMean) / shotN);
      expect(Math.abs(shotZ), `shot z=${shotZ.toFixed(2)}`).toBeLessThan(2.5);
    });
  });

  describe('calibration by subgroup (not just the league total)', () => {
    it('shot residuals are ~0 within every zone and context (clutch, garbage, playoffs, top-10 D)', () => {
      const groups = new Map<string, { s: number; q: number; n: number }>();
      const add = (k: string, r: number) => {
        const g = groups.get(k) ?? { s: 0, q: 0, n: 0 };
        g.s += r;
        g.q += r * r;
        g.n++;
        groups.set(k, g);
      };
      for (const seed of [11, 22, 33, 44, 55]) {
        const d = generateNbaDataset({ games: 168, seed });
        for (const e of d.events) {
          const r = e.value - e.expected_value;
          add(`zone:${e.shot_zone}`, r);
          for (const flag of ['clutch', 'garbage_time', 'playoffs', 'vs_top10_def']) {
            add(`${flag}:${e.context_flags.includes(flag)}`, r);
          }
        }
      }
      expect(groups.size).toBeGreaterThan(14);
      for (const [k, g] of groups) {
        const m = g.s / g.n;
        const z = m / Math.sqrt((g.q / g.n - m * m) / g.n);
        expect(Math.abs(z), `${k} z=${z.toFixed(2)}`).toBeLessThan(3);
      }
    });
  });

  describe('delta inference, scopes, balance & warnings on real queries', () => {
    const astFor = (over: Partial<QueryAST> = {}): QueryAST =>
      QueryASTSchema.parse({
        version: 1,
        sport: 'nba',
        subjectPlayerId: 'nikola_jokic',
        wowy: { withIds: ['jamal_murray'], withoutIds: [] },
        minPossessions: 10,
        customMetrics: [],
        ...over,
      });

    it('attaches game-clustered delta intervals, BH flags and multiplicity bookkeeping', async () => {
      const res = await runner.executeQuery(astFor());
      const ids = Object.keys(res.deltaHalos);
      expect(ids.sort()).toEqual(['defRtg', 'efgPct', 'netRtg', 'offRtg', 'pace', 'rimFreq', 'threeFreq', 'tsPct']);
      expect(res.inference).toMatchObject({ looks: 8, method: 'benjamini-hochberg', uncorrectedFlagsLikely: true, cohortsDisjoint: true });
      expect(res.inference.expectedFalseFlagsUncorrected).toBeCloseTo(0.4, 6);
      expect(res.deltaHalos.netRtg.seMethod).toBe('game_cluster');
      expect(res.inference.ratingSeMethod).toBe('game_cluster');
      expect(res.deltaHalos.tsPct.seMethod).toBe('stint_ratio');
      const raw1 = res.deltaHalos.netRtg;
      expect(raw1.delta).toBeCloseTo(res.deltas.netRtg, 9);
      expect(raw1.ciHigh - raw1.delta).toBeCloseTo(1.959964 * raw1.se, 4);
      // Clustered SE is the same order as the constant-sigma SE on near-independent synthetic stints.
      const constSe = 158 * Math.sqrt(1 / Math.min(res.cohortA.possessions, res.cohortA.defPossessions) + 1 / Math.min(res.cohortB.possessions, res.cohortB.defPossessions));
      expect(raw1.se / constSe).toBeGreaterThan(0.5);
      expect(raw1.se / constSe).toBeLessThan(1.8);
      for (const d of Object.values(res.deltaHalos)) {
        expect(d.pAdj).toBeGreaterThanOrEqual(d.p - 1e-12);
        expect(d.distinguishable).toBe(d.pAdj <= 0.05);
      }
      expect(res.reliability).toBe(res.cohortA.reliability);
      expect(res.cohortB.reliability).toBe(res.reliability);
      // Proportion halos are Wilson intervals inside [0, 1].
      for (const k of ['tsPct', 'efgPct', 'threeFreq', 'rimFreq']) {
        for (const c of [res.cohortA, res.cohortB]) {
          const h = c.halos[k]!;
          expect(h.ciLow).toBeGreaterThanOrEqual(0);
          expect(h.ciHigh).toBeLessThanOrEqual(1);
          expect(h.ciLow).toBeLessThanOrEqual(h.actual + 1e-9);
          expect(h.ciHigh).toBeGreaterThanOrEqual(h.actual - 1e-9);
        }
      }
    });

    it('labels metric scope per split type and makes baseline, card and strip agree', async () => {
      const lineup = await runner.executeQuery(astFor());
      expect(lineup.metricScopes.rimFreq).toBe('subject');
      expect(lineup.metricScopes.tsPct).toBe('team');
      expect(lineup.fingerprint?.shotDietScope).toBe('subject');
      const onOff = await runner.executeQuery(astFor({ wowy: { withIds: [], withoutIds: [] } }));
      expect(onOff.metricScopes.rimFreq).toBe('team');
      expect(onOff.deltaHalos.rimFreq.scope).toBe('team');
      expect(onOff.fingerprint?.shotDietScope).toBe('team');
      const rimItem = onOff.fingerprint!.items.find((i) => i.metricId === 'rimFreq')!;
      expect(rimItem.scope).toBe('team');
      // Card and strip read the same population.
      expect(rimItem.valueA).toBeCloseTo(onOff.cohortA.rimFreq, 9);
      expect(rimItem.valueB).toBeCloseTo(onOff.cohortB.rimFreq, 9);
      expect(onOff.fingerprint!.items.find((i) => i.metricId === 'shotShare')!.scope).toBe('subject');
      expect(onOff.fingerprint!.items.find((i) => i.metricId === 'tsPct')!.scope).toBe('team');
      // Leave-subject-out baseline of 24 players.
      expect(onOff.fingerprint!.leagueSize).toBe(24);
      expect(onOff.fingerprint!.cohortSize).toBe(23);
    });

    it('team-scope baseline is on-court team shot diet, not the player own shots', async () => {
      // The rim share of Jokic own shots differs from the share of ALL Denver shots while he plays.
      const team = raw.events.filter((e) => e.offense_ids.includes('nikola_jokic'));
      const teamRim = team.filter((e) => e.shot_zone === 'rim').length / team.length;
      const res = await runner.executeQuery(astFor({ wowy: { withIds: [], withoutIds: [] } }));
      const rim = res.fingerprint!.items.find((i) => i.metricId === 'rimFreq')!;
      expect(rim.valueA).toBeCloseTo(teamRim, 9);
    });

    it('warns that luck is biased when the filter conditions on score state, and not otherwise', async () => {
      const clean = await runner.executeQuery(astFor());
      expect(clean.warnings.some((w) => w.includes('Luck is biased'))).toBe(false);
      for (const filter of [
        { type: 'context', flag: 'garbage_time', value: false },
        { type: 'context', flag: 'clutch', value: true },
        { type: 'range', field: 'score_diff', min: -8, max: 8 },
        { type: 'group', op: 'AND', children: [{ type: 'context', flag: 'playoffs', value: true }, { type: 'not', child: { type: 'context', flag: 'clutch', value: true } }] },
      ] as const) {
        const res = await runner.executeQuery(astFor({ filter: filter as QueryAST['filter'] }));
        expect(res.warnings.some((w) => w.includes('Luck is biased'))).toBe(true);
      }
      const ctxOnly = await runner.executeQuery(astFor({ filter: { type: 'context', flag: 'playoffs', value: true } }));
      expect(ctxOnly.warnings.some((w) => w.includes('Luck is biased'))).toBe(false);
    });

    it('reports confounding balance diagnostics that match brute-force possession shares', async () => {
      const ast = astFor({ wowy: { withIds: [], withoutIds: [] } });
      const res = await runner.executeQuery(ast);
      const on = raw.stints.filter((s) => s.offense_ids.includes('nikola_jokic'));
      const poss = on.reduce((a, s) => a + s.possessions, 0);
      const share = (flag: string) => on.filter((s) => s.context_flags.includes(flag)).reduce((a, s) => a + s.possessions, 0) / poss;
      const cov = (id: string) => res.balance.covariates.find((c) => c.id === id)!;
      expect(cov('vsTop10Def').a).toBeCloseTo(share('vs_top10_def'), 9);
      expect(cov('playoffs').a).toBeCloseTo(share('playoffs'), 9);
      expect(cov('lateGame').a).toBeCloseTo(on.filter((s) => s.period >= 4).reduce((a, s) => a + s.possessions, 0) / poss, 9);
      const meanDiff = on.reduce((a, s) => a + s.possessions * s.score_diff, 0) / poss;
      expect(cov('scoreDiff').a).toBeCloseTo(meanDiff, 9);
      expect(res.balance.covariates).toHaveLength(7);
      // A WOWY split on a conditioned-away dimension is perfectly balanced there.
      const top10Only = await runner.executeQuery(astFor({ filter: { type: 'context', flag: 'vs_top10_def', value: true } }));
      expect(top10Only.balance.covariates.find((c) => c.id === 'vsTop10Def')!.smd).toBe(0);
    });
  });

  describe('chemistry on/off against the complement & ribbons with real defensive possessions', () => {
    it('edge delta compares the pair to the team WITHOUT the pair, carries SE, and keeps low-sample edges', async () => {
      const ast = astFor();
      const chem = await runner.executeChemistryQuery(ast);
      const edge = chem.edges.find((e) => [e.source, e.target].sort().join() === ['jamal_murray', 'nikola_jokic'].join())!;
      const pair = evaluateChemistryPairWithOracle('den', 'nikola_jokic', 'jamal_murray', undefined, raw.stints);
      let bo = 0, bop = 0, bd = 0, bdp = 0;
      for (const s of raw.stints) {
        if (s.offense_team_id === 'den') { bo += s.possessions; bop += s.points; }
        if (s.defense_team_id === 'den') { bd += s.possessions; bdp += s.points; }
      }
      const pairOff = raw.stints.filter((s) => s.offense_team_id === 'den' && s.offense_ids.includes('nikola_jokic') && s.offense_ids.includes('jamal_murray'));
      const pairDef = raw.stints.filter((s) => s.defense_team_id === 'den' && s.defense_ids.includes('nikola_jokic') && s.defense_ids.includes('jamal_murray'));
      const po = pairOff.reduce((a, s) => a + s.possessions, 0), pop = pairOff.reduce((a, s) => a + s.points, 0);
      const pd = pairDef.reduce((a, s) => a + s.possessions, 0), pdp = pairDef.reduce((a, s) => a + s.points, 0);
      const without = (100 * (bop - pop)) / (bo - po) - (100 * (bdp - pdp)) / (bd - pd);
      expect(edge.sharedPossessions).toBe(pair.sharedPossessions);
      expect(edge.netRtgDelta).toBeCloseTo(pair.netRtg - without, 6);
      // The legacy (containing) baseline would give a visibly different, shrunken number.
      const legacy = pair.netRtg - (100 * bop) / bo + (100 * bdp) / bd;
      expect(Math.abs(edge.netRtgDelta! - legacy)).toBeGreaterThan(0.01);
      const expectedSe = 112 * Math.sqrt(1 / po + 1 / pd + 1 / (bo - po) + 1 / (bd - pd));
      expect(edge.netRtgDeltaSE).toBeCloseTo(expectedSe, 6);

      const clutch = await runner.executeChemistryQuery(astFor({ filter: { type: 'context', flag: 'clutch', value: true } }));
      expect(clutch.edges.length).toBeGreaterThan(0);
      expect(clutch.edges.some((e) => e.lowSample)).toBe(true);
      expect(clutch.minEdgePossessions).toBe(100);
    });

    it('ribbon segments use the REAL paired defensive possessions (no invented fallback)', async () => {
      const first = await runner.executeRibbonQuery(astFor());
      let unequal = 0;
      let segments = 0;
      for (const game of first.availableGames.slice(0, 8)) {
        const rib = await runner.executeRibbonQuery(astFor(), game.gameId);
        for (const seg of rib.gameSegments) {
          const d = raw.stints.find(
            (s) => s.game_id === seg.gameId && s.period === seg.period && s.defense_team_id === 'den' && Math.abs((s.period - 1) * 720 + s.start_sec - seg.startSec) < 1e-9,
          )!;
          segments++;
          expect(seg.defPossessions).toBe(d.possessions);
          if (seg.defPossessions !== seg.possessions) unequal++;
          expect(seg.defRtg).toBeCloseTo((d.points / d.possessions) * 100, 9);
          expect(seg.netRtg).toBeCloseTo(seg.offRtg - seg.defRtg!, 9);
        }
      }
      expect(segments).toBeGreaterThan(100);
      expect(unequal).toBeGreaterThan(0);
    });
  });

  function astFor(over: Partial<QueryAST> = {}): QueryAST {
    return QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: ['jamal_murray'], withoutIds: [] },
      minPossessions: 10,
      customMetrics: [],
      ...over,
    });
  }
});
