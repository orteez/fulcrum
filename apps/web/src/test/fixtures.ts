import {
  buildCohortMetrics,
  computeBalanceDiagnostics,
  type ChemistryGraphData,
  type StintRibbonData,
  type StintRibbonSegment,
  computeDeltaCourtData,
  computeDeltaInference,
  computeOutlierFingerprint,
  FINGERPRINT_METRICS,
  type FingerprintMetricId,
  metricScopes,
  SYNTHETIC_BASIS,
  NBAPlugin,
  regulationDurationSec,
  QueryASTSchema,
  type MetaResponse,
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
    regulationSec: regulationDurationSec(NBAPlugin),
    off: offA,
    def: defA,
    subjectRimAttempts: 120,
    subjectTotalAttempts: 190,
  });
  const cohortB = buildCohortMetrics({
    label: opts.onOff ? 'Jokic OFF' : 'Everything else',
    regulationSec: regulationDurationSec(NBAPlugin),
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
    inferenceBasis: SYNTHETIC_BASIS,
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

/** Small chemistry graph: Jokic plus three teammates (WITH / WITHOUT / neutral). */
export function makeChemistryData(): ChemistryGraphData {
  const node = (id: string, name: string, role: 'subject' | 'with' | 'without' | 'neutral', poss: number, net: number) => ({
    playerId: id,
    name,
    shortName: name.split(' ')[1] ?? name,
    position: 'G',
    jersey: 1,
    role,
    possessions: poss,
    offRtg: 115,
    defRtg: 115 - net,
    netRtg: net,
    shotShare: 0.2,
    usageRipplePct: 0,
    netRtgRipple: 0,
  });
  const edge = (a: string, b: string, poss: number, net: number) => ({
    source: a,
    target: b,
    sharedPossessions: poss,
    offRtg: 115,
    defRtg: 115 - net,
    netRtg: net,
    netRtgDelta: net - 2,
    sharedDefPossessions: poss,
    netRtgDeltaSE: 1.5,
    lowSample: poss < 150,
    isSubjectEdge: a === 'nikola_jokic' || b === 'nikola_jokic',
  });
  return {
    team: DEN,
    subjectPlayerId: 'nikola_jokic',
    teamBaselineNetRtg: 2,
    minEdgePossessions: 150,
    teamBaselineOffRtg: 115,
    teamBaselineDefRtg: 113,
    nodes: [
      node('nikola_jokic', 'Nikola Jokic', 'subject', 3000, 6),
      node('jamal_murray', 'Jamal Murray', 'with', 2200, 8),
      node('aaron_gordon', 'Aaron Gordon', 'without', 900, -3),
      node('michael_porter', 'Michael Porter', 'neutral', 1500, 4),
    ],
    edges: [
      edge('nikola_jokic', 'jamal_murray', 2100, 8),
      edge('nikola_jokic', 'aaron_gordon', 70, -3),
      edge('nikola_jokic', 'michael_porter', 1400, 4),
      edge('jamal_murray', 'michael_porter', 900, 5),
    ],
    queryTimeMs: 5,
    footnote: 'Regular season',
  };
}

/** Ribbon data containing an overtime stint (period 5) so the overtime-aware axis is exercised. */
export function makeRibbonData(): StintRibbonData {
  const seg = (id: string, period: number, startSec: number, durationSec: number, net: number, match: boolean): StintRibbonSegment => ({
    stintId: id,
    gameId: 'g1',
    gameDate: '2025-01-05',
    period,
    startSec,
    endSec: startSec + durationSec,
    durationSec,
    possessions: durationSec >= 60 ? 12 : 3,
    defPossessions: durationSec >= 60 ? 12 : 3,
    pace: 98,
    offRtg: 110 + net / 2,
    defRtg: 110 - net / 2,
    netRtg: net,
    scoreDiff: 0,
    lineupIds: ['nikola_jokic', 'jamal_murray'],
    matchesCohortA: match,
    contextFlags: [],
  });
  const segments = [
    seg('s1', 1, 0, 300, 12, true),
    seg('s2', 2, 720, 120, -8, false),
    seg('s3', 4, 2640, 240, 3, true),
    seg('s4', 5, 2880, 180, 20, false),
  ];
  const game = {
    gameId: 'g1',
    gameDate: '2025-01-05',
    opponentAbbr: 'BOS',
    isPlayoffs: false,
    possessions: 200,
    pace: 98,
    netRtg: 4,
    cohortAPoss: 120,
    cohortANetRtg: 6,
  };
  return {
    team: DEN,
    subjectPlayerId: 'nikola_jokic',
    selectedGameId: 'g1',
    availableGames: [game],
    gameSegments: segments,
    continuityBands: [
      {
        playerId: 'nikola_jokic',
        shortName: 'Jokic',
        position: 'C',
        spans: [{ startSec: 0, endSec: 300, matchesCohortA: true }],
        totalSec: 300,
      },
    ],
    seasonGames: [game],
    queryTimeMs: 4,
    footnote: 'Regular season',
  };
}

export const MURRAY: PlayerMeta = {
  id: 'jamal_murray',
  sport: 'nba',
  name: 'Jamal Murray',
  shortName: 'Murray',
  teamId: 'den',
  position: 'G',
  jersey: 27,
  aliases: [],
  archetype: 'Scorer',
};

export const GORDON: PlayerMeta = {
  id: 'aaron_gordon',
  sport: 'nba',
  name: 'Aaron Gordon',
  shortName: 'Gordon',
  teamId: 'den',
  position: 'F',
  jersey: 50,
  aliases: [],
  archetype: 'Wing',
};

/** Minimal `/api/meta` payload built from the real NBA plugin definitions. */
export function makeMeta(): MetaResponse {
  return {
    dataSource: 'synthetic',
    sport: {
      id: NBAPlugin.id,
      name: NBAPlugin.name,
      shortName: NBAPlugin.shortName,
      teamSize: NBAPlugin.teamSize,
      periodLabel: NBAPlugin.periodLabel,
      surface: NBAPlugin.surface,
      zones: NBAPlugin.zones,
      contextFlags: NBAPlugin.contextFlags,
      metrics: NBAPlugin.metrics,
    },
    teams: [DEN],
    players: [JOKIC, MURRAY, GORDON],
    presets: [],
    dataset: { stints: 1, events: 1, dateMin: '2024-10-22', dateMax: '2025-04-13' },
  };
}

/** Real `computeOutlierFingerprint` over a synthetic 12-player league (A and B differ so tiers vary). */
export function makeFingerprint(opts: { possessionsA?: number } = {}) {
  const ids = FINGERPRINT_METRICS.map((m) => m.id);
  const values = (shift: number): Record<FingerprintMetricId, number> =>
    Object.fromEntries(ids.map((id, i) => [id, 0.2 + ((i * 7 + shift) % 11) / 20])) as Record<FingerprintMetricId, number>;
  const league = Array.from({ length: 12 }, (_, p) => ({
    playerId: `p${p}`,
    metrics: values(p),
    sample: { possessions: 2000, fga: 1500, shots: 900 },
  }));
  return computeOutlierFingerprint(values(5), values(1), league, {
    shotDietScope: 'team',
    sampleA: { possessions: opts.possessionsA ?? 400, fga: 300, shots: 200 },
    sampleB: { possessions: 280, fga: 200, shots: 150 },
  });
}
