import {
  buildCohortMetrics,
  buildResultWarnings,
  computeBalanceDiagnostics,
  computeDeltaCourtData,
  computeDeltaInference,
  computeOutlierFingerprint,
  evaluateCustomMetricExpression,
  metricScopes,
  regulationDurationSec,
  type BalanceRawSums,
  type GameClusterRow,
  type QueryAST,
  type QueryResult,
  type SportPlugin,
  type ShotDot,
  type ZoneRawAggregate,
} from '@fulcrum/core';
import { metricVarsForCohort, rowToRatioSums, rowToTotals } from './aggregates.js';
import { dateExtent, resolveContext } from './context.js';
import { coverageWarnings } from './coverage.js';
import { CohortSqlBuilder } from './cohort-sql.js';
import { shotEventsSql } from './shot-sql.js';
import type { EndpointDeps } from './types.js';
import { num, str } from './util.js';

/**
 * League points-per-shot by zone: the empirical-Bayes prior for the Delta Court's shrunk PPS delta. One
 * scan per runner (cached), on its own governed connection like every other statement.
 */
const leagueZonePpsCache = new WeakMap<EndpointDeps, Promise<Record<string, number>>>();
function loadLeagueZonePps(deps: EndpointDeps, plugin: SportPlugin): Promise<Record<string, number>> {
  let pending = leagueZonePpsCache.get(deps);
  if (!pending) {
    pending = deps
      .queryAll(
        `SELECT shot_zone, AVG(value) AS pps FROM events WHERE ${shotEventsSql(plugin)} GROUP BY shot_zone`,
      )
      .then((res) => Object.fromEntries(res.getRowObjects().map((r) => [str(r['shot_zone']), num(r['pps'])])));
    leagueZonePpsCache.set(deps, pending);
    pending.catch(() => leagueZonePpsCache.delete(deps));
  }
  return pending;
}

