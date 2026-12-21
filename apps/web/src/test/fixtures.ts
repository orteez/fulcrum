import {
  buildCohortMetrics,
  computeBalanceDiagnostics,
  computeDeltaCourtData,
  computeDeltaInference,
  metricScopes,
  NBAPlugin,
  QueryASTSchema,
  type PlayerMeta,
  type QueryAST,
  type QueryResult,
  type RawTeamTotals,
  type TeamMeta,
  type ZoneRawAggregate,
} from '@fulcrum/core';

export const JOKIC: PlayerMeta = {
  id: 'nikola_jokic',
  sport: 'nba',
  name: 'Nikola Jokic',
  shortName: 'Jokic',
  teamId: 'den',
  position: 'C',
  jersey: 15,
  aliases: ['joker'],
  archetype: 'Hub',
};

export const DEN: TeamMeta = {
  id: 'den',
  sport: 'nba',
  abbr: 'DEN',
  name: 'Nuggets',
  city: 'Denver',
  primaryColor: '#0e2240',
  secondaryColor: '#fec524',
};

export function makeAst(overrides: Partial<QueryAST> = {}): QueryAST {
  return QueryASTSchema.parse({
    version: 1,
    sport: 'nba',
    subjectPlayerId: 'nikola_jokic',
    wowy: { withIds: ['jamal_murray'], withoutIds: [] },
    ...overrides,
  });
}

function totals(scale: number, ptsPer100: number, xPtsPer100: number): RawTeamTotals {
  const poss = 400 * scale;
  return {
    possessions: poss,
    durationSec: poss * 14.4,
    points: (poss * ptsPer100) / 100,
    expectedPoints: (poss * xPtsPer100) / 100,
    fga: 0.86 * poss,
    fgm: 0.41 * poss,
    fg3a: 0.36 * poss,
    fg3m: 0.13 * poss,
    fta: 0.2 * poss,
    ftm: 0.16 * poss,
    tov: 0.13 * poss,
    oreb: 0.1 * poss,
  };
}

const ZONES_A: ZoneRawAggregate[] = [
  { zoneId: 'rim', attempts: 120, makes: 78, points: 156, expectedPoints: 146, isThree: false },
  { zoneId: 'paint', attempts: 40, makes: 16, points: 32, expectedPoints: 34, isThree: false },
  { zoneId: 'mid', attempts: 30, makes: 12, points: 24, expectedPoints: 26, isThree: false },
];
const ZONES_B: ZoneRawAggregate[] = [
  { zoneId: 'rim', attempts: 80, makes: 46, points: 92, expectedPoints: 96, isThree: false },
  { zoneId: 'paint', attempts: 50, makes: 19, points: 38, expectedPoints: 40, isThree: false },
  { zoneId: 'mid', attempts: 60, makes: 24, points: 48, expectedPoints: 50, isThree: false },
];

/** A realistic `QueryResult` built with the real @fulcrum/core cohort + delta-court transforms. */
export function makeQueryResult(opts: { onOff?: boolean; label?: string; name?: string; footnote?: string } = {}): QueryResult {
  const ast = opts.onOff
    ? makeAst({ wowy: { withIds: [], withoutIds: [] } })
    : makeAst({ wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] } });

  const offA = totals(1.1, 121.3, 117.8);
  const defA = totals(1.1, 110.2, 112.0);
  const offB = totals(0.7, 112.5, 113.4);
  const defB = totals(0.7, 115.9, 114.6);
  const cohortA = buildCohortMetrics({
    label: opts.label ?? (opts.onOff ? 'Jokic ON' : 'w/ Murray, w/o Gordon'),
    off: offA,
    def: defA,
    subjectRimAttempts: 120,
    subjectTotalAttempts: 190,
  });
  const cohortB = buildCohortMetrics({
    label: opts.onOff ? 'Jokic OFF' : 'Everything else',
    off: offB,
    def: defB,
    subjectRimAttempts: 80,
    subjectTotalAttempts: 190,
  });

  const deltas = {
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
    customMetrics: {},
  };

  const { deltaHalos, inference, reliability } = computeDeltaInference({
    cohortA,
    cohortB,
    isOnOffSplit: Boolean(opts.onOff),
  });
  const zeroSums = {
    possessions: 100,
    vsTop10Def: 0,
    garbageTime: 0,
    clutch: 0,
    playoffs: 0,
    b2b: 0,
    lateGame: 25,
    scoreDiffSum: 0,
    scoreDiffSqSum: 4000,
  };

  const subject = opts.name ? { ...JOKIC, name: opts.name } : JOKIC;

  return {
    ast,
    subject,
    team: DEN,
    cohortA,
    cohortB,
    deltas,
    deltaHalos,
    inference,
    reliability,
    metricScopes: metricScopes(Boolean(opts.onOff)),
    balance: computeBalanceDiagnostics(zeroSums, zeroSums),
    rawTotals: { cohortA: { off: offA, def: defA }, cohortB: { off: offB, def: defB } },
    warnings: [],
    deltaCourt: computeDeltaCourtData({
      plugin: NBAPlugin,
      cohortAZones: ZONES_A,
      cohortBZones: ZONES_B,
      centroidA: { x: 0, y: 9, count: 190 },
      centroidB: { x: 0, y: 12, count: 190 },
    }),
    lowSampleWarning: false,
    dateRange: { start: '2024-10-22', end: '2025-04-13' },
    gamesCount: 58,
    queryTimeMs: 12,
    sqlPreview: { cohortAWhere: '1=1', cohortBWhere: '1=1' },
    footnote: opts.footnote ?? 'Regular season, garbage time excluded',
  };
}
