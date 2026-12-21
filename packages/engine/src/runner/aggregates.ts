import type { buildCohortMetrics, RatioSums, RawTeamTotals, SportPlugin } from '@fulcrum/core';
import { num } from './util.js';

export function emptyTotals(): RawTeamTotals {
  return {
    possessions: 0,
    durationSec: 0,
    points: 0,
    expectedPoints: 0,
    fga: 0,
    fgm: 0,
    fg3a: 0,
    fg3m: 0,
    fta: 0,
    ftm: 0,
    tov: 0,
    oreb: 0,
  };
}

export function rowToTotals(row: Record<string, unknown> | undefined): RawTeamTotals {
  if (!row) return emptyTotals();
  return {
    possessions: num(row['possessions']),
    durationSec: num(row['duration_sec']),
    points: num(row['points']),
    expectedPoints: num(row['expected_points']),
    fga: num(row['fga']),
    fgm: num(row['fgm']),
    fg3a: num(row['fg3a']),
    fg3m: num(row['fg3m']),
    fta: num(row['fta']),
    ftm: num(row['ftm']),
    tov: num(row['tov']),
    oreb: num(row['oreb']),
  };
}

/** SQL for the stint-level sufficient statistics of a ratio estimator sum(y)/sum(x) (ADR-0019). */
export function ratioSumsSql(prefix: string, y: string, x: string): string {
  const yy = `CAST(${y} AS DOUBLE)`;
  const xx = `CAST(${x} AS DOUBLE)`;
  return `COUNT(*) AS ${prefix}_n,
      COALESCE(SUM(${yy}), 0) AS ${prefix}_sy,
      COALESCE(SUM(${xx}), 0) AS ${prefix}_sx,
      COALESCE(SUM(${yy} * ${yy}), 0) AS ${prefix}_syy,
      COALESCE(SUM(${yy} * ${xx}), 0) AS ${prefix}_sxy,
      COALESCE(SUM(${xx} * ${xx}), 0) AS ${prefix}_sxx`;
}

export function rowToRatioSums(row: Record<string, unknown> | undefined, prefix: string): RatioSums {
  return {
    n: num(row?.[`${prefix}_n`]),
    sumY: num(row?.[`${prefix}_sy`]),
    sumX: num(row?.[`${prefix}_sx`]),
    sumYY: num(row?.[`${prefix}_syy`]),
    sumXY: num(row?.[`${prefix}_sxy`]),
    sumXX: num(row?.[`${prefix}_sxx`]),
  };
}

/**
 * Values bound to custom-metric variables for one cohort: the generic whitelist plus whatever the
 * sport plugin declares in `customMetricVars` (read off the cohort metrics by name).
 */
export function metricVarsForCohort(
  m: ReturnType<typeof buildCohortMetrics>,
  plugin: Pick<SportPlugin, 'customMetricVars'>,
): Record<string, number> {
  const vars: Record<string, number> = {
    offRtg: m.offRtg,
    defRtg: m.defRtg,
    netRtg: m.netRtg,
    xOffRtg: m.xOffRtg,
    xDefRtg: m.xDefRtg,
    xNetRtg: m.xNetRtg,
    pace: m.pace,
    tsPct: m.tsPct,
    efgPct: m.efgPct,
    threeFreq: m.threeFreq,
    possessions: m.possessions,
    luckOffDelta: m.luckOffDelta,
    luckNetDelta: m.luckNetDelta,
  };
  const bag = m as unknown as Record<string, unknown>;
  for (const name of plugin.customMetricVars) {
    const v = bag[name];
    vars[name] = typeof v === 'number' ? v : 0;
  }
  return vars;
}