/** The WOWY split card: cohort metrics, deltas + inference, Delta Court, fingerprint. */
export async function computeQuery(deps: EndpointDeps, ast: QueryAST): Promise<QueryResult> {
  const startMs = performance.now();
  const ctx = resolveContext(deps.index, ast, deps.sport, deps.coverage);
  const { plugin, subject, team } = ctx;
  const sql = new CohortSqlBuilder(ctx.ast, team.id, ctx.shortName, plugin, ctx.gameIds);
  const compiled = sql.compiled;

  const [offRes, defRes, zoneRes, dotsRes, clusterRes, balanceRes, paceRes, leagueZonePps] = await Promise.all([
    deps.queryAll(sql.stintAggregates('offense')),
    deps.queryAll(sql.stintAggregates('defense')),
    deps.queryAll(sql.zoneAggregates(subject.id)),
    deps.queryAll(sql.shotDots()),
    deps.queryAll(sql.gameClusters()),
    deps.queryAll(sql.balance()),
    deps.queryAll(sql.paceWindows()),
    loadLeagueZonePps(deps, plugin),
  ]);

  const offRows = offRes.getRowObjects();
  const defRows = defRes.getRowObjects();
  const offARow = offRows.find((r) => str(r['cohort']) === 'a');
  const offBRow = offRows.find((r) => str(r['cohort']) === 'b');
  const defARow = defRows.find((r) => str(r['cohort']) === 'a');
  const defBRow = defRows.find((r) => str(r['cohort']) === 'b');

  const zonesA: ZoneRawAggregate[] = [];
  const zonesB: ZoneRawAggregate[] = [];
  let sumXA = 0;
  let sumYA = 0;
  let cntA = 0;
  let sumXB = 0;
  let sumYB = 0;
  let cntB = 0;
  let subjectShotsA = 0;
  let subjectShotsB = 0;
  let keyA = 0;
  let keyB = 0;
  const keyZones = new Set(plugin.keyZone.zoneIds);

  for (const r of zoneRes.getRowObjects()) {
    const cohort = str(r['cohort']);
    const zoneId = str(r['shot_zone']);
    const attempts = num(r['attempts']);
    const subjectAttempts = num(r['subject_attempts']);
    const item: ZoneRawAggregate = {
      zoneId,
      attempts,
      makes: num(r['makes']),
      points: num(r['points']),
      expectedPoints: num(r['expected_points']),
      isThree: plugin.getZoneById(zoneId)?.isThree ?? false,
    };
    if (cohort === 'a') {
      zonesA.push(item);
      sumXA += num(r['sum_x']);
      sumYA += num(r['sum_y']);
      cntA += attempts;
      subjectShotsA += subjectAttempts;
      if (keyZones.has(zoneId)) keyA += attempts;
    } else {
      zonesB.push(item);
      sumXB += num(r['sum_x']);
      sumYB += num(r['sum_y']);
      cntB += attempts;
      subjectShotsB += subjectAttempts;
      if (keyZones.has(zoneId)) keyB += attempts;
    }
  }

  const shotDots: ShotDot[] = dotsRes.getRowObjects().map((r) => ({
    cohort: str(r['cohort']) === 'a' ? 'a' : 'b',
    x: num(r['x']),
    y: num(r['y']),
    value: num(r['value']),
    made: num(r['value']) > 0,
    expectedValue: num(r['expected_value']),
    zoneId: str(r['shot_zone']),
  }));

  const clusterRows: Record<'a' | 'b', Map<string, GameClusterRow>> = { a: new Map(), b: new Map() };
  for (const r of clusterRes.getRowObjects()) {
    const bucket = clusterRows[str(r['cohort']) === 'a' ? 'a' : 'b'];
    const gameId = str(r['game_id']);
    const row = bucket.get(gameId) ?? { gameId, offPts: 0, offPoss: 0, defPts: 0, defPoss: 0 };
    if (str(r['side']) === 'off') {
      row.offPts = num(r['pts']);
      row.offPoss = num(r['poss']);
    } else {
      row.defPts = num(r['pts']);
      row.defPoss = num(r['poss']);
    }
    bucket.set(gameId, row);
  }
  const clustersA = [...clusterRows.a.values()];
  const clustersB = [...clusterRows.b.values()];

  const paceRows = paceRes.getRowObjects();
  const varianceFor = (
    off: Record<string, unknown> | undefined,
    cohort: 'a' | 'b',
    clusters: GameClusterRow[],
  ) => ({
    ts: rowToRatioSums(off, 'ts'),
    efg: rowToRatioSums(off, 'efg'),
    three: rowToRatioSums(off, 'three'),
    // One cluster per paired window (see `CohortSqlBuilder.paceWindows`).
    pace: rowToRatioSums(
      paceRows.find((r) => str(r['cohort']) === cohort),
      'pace',
    ),
    gameClusters: clusters,
  });

  const regulationSec = regulationDurationSec(plugin);
  const cohortA = buildCohortMetrics({
    label: compiled.cohortALabel,
    regulationSec,
    scoringUnit: plugin.scoringUnit,
    sigmas: deps.sigmas,
    off: rowToTotals(offARow),
    def: rowToTotals(defARow),
    subjectRimAttempts: keyA,
    subjectTotalAttempts: cntA,
    variance: varianceFor(offARow, 'a', clustersA),
  });
  const cohortB = buildCohortMetrics({
    label: compiled.cohortBLabel,
    regulationSec,
    scoringUnit: plugin.scoringUnit,
    sigmas: deps.sigmas,
    off: rowToTotals(offBRow),
    def: rowToTotals(defBRow),
    subjectRimAttempts: keyB,
    subjectTotalAttempts: cntB,
    variance: varianceFor(offBRow, 'b', clustersB),
  });

  const subjectId = ast.subjectPlayerId;
  const isOnOffSplit =
    ast.wowy.withIds.filter((id) => id !== subjectId).length === 0 &&
    ast.wowy.withoutIds.filter((id) => id !== subjectId).length === 0;
  const { deltaHalos, inference, reliability } = computeDeltaInference({
    cohortA,
    cohortB,
    clustersA,
    clustersB,
    isOnOffSplit,
    sigmas: deps.sigmas,
    uncalibrated: deps.basis.calibration === 'uncalibrated',
    reliabilitySigma: plugin.ratingSigmas.rating,
  });
  // Reliability describes the A-vs-B comparison (SE of the NetRtg delta), not one cohort's size.
  cohortA.reliability = reliability;
  cohortB.reliability = reliability;

  const balanceRows = balanceRes.getRowObjects();
  const toBalance = (cohort: 'a' | 'b'): BalanceRawSums => {
    const r = balanceRows.find((x) => str(x['cohort']) === cohort);
    return {
      possessions: num(r?.['poss']),
      ...Object.fromEntries(plugin.balanceCovariates.map((d, i) => [d.id, num(r?.[`bal_${i}`])])),
      scoreDiffSum: num(r?.['sd1']),
      scoreDiffSqSum: num(r?.['sd2']),
    };
  };
  const balance = computeBalanceDiagnostics(toBalance('a'), toBalance('b'), plugin.balanceCovariates);
  const warnings = [
    ...coverageWarnings(ast, plugin, deps.coverage),
    ...buildResultWarnings({ ast, inference, balance, scoreStateFlags: plugin.scoreStateFlags, basis: deps.basis }),
  ];

  const varsA = metricVarsForCohort(cohortA, plugin);
  const varsB = metricVarsForCohort(cohortB, plugin);
  const customDeltas: Record<string, number> = {};
  for (const cm of ast.customMetrics) {
    const va = evaluateCustomMetricExpression(cm.expression, varsA);
    const vb = evaluateCustomMetricExpression(cm.expression, varsB);
    cohortA.customMetrics[cm.id] = va;
    cohortB.customMetrics[cm.id] = vb;
    customDeltas[cm.id] = va - vb;
  }

  const deltaCourt = computeDeltaCourtData({
    plugin,
    cohortAZones: zonesA,
    cohortBZones: zonesB,
    centroidA: cntA > 0 ? { x: sumXA / cntA, y: sumYA / cntA, count: cntA } : null,
    centroidB: cntB > 0 ? { x: sumXB / cntB, y: sumYB / cntB, count: cntB } : null,
    shotDots,
    leagueZonePps,
  });

  const { start: minDate, end: maxDate } = dateExtent(
    [offARow?.['min_date'], offBRow?.['min_date']],
    [offARow?.['max_date'], offBRow?.['max_date']],
  );

  const gamesCount = Math.max(num(offARow?.['games_cnt']), num(offBRow?.['games_cnt']));
  const lowSampleWarning =
    cohortA.possessions < ast.minPossessions || cohortB.possessions < ast.minPossessions;

  const zoneFreq = (zones: typeof deltaCourt.zones, ids: readonly string[], cohort: 'a' | 'b') => {
    const total = cohort === 'a' ? cntA : cntB;
    if (total <= 0) return 0;
    const sum = zones
      .filter((z) => ids.includes(z.zoneId))
      .reduce((acc, z) => acc + (cohort === 'a' ? z.withAttempts : z.withoutAttempts), 0);
    return sum / total;
  };

  const offAFga = num(offARow?.['fga']);
  const offBFga = num(offBRow?.['fga']);
  const fingerprintInput = (
    cohort: 'a' | 'b',
    m: typeof cohortA,
    subjectShots: number,
    offFga: number,
  ) => ({
    netRtg: m.netRtg,
    offRtg: m.offRtg,
    defRtg: m.defRtg,
    xNetRtg: m.xNetRtg,
    xOffRtg: m.xOffRtg,
    xDefRtg: m.xDefRtg,
    pace: m.pace,
    tsPct: m.tsPct,
    efgPct: m.efgPct,
    luckOffDelta: m.luckOffDelta,
    shotShare: offFga > 0 ? subjectShots / offFga : 0,
    ...Object.fromEntries(
      plugin.zoneGroups.map((g) => [g.metricId, zoneFreq(deltaCourt.zones, g.zoneIds, cohort)]),
    ),
  });
  const fingerprint = computeOutlierFingerprint(
    fingerprintInput('a', cohortA, subjectShotsA, offAFga),
    fingerprintInput('b', cohortB, subjectShotsB, offBFga),
    [...deps.leagueBaselines],
    {
      plugin,
      sigmas: deps.sigmas,
      uncalibrated: deps.basis.calibration === 'uncalibrated',
      shotModel: deps.basis.shotModel,
      excludePlayerId: subject.id,
      dataSource: deps.dataSource,
      // One population per metric: shot-diet shares are team shots in ON/OFF splits, subject shots otherwise.
      shotDietScope: isOnOffSplit ? 'team' : 'subject',
      sampleA: { possessions: cohortA.possessions, fga: offAFga, shots: cntA },
      sampleB: { possessions: cohortB.possessions, fga: offBFga, shots: cntB },
    },
  );

  const queryTimeMs = Number((performance.now() - startMs).toFixed(2));

  return {
    ast,
    subject,
    team,
    cohortA,
    cohortB,
    deltaHalos,
    inference,
    inferenceBasis: deps.basis,
    reliability,
    metricScopes: metricScopes(isOnOffSplit),
    balance,
    rawTotals: {
      cohortA: { off: rowToTotals(offARow), def: rowToTotals(defARow) },
      cohortB: { off: rowToTotals(offBRow), def: rowToTotals(defBRow) },
    },
    warnings,
    deltas: {
      netRtg: cohortA.netRtg - cohortB.netRtg,
      xNetRtg: cohortA.xNetRtg - cohortB.xNetRtg,
      offRtg: cohortA.offRtg - cohortB.offRtg,
      xOffRtg: cohortA.xOffRtg - cohortB.xOffRtg,
      defRtg: cohortA.defRtg - cohortB.defRtg,
      xDefRtg: cohortA.xDefRtg - cohortB.xDefRtg,
      pace: cohortA.pace - cohortB.pace,
      tsPct: cohortA.tsPct - cohortB.tsPct,
      efgPct: cohortA.efgPct - cohortB.efgPct,
      threeFreq: cohortA.threeFreq - cohortB.threeFreq,
      rimFreq: cohortA.rimFreq - cohortB.rimFreq,
      customMetrics: customDeltas,
    },
    deltaCourt,
    fingerprint,
    lowSampleWarning,
    dateRange: { start: minDate, end: maxDate },
    gamesCount,
    queryTimeMs,
    sqlPreview: {
      cohortAWhere: compiled.displayAWhere,
      cohortBWhere: compiled.displayBWhere,
    },
    footnote: ctx.footnote(),
  };
}
