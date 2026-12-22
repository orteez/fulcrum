import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSportPlugin, QueryASTSchema, RATING_SIGMA, X_RATING_SIGMA } from '@fulcrum/core';
import { calibrateDataset, readCalibration, resolveDatasetProvenance } from '../calibration.js';
import { CALIBRATION_FILE, DATASET_FILES, readManifest, type DatasetManifest } from '../dataset.js';
import { writeDatasetToParquet } from '../generator.js';
import { FulcrumQueryRunner } from '../query-runner.js';

const NBA = getSportPlugin('nba');
const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-calibration-'));
  dirs.push(dir);
  return dir;
};

let synthetic: string;
let external: string;

beforeAll(async () => {
  synthetic = tmp();
  await writeDatasetToParquet(synthetic);
  // The same rows with no manifest: an external dataset.
  external = tmp();
  for (const f of DATASET_FILES) fs.copyFileSync(path.join(synthetic, f), path.join(external, f));
}, 120_000);
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const ast = QueryASTSchema.parse({ version: 1, sport: 'nba', subjectPlayerId: 'nikola_jokic' });

describe('calibrateDataset on the synthetic data', () => {
  it('recovers the constants measured on the generator, deterministically', async () => {
    const dir = tmp();
    for (const f of DATASET_FILES) fs.copyFileSync(path.join(synthetic, f), path.join(dir, f));
    const first = await calibrateDataset(dir);
    const { sigmas } = first;
    expect(Math.abs(sigmas.rating / RATING_SIGMA - 1)).toBeLessThan(0.03);
    expect(Math.abs(sigmas.xRating / X_RATING_SIGMA - 1)).toBeLessThan(0.02);
    expect(Math.abs(sigmas.netRating / NBA.ratingSigmas.netRating - 1)).toBeLessThan(0.03);
    expect(Math.abs(sigmas.xNetRating / NBA.ratingSigmas.xNetRating - 1)).toBeLessThan(0.02);
    // The built-in pace constant (18) is conservative: the paired-window estimate is ~15.4 (Amendment B).
    expect(sigmas.pace).toBeGreaterThan(14.5);
    expect(sigmas.pace).toBeLessThan(16.5);
    expect((await calibrateDataset(dir)).sigmas).toEqual(sigmas);
  });
});

describe('dataset provenance', () => {
  const provenance = (dir: string, source: 'synthetic' | 'external' | 'ingested', manifest: DatasetManifest | null) =>
    resolveDatasetProvenance(dir, { source, manifest }, NBA);
  const withModel = (model: DatasetManifest['shotQualityModel']) => ({ ...readManifest(synthetic)!, shotQualityModel: model });

  it('takes the shot model basis from the manifest, not the source name', () => {
    expect(provenance(synthetic, 'synthetic', readManifest(synthetic)).basis).toMatchObject({
      calibration: 'built_in',
      shotModel: { basis: 'shooter_adjusted' },
    });
    expect(provenance(external, 'external', null).basis).toMatchObject({ calibration: 'uncalibrated', shotModel: { basis: 'unknown' } });
    const basis = (m: DatasetManifest['shotQualityModel']) => provenance(external, 'ingested', withModel(m)).basis.shotModel.basis;
    expect(basis({ name: 'league-zone-prior', version: '1.0.0' })).toBe('league_average');
    expect(basis({ name: 'league-zone-prior', version: '1.0.0', shooterTalent: false })).toBe('league_average');
    expect(basis({ name: 'my-model', version: '1' })).toBe('unknown');
    expect(basis({ name: 'my-model', version: '1', shooterTalent: true })).toBe('shooter_adjusted');
  });

  it('rejects a calibration that is damaged, stale or for another sport', async () => {
    const dir = tmp();
    for (const f of DATASET_FILES) fs.copyFileSync(path.join(synthetic, f), path.join(dir, f));
    const good = await calibrateDataset(dir);
    const file = path.join(dir, CALIBRATION_FILE);
    const rejected = (contents: unknown) => {
      fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
      const found = readCalibration(dir, NBA.id);
      expect(provenance(dir, 'external', null).basis.calibration).toBe('uncalibrated');
      return found && 'rejected' in found ? found.rejected : undefined;
    };
    expect(rejected('{nope')).toContain('not valid JSON');
    expect(rejected({ ...good, sigmas: { ...good.sigmas, rating: -1 } })).toContain('impossible');
    expect(rejected({ ...good, sport: 'hockey' })).toContain('another sport');
    expect(rejected({ ...good, stintsSha256: '0'.repeat(64) })).toContain('different stints');
  });
});

describe('uncalibrated external data end to end', () => {
  it('flags nothing from a constant sigma until calibrated, then uses the measured constants', async () => {
    const dir = tmp();
    for (const f of DATASET_FILES) fs.copyFileSync(path.join(synthetic, f), path.join(dir, f));
    const before = await FulcrumQueryRunner.create(dir);
    const query = await before.executeQuery(ast);
    const chem = await before.executeChemistryQuery(ast);

    expect(query.inferenceBasis.calibration).toBe('uncalibrated');
    expect(query.warnings.join(' ')).toContain('pnpm calibrate');
    expect(query.warnings.join(' ')).toContain('shooting above expectation');
    for (const d of Object.values(query.deltaHalos)) {
      if (d.seMethod === 'constant_sigma') expect(d.distinguishable).toBe(false);
    }
    expect(chem.edges.every((e) => e.uncalibrated && !e.distinguishable)).toBe(true);
    expect(chem.inference!.discoveries).toBe(0);
    expect(query.fingerprint!.items.find((i) => i.metricId === 'netRtg')).toMatchObject({ uncalibrated: true, tier: 'muted' });

    const calibration = await calibrateDataset(dir);
    const after = await FulcrumQueryRunner.create(dir);
    expect(after.inferenceBasis.calibration).toBe('measured');
    const calibrated = await after.executeQuery(ast);
    const calibratedChem = await after.executeChemistryQuery(ast);
    expect(calibratedChem.edges.some((e) => e.uncalibrated)).toBe(false);
    const edge = chem.edges.findIndex((e) => e.netRtgDeltaSE !== null);
    expect(calibratedChem.edges[edge]!.netRtgDeltaSE! / chem.edges[edge]!.netRtgDeltaSE!).toBeCloseTo(
      calibration.sigmas.rating / RATING_SIGMA,
      6,
    );
    expect(calibrated.fingerprint!.items.some((i) => i.uncalibrated)).toBe(false);
  });
});
