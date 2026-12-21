import { expect } from 'vitest';
import type { QueryResult } from '@fulcrum/core';
import type { evaluateQueryWithOracle } from '../reference-oracle.js';

type OracleCohort = ReturnType<typeof evaluateQueryWithOracle>['cohortA'];

/**
 * Independent re-derivation of the headline metrics from RAW totals (deliberately shares no code with
 * `buildCohortMetrics`; ADR-0019). If both layers shared a convention bug, parity tests alone would
 * miss it, so the formulas below are written from the textbook definitions.
 */
export function refMetrics(c: OracleCohort) {
  const { off, def } = c;
  const per100 = (n: number, poss: number) => (poss > 0 ? (100 * n) / poss : 0);
  const tsa = off.fga + 0.44 * off.fta;
  const minutesPerSide = (off.durationSec + def.durationSec) / 2 / 60;
  const FT_PRIOR = 0.8;
  return {
    offRtg: per100(off.points, off.possessions),
    defRtg: per100(def.points, def.possessions),
    xOffRtg: per100(off.expectedPoints, off.possessions),
    xDefRtg: per100(def.expectedPoints, def.possessions),
    tsPct: tsa > 0 ? off.points / (2 * tsa) : 0,
    efgPct: off.fga > 0 ? (off.fgm + 0.5 * off.fg3m) / off.fga : 0,
    xEfgPct: off.fga > 0 ? (off.expectedPoints - FT_PRIOR * off.fta) / (2 * off.fga) : 0,
    threeFreq: off.fga > 0 ? off.fg3a / off.fga : 0,
    pace: minutesPerSide > 0 ? (((off.possessions + def.possessions) / 2) / minutesPerSide) * 48 : 0,
    rimFreq: c.shotAttempts > 0 ? c.rimAttempts / c.shotAttempts : 0,
  };
}

export const RAW_FIELDS = ['possessions', 'durationSec', 'points', 'expectedPoints', 'fga', 'fgm', 'fg3a', 'fg3m', 'fta', 'ftm', 'tov', 'oreb'] as const;

/** SQL cohort totals must equal the brute-force oracle totals field by field, before any metric layer. */
export function expectRawParity(label: string, sql: QueryResult['rawTotals'], oracle: ReturnType<typeof evaluateQueryWithOracle>) {
  for (const cohort of ['cohortA', 'cohortB'] as const) {
    for (const side of ['off', 'def'] as const) {
      for (const f of RAW_FIELDS) {
        expect(sql[cohort][side][f], `${label} ${cohort}.${side}.${f}`).toBeCloseTo(oracle[cohort][side][f], 6);
      }
    }
  }
}
