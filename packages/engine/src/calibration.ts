import fs from 'node:fs';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import {
  estimateSigmas,
  getSportPlugin,
  regulationDurationSec,
  CalibrationError,
  DEFAULT_SPORT_ID,
  SYNTHETIC_BASIS,
  type InferenceBasis,
  type MeasuredSigmas,
  type RatingSigmas,
  type SportPlugin,
} from '@fulcrum/core';
import {
  CALIBRATION_FILE,
  inspectDataset,
  readManifest,
  sha256File,
  writeFileAtomic,
  type DatasetManifest,
  type DatasetSource,
} from './dataset.js';
import { num, sqlEscape, str } from './runner/util.js';

/** `CALIBRATION.json`: constants measured from one exact `stints.parquet` (ADR-0019 Amendment B). */
export interface CalibrationFile {
  version: 1;
  sport: string;
  /** Ties the constants to the data they were measured on: a re-ingest invalidates them. */
  stintsSha256: string;
  sigmas: MeasuredSigmas;
  games: number;
  stints: number;
  possessions: number;
  createdAt: string;
}

const SIGMA_KEYS = ['rating', 'netRating', 'xRating', 'xNetRating', 'pace'] as const;
/** Far above any per-possession scoring or pace SD; rejects a damaged or hand-edited file. */
const MAX_SIGMA = 10_000;

export interface DatasetProvenance {
  sigmas: RatingSigmas;
  basis: InferenceBasis;
}

/** The dataset's calibration file, or why it cannot be used. `null` = there is none. */
export function readCalibration(
  dataDir: string,
  sport: string,
): { calibration: CalibrationFile } | { rejected: string } | null {
  const file = path.join(dataDir, CALIBRATION_FILE);
  if (!fs.existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { rejected: `${CALIBRATION_FILE} is not valid JSON` };
  }
  const c = raw as Partial<CalibrationFile> | null;
  const valid = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v < MAX_SIGMA;
  if (!c || typeof c !== 'object' || c.version !== 1 || !c.sigmas || !SIGMA_KEYS.every((k) => valid(c.sigmas![k]))) {
    return { rejected: `${CALIBRATION_FILE} is missing required fields or has impossible values` };
  }
  if (c.sport !== sport) return { rejected: `${CALIBRATION_FILE} was measured for another sport` };
  if (c.stintsSha256 !== sha256File(path.join(dataDir, 'stints.parquet'))) {
    return { rejected: `${CALIBRATION_FILE} was measured on different stints (the dataset changed since)` };
  }
  return { calibration: c as CalibrationFile };
}

function shotModelBasis(manifest: DatasetManifest | null, source: DatasetSource): InferenceBasis['shotModel'] {
  const model = manifest?.shotQualityModel;
  if (model && typeof model.name === 'string') {
    // `league-zone-prior` manifests written before `shooterTalent` was recorded are known by name.
    const talent = typeof model.shooterTalent === 'boolean' ? model.shooterTalent : model.name === 'league-zone-prior' ? false : null;
    return { name: model.name, basis: talent === null ? 'unknown' : talent ? 'shooter_adjusted' : 'league_average' };
  }
  // The synthetic generator's own cross-fitted shooter-zone-context model names none in the manifest.
  return { name: null, basis: source === 'synthetic' ? 'shooter_adjusted' : 'unknown' };
}

/**
 * Which constants inference uses and what may be claimed from them: a matching calibration file, else the
 * built-ins (calibrated for synthetic data only). An unusable file is reported and treated as absent.
 */
export function resolveDatasetProvenance(
  dataDir: string,
  info: { source: DatasetSource; manifest: DatasetManifest | null },
  plugin: SportPlugin,
): DatasetProvenance {
  const shotModel = shotModelBasis(info.manifest, info.source);
  const found = readCalibration(dataDir, plugin.id);
  if (found && 'calibration' in found) {
    const { sigmas, games } = found.calibration;
    return {
      sigmas,
      basis: { calibration: 'measured', calibrationNote: `Uncertainty constants were measured on this dataset (${games} games).`, shotModel },
    };
  }
  if (found) console.warn(`[fulcrum] ${dataDir}: ignoring calibration: ${found.rejected}`);
  if (info.source === 'synthetic') {
    return { sigmas: plugin.ratingSigmas, basis: { ...SYNTHETIC_BASIS, shotModel } };
  }
  return {
    sigmas: plugin.ratingSigmas,
    basis: {
      calibration: 'uncalibrated',
      calibrationNote: `Uncertainty constants were measured on synthetic data, not on this dataset${found ? ` (${found.rejected})` : ''}; run \`pnpm calibrate <dataDir>\`.`,
      shotModel,
    },
  };
}

/** Measures the constants from `dataDir`'s stints and writes `CALIBRATION.json` next to them. */
export async function calibrateDataset(dataDir: string): Promise<CalibrationFile> {
  const { state, reason } = inspectDataset(dataDir);
  if (state !== 'valid' && state !== 'external') {
    throw new CalibrationError(`${dataDir} is not a usable dataset (state: ${state}${reason ? `, ${reason}` : ''})`);
  }
  const stintsPath = path.join(dataDir, 'stints.parquet');
  const stintsSha256 = sha256File(stintsPath);
  const instance = await DuckDBInstance.create(':memory:');
  try {
    const conn = await instance.connect();
    try {
      const from = (file: string) => `read_parquet('${sqlEscape(path.resolve(dataDir, file))}')`;
      const rows = (
        await conn.runAndReadAll(
          `SELECT game_id, period, start_sec, duration_sec, possessions, points, expected_points FROM ${from('stints.parquet')}`,
        )
      ).getRowObjects();
      const teamSport = (await conn.runAndReadAll(`SELECT ANY_VALUE(sport) AS sport FROM ${from('teams.parquet')}`)).getRowObjects();
      const sport = (readManifest(dataDir) as { sport?: string } | null)?.sport ?? (str(teamSport[0]?.['sport']) || DEFAULT_SPORT_ID);
      const estimate = estimateSigmas(
        rows.map((r) => ({
          gameId: str(r['game_id']),
          period: num(r['period']),
          startSec: num(r['start_sec']),
          durationSec: num(r['duration_sec']),
          possessions: num(r['possessions']),
          points: num(r['points']),
          expectedPoints: num(r['expected_points']),
        })),
        { regulationSec: regulationDurationSec(getSportPlugin(sport)) },
      );
      const calibration: CalibrationFile = {
        version: 1,
        sport,
        stintsSha256,
        ...estimate,
        createdAt: new Date().toISOString(),
      };
      writeFileAtomic(path.join(dataDir, CALIBRATION_FILE), `${JSON.stringify(calibration, null, 2)}\n`);
      return calibration;
    } finally {
      conn.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}
