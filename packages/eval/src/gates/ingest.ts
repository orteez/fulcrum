import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DuckDBInstance } from '@duckdb/node-api';
import { createServer, createSpecValidator } from '@fulcrum/api';
import { NBAPlugin, QueryASTSchema, type FilterNode } from '@fulcrum/core';
import {
  DATASET_FILES,
  ensureDataset,
  evaluateQueryWithOracle,
  FulcrumQueryRunner,
  validateExternalDataset,
} from '@fulcrum/engine';
import { buildDataset, nbaCsvAdapter, writeIngestedDataset } from '@fulcrum/ingest';

const RAW_FIELDS = ['possessions', 'durationSec', 'points', 'expectedPoints', 'fga', 'fgm', 'fg3a', 'fg3m', 'fta', 'ftm', 'tov', 'oreb'] as const;

/**
 * Gate "Real-data Ingestion Audit" (ADR-0024): ingest the fabricated mini-league, serve it through the
 * real runner, require raw-total oracle parity, and require the validator to reject damaged copies.
 */
export async function runIngestGate() {
  const failed: string[] = [];
  let total = 0;
  const note = (name: string, ok: boolean) => {
    total++;
    if (!ok) failed.push(name);
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-eval-ingest-'));
  try {
    const source = fileURLToPath(new URL('../../../ingest/fixtures/mini-league', import.meta.url));
    const dataDir = path.join(root, 'data');
    const dataset = await buildDataset(nbaCsvAdapter, source, NBAPlugin);
    await writeIngestedDataset(dataDir, dataset);
    const boot = await ensureDataset(dataDir, { log: () => undefined });
    note('boots as an ingested dataset', boot.source === 'ingested');

    const filters: Array<FilterNode | undefined> = [
      undefined,
      { type: 'context', flag: 'clutch', value: true },
      { type: 'context', flag: 'b2b', value: true },
      { type: 'context', flag: 'playoffs', value: false },
      { type: 'range', field: 'period', min: 5 },
      { type: 'range', field: 'score_diff', min: 0 },
      { type: 'context', flag: 'home', value: true },
      { type: 'context', flag: 'home', value: false },
      { type: 'season', seasons: ['2025-26'] },
    ];
    const subjects: Array<[string, string, string[], string[]]> = [
      ['ada_arlo', 'gul', [], []],
      ['ada_arlo', 'gul', ['eli_elm'], []],
      ['ada_arlo', 'gul', [], ['cal_crane']],
      ['gus_gale', 'pin', ['kit_keel'], ['lou_lark']],
    ];
    const runner = await FulcrumQueryRunner.create(dataDir, { cacheSize: 0 });
    let matched = 0;
    let nonEmpty = 0;
    let cases = 0;
    try {
      for (const [subject, team, withIds, withoutIds] of subjects) {
        for (const filter of filters) {
          const ast = QueryASTSchema.parse({ version: 1, subjectPlayerId: subject, wowy: { withIds, withoutIds }, filter });
          const sql = (await runner.executeQuery(ast)).rawTotals;
          const oracle = evaluateQueryWithOracle(ast, team, dataset.stints, dataset.events);
          cases++;
          if (sql.cohortA.off.possessions > 0) nonEmpty++;
          const same = (['cohortA', 'cohortB'] as const).every((c) =>
            (['off', 'def'] as const).every((s) => RAW_FIELDS.every((f) => Math.abs(sql[c][s][f] - oracle[c][s][f]) <= 1e-6)),
          );
          if (same) matched++;
        }
      }
    } finally {
      runner.close();
    }
    note('raw-total oracle parity', matched === cases);
    note('oracle cases are not vacuous', nonEmpty >= cases / 2);
    const threeZones = new Set(NBAPlugin.zones.filter((z) => z.isThree).map((z) => z.id));
    note('shot zones agree with recorded points', dataset.events.every((e) => threeZones.has(e.shot_zone) === (e.event_type === 'shot_3')));
    note('shots carry their stint flags', dataset.events.some((e) => e.context_flags.includes('home')));
    note('unmutated copy validates', (await validateExternalDataset(dataDir, NBAPlugin)).ok);

    // Honest provenance on a real roster (ADR-0010 amendment): labelled, no foreign presets, no "synthetic" claim.
    const server = await createServer({ dataDir, autoSeed: false, logLevel: 'silent' });
    try {
      const spec = (await server.app.inject({ method: 'GET', url: '/api/openapi.json' })).json();
      const validator = createSpecValidator(spec);
      const meta = (await server.app.inject({ method: 'GET', url: '/api/meta' })).json();
      note('meta says ingested', meta.dataSource === 'ingested' && validator.validateComponent('MetaResponse', meta).ok);
      note(
        'ingested data is uncalibrated and its luck is league-average (ADR-0019 B / 0024 A)',
        server.runner.inferenceBasis.calibration === 'uncalibrated' && server.runner.inferenceBasis.shotModel.basis === 'league_average',
      );
      const health = (await server.app.inject({ method: 'GET', url: '/api/health' })).json();
      note('health validates for ingested', validator.validateComponent('HealthResponse', health).ok);
      const roster = new Set(server.runner.players.map((p) => p.id));
      note(
        'no preset names a player off the roster',
        (meta.presets as Array<{ ast: { subjectPlayerId: string } }>).every((p) => roster.has(p.ast.subjectPlayerId)),
      );
      const result = (
        await server.app.inject({ method: 'POST', url: '/api/query', payload: { version: 1, subjectPlayerId: 'ada_arlo' } })
      ).json();
      note('fingerprint caveat claims no synthetic league', !/synthetic/i.test(result.fingerprint?.caveat ?? 'synthetic'));
    } finally {
      await server.app.close();
    }

    const mutations: Array<[string, string, string]> = [
      ['stints', 'UPDATE t SET offense_ids = offense_ids[1:4]', 'lineup_size'],
      ['stints', 'UPDATE t SET possessions = -1', 'negative_value'],
      ['events', "UPDATE t SET stint_id = 'nope'", 'orphan_id'],
      ['events', 'ALTER TABLE t DROP COLUMN expected_value', 'missing_column'],
    ];
    for (const [index, [table, sql, code]] of mutations.entries()) {
      const dir = path.join(root, `mutated-${index}`);
      fs.mkdirSync(dir);
      for (const f of DATASET_FILES) fs.copyFileSync(path.join(dataDir, f), path.join(dir, f));
      const instance = await DuckDBInstance.create(':memory:');
      const conn = await instance.connect();
      try {
        await conn.run(`CREATE TABLE t AS SELECT * FROM read_parquet('${path.join(dataDir, `${table}.parquet`)}')`);
        await conn.run(sql);
        await conn.run(`COPY t TO '${path.join(dir, `${table}.parquet`)}' (FORMAT PARQUET)`);
      } finally {
        conn.closeSync();
        instance.closeSync();
      }
      const report = await validateExternalDataset(dir, NBAPlugin);
      const refused = await ensureDataset(dir, { log: () => undefined, warn: () => undefined }).then(
        () => false,
        () => true,
      );
      note(`validator + boot reject ${code}`, refused && report.errors.some((e) => e.code === code));
    }

    return {
      name: 'Real-data Ingestion Audit',
      passed: failed.length === 0,
      metric: `${total - failed.length}/${total} invariants, oracle ${matched}/${cases}`,
      threshold: '100% (ADR-0024)',
      details: { failed },
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
