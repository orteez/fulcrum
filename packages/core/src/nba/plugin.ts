import type {
  BalanceCovariateDef,
  ContextFlagDef,
  MetricDef,
  NlContextRule,
  NlPeriodRule,
  ShotZoneDef,
  SportPlugin,
  ZoneGroupDef,
} from '../plugins/sport-plugin.js';

const RIM_X = 0;
const RIM_Y = 4.75;
const THREE_R = 23.75;
const CORNER_X = 22.0;
const PAINT_HALF_W = 8.0;
const PAINT_L = 19.0;
const RESTRICTED_R = 4.0;

/** Y coordinate where the 23.75 ft arc meets the x = ±22 ft corner line */
const CORNER_BREAK_Y = RIM_Y + Math.sqrt(THREE_R * THREE_R - CORNER_X * CORNER_X); // ~13.736 ft

function fmt(n: number): string {
  return n.toFixed(2);
}

/**
 * Computes NBA half-court zone SVG paths in exact court coordinates
 * (x: -25..25 ft, y: 0..47 ft with baseline at y = 0).
 * Renderers can mirror Y via `svgY = 47 - y` so the hoop sits naturally at the bottom.
 */
function buildNbaZonePaths(): Record<string, string> {
  const cby = CORNER_BREAK_Y;
  const r = THREE_R;

  // Inner restricted-area circle approximated cleanly with two arcs
  const rimPath = [
    `M ${fmt(-RESTRICTED_R)} ${fmt(0)}`,
    `L ${fmt(-RESTRICTED_R)} ${fmt(RIM_Y)}`,
    `A ${fmt(RESTRICTED_R)} ${fmt(RESTRICTED_R)} 0 1 1 ${fmt(RESTRICTED_R)} ${fmt(RIM_Y)}`,
    `L ${fmt(RESTRICTED_R)} ${fmt(0)}`,
    'Z',
  ].join(' ');

  // Non-RA paint (x in [-8, 8], y in [0, 19] excluding RA)
  const paintPath = [
    `M ${fmt(-PAINT_HALF_W)} 0`,
    `L ${fmt(-PAINT_HALF_W)} ${fmt(PAINT_L)}`,
    `L ${fmt(PAINT_HALF_W)} ${fmt(PAINT_L)}`,
    `L ${fmt(PAINT_HALF_W)} 0`,
    `L ${fmt(RESTRICTED_R)} 0`,
    `L ${fmt(RESTRICTED_R)} ${fmt(RIM_Y)}`,
    `A ${fmt(RESTRICTED_R)} ${fmt(RESTRICTED_R)} 0 1 0 ${fmt(-RESTRICTED_R)} ${fmt(RIM_Y)}`,
    `L ${fmt(-RESTRICTED_R)} 0`,
    'Z',
  ].join(' ');

  // Left mid-range (x <= 0, outside paint, inside 3pt arc)
  const midLeftPath = [
    `M ${fmt(-CORNER_X)} 0`,
    `L ${fmt(-CORNER_X)} ${fmt(cby)}`,
    `A ${fmt(r)} ${fmt(r)} 0 0 0 0 ${fmt(RIM_Y + r)}`,
    `L 0 ${fmt(PAINT_L)}`,
    `L ${fmt(-PAINT_HALF_W)} ${fmt(PAINT_L)}`,
    `L ${fmt(-PAINT_HALF_W)} 0`,
    'Z',
  ].join(' ');

  // Right mid-range (x >= 0, outside paint, inside 3pt arc)
  const midRightPath = [
    `M ${fmt(CORNER_X)} 0`,
    `L ${fmt(CORNER_X)} ${fmt(cby)}`,
    `A ${fmt(r)} ${fmt(r)} 0 0 1 0 ${fmt(RIM_Y + r)}`,
    `L 0 ${fmt(PAINT_L)}`,
    `L ${fmt(PAINT_HALF_W)} ${fmt(PAINT_L)}`,
    `L ${fmt(PAINT_HALF_W)} 0`,
    'Z',
  ].join(' ');

  // Corner 3 Left
  const corner3LeftPath = [
    `M -25 0`,
    `L -25 ${fmt(cby)}`,
    `L ${fmt(-CORNER_X)} ${fmt(cby)}`,
    `L ${fmt(-CORNER_X)} 0`,
    'Z',
  ].join(' ');

  // Corner 3 Right
  const corner3RightPath = [
    `M ${fmt(CORNER_X)} 0`,
    `L ${fmt(CORNER_X)} ${fmt(cby)}`,
    `L 25 ${fmt(cby)}`,
    `L 25 0`,
    'Z',
  ].join(' ');

  // Above-the-break 3 (y > cornerBreakY or outside arc up to y=39 for clean visual framing)
  const atb3Path = [
    `M -25 ${fmt(cby)}`,
    `L -25 40`,
    `L 25 40`,
    `L 25 ${fmt(cby)}`,
    `L ${fmt(CORNER_X)} ${fmt(cby)}`,
    `A ${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(-CORNER_X)} ${fmt(cby)}`,
    'Z',
  ].join(' ');

  return {
    rim: rimPath,
    paint: paintPath,
    mid_left: midLeftPath,
    mid_right: midRightPath,
    corner_3_left: corner3LeftPath,
    corner_3_right: corner3RightPath,
    atb_3: atb3Path,
  };
}

const ZONE_PATHS = buildNbaZonePaths();

export const NBA_ZONES: readonly ShotZoneDef[] = [
  {
    id: 'rim',
    label: 'Restricted Area',
    shortLabel: 'Rim',
    cx: 0,
    cy: 4.5,
    isThree: false,
    path: ZONE_PATHS['rim'] ?? '',
  },
  {
    id: 'paint',
    label: 'In The Paint (Non-RA)',
    shortLabel: 'Paint',
    cx: 0,
    cy: 13.5,
    isThree: false,
    path: ZONE_PATHS['paint'] ?? '',
  },
  {
    id: 'mid_left',
    label: 'Mid-Range Left',
    shortLabel: 'Mid-L',
    cx: -13.5,
    cy: 13.0,
    isThree: false,
    path: ZONE_PATHS['mid_left'] ?? '',
  },
  {
    id: 'mid_right',
    label: 'Mid-Range Right',
    shortLabel: 'Mid-R',
    cx: 13.5,
    cy: 13.0,
    isThree: false,
    path: ZONE_PATHS['mid_right'] ?? '',
  },
  {
    id: 'corner_3_left',
    label: 'Left Corner 3',
    shortLabel: 'C3-L',
    cx: -23.5,
    cy: 6.8,
    isThree: true,
    path: ZONE_PATHS['corner_3_left'] ?? '',
  },
  {
    id: 'corner_3_right',
    label: 'Right Corner 3',
    shortLabel: 'C3-R',
    cx: 23.5,
    cy: 6.8,
    isThree: true,
    path: ZONE_PATHS['corner_3_right'] ?? '',
  },
  {
    id: 'atb_3',
    label: 'Above-the-Break 3',
    shortLabel: 'ATB 3',
    cx: 0,
    cy: 30.8,
    isThree: true,
    path: ZONE_PATHS['atb_3'] ?? '',
  },
] as const;

export const NBA_CONTEXT_FLAGS: readonly ContextFlagDef[] = [
  {
    id: 'garbage_time',
    label: 'Garbage Time',
    shortLabel: 'Garbage',
    description: 'Low-leverage minutes with large late-game score margin',
    defaultQuickValue: false,
    quickLabelWhenFalse: 'No Garbage',
  },
  {
    id: 'clutch',
    label: 'Clutch (≤5m, ±5)',
    shortLabel: 'Clutch',
    description: 'Final 5 minutes of Q4 or OT with score within 5 points',
    defaultQuickValue: true,
  },
  {
    id: 'playoffs',
    label: 'Playoffs',
    shortLabel: 'Playoffs',
    description: 'Postseason games (Rounds 1–4)',
    defaultQuickValue: true,
  },
  {
    id: 'home',
    label: 'Home Games',
    shortLabel: 'Home',
    description: "Games played at the team's home arena (false: road games)",
    defaultQuickValue: true,
    requiresRecording: true,
  },
  {
    id: 'b2b',
    label: 'Back-to-Back',
    shortLabel: 'B2B',
    description: 'Second night of a back-to-back game set',
    defaultQuickValue: true,
  },
  {
    id: 'rest_adv',
    label: 'Rest Advantage',
    shortLabel: 'Rest Adv',
    description: 'Team has strictly more days of rest than opponent',
    defaultQuickValue: true,
  },
  {
    id: 'vs_top10_def',
    label: 'vs Top-10 Defense',
    shortLabel: 'Top-10 Def',
    description: 'Opponent ranks top-10 in season defensive rating',
    defaultQuickValue: true,
  },
  {
    id: 'vs_top10_off',
    label: 'vs Top-10 Offense',
    shortLabel: 'Top-10 Off',
    description: 'Opponent ranks top-10 in season offensive rating',
    defaultQuickValue: true,
  },
] as const;

export const NBA_METRICS: readonly MetricDef[] = [
  {
    id: 'netRtg',
    label: 'Net Rating',
    shortLabel: 'NetRtg',
    description: 'Point differential per 100 possessions (actual vs xPts ghost)',
    format: 'signed',
    higherIsBetter: true,
    hasExpectedGhost: true,
    defaultMin: -25,
    defaultMax: 25,
  },
  {
    id: 'offRtg',
    label: 'Offensive Rating',
    shortLabel: 'OffRtg',
    description: 'Points scored per 100 possessions (actual vs expected)',
    format: 'rating',
    higherIsBetter: true,
    hasExpectedGhost: true,
    defaultMin: 95,
    defaultMax: 135,
  },
  {
    id: 'defRtg',
    label: 'Defensive Rating',
    shortLabel: 'DefRtg',
    description: 'Points allowed per 100 possessions (lower is better)',
    format: 'rating',
    higherIsBetter: false,
    hasExpectedGhost: true,
    defaultMin: 95,
    defaultMax: 135,
  },
  {
    id: 'tsPct',
    label: 'True Shooting %',
    shortLabel: 'TS%',
    description: 'Scoring efficiency including 3s and free throws',
    format: 'percent',
    higherIsBetter: true,
    hasExpectedGhost: true,
    defaultMin: 0.45,
    defaultMax: 0.72,
  },
  {
    id: 'efgPct',
    label: 'Effective FG %',
    shortLabel: 'eFG%',
    description: 'Field-goal efficiency weighted for 3-pointers',
    format: 'percent',
    higherIsBetter: true,
    hasExpectedGhost: true,
    defaultMin: 0.40,
    defaultMax: 0.68,
  },
  {
    id: 'pace',
    label: 'Pace',
    shortLabel: 'Pace',
    description: 'Possessions per 48 minutes',
    format: 'pace',
    higherIsBetter: true,
    hasExpectedGhost: false,
    defaultMin: 88,
    defaultMax: 112,
  },
  {
    id: 'threeFreq',
    label: '3PT Attempt Rate',
    shortLabel: '3PAr',
    description: 'Share of field-goal attempts taken beyond the arc',
    format: 'percent',
    higherIsBetter: true,
    hasExpectedGhost: false,
    defaultMin: 0.15,
    defaultMax: 0.65,
  },
  {
    id: 'rimFreq',
    label: 'Rim Frequency',
    shortLabel: 'Rim%',
    description: 'Share of player shots taken inside the restricted area',
    format: 'percent',
    higherIsBetter: true,
    hasExpectedGhost: false,
    defaultMin: 0.05,
    defaultMax: 0.60,
  },
] as const;

/**
 * The recorded value wins over the coordinates: a made three logged at 23.7 ft is a three (ADR-0029).
 */
export function classifyNbaShotZone(x: number, y: number, isThree?: boolean): string {
  const zone = zoneFromCoordinates(x, y);
  if (isThree === undefined) return zone;
  const zoneIsThree = zone === 'atb_3' || zone === 'corner_3_left' || zone === 'corner_3_right';
  if (isThree === zoneIsThree) return zone;
  if (!isThree) return x < 0 ? 'mid_left' : 'mid_right';
  if (y <= CORNER_BREAK_Y) return x < 0 ? 'corner_3_left' : 'corner_3_right';
  return 'atb_3';
}

function zoneFromCoordinates(x: number, y: number): string {
  const dx = x - RIM_X;
  const dy = y - RIM_Y;
  const dist = Math.hypot(dx, dy);

  if (y <= RIM_Y && Math.abs(x) <= RESTRICTED_R) {
    return 'rim';
  }
  if (dist <= RESTRICTED_R) {
    return 'rim';
  }
  if (Math.abs(x) >= CORNER_X && y <= CORNER_BREAK_Y) {
    return x < 0 ? 'corner_3_left' : 'corner_3_right';
  }
  if (dist >= THREE_R || y > CORNER_BREAK_Y + THREE_R) {
    return 'atb_3';
  }
  if (Math.abs(x) <= PAINT_HALF_W && y <= PAINT_L) {
    return 'paint';
  }
  return x < 0 ? 'mid_left' : 'mid_right';
}

/** NBA phrasings of the context flags; order within a flag is negated-first (first hit wins). */
export const NBA_NL_CONTEXT_RULES: readonly NlContextRule[] = [
  { flag: 'garbage_time', value: false, label: 'no_garbage', pattern: /\b(?:non[- ]?garbage|no garbage(?: time)?|exclud\w* garbage(?: time)?|without garbage(?: time)?)\b/ },
  { flag: 'garbage_time', value: true, label: 'garbage_time', pattern: /\bgarbage(?: time)?\b/ },
  { flag: 'clutch', value: false, label: 'no_clutch', pattern: /\b(?:non[- ]?clutch|no clutch|exclud\w* clutch)\b/ },
  { flag: 'clutch', value: true, label: 'clutch', pattern: /\bclutch\b/ },
  { flag: 'playoffs', value: false, label: 'regular_season', pattern: /\b(?:regular season|reg season|non[- ]?playoffs?|no playoffs?)\b/ },
  { flag: 'playoffs', value: true, label: 'playoffs', pattern: /\b(?:playoffs?|postseason|post[- ]?season)\b/ },
  { flag: 'home', value: false, label: 'away', pattern: /(?<![a-z0-9])(?:away games?|on the road|road games?)(?![a-z0-9])/ },
  { flag: 'home', value: true, label: 'home', pattern: /(?<![a-z0-9])(?:at home|home games?|home court)(?![a-z0-9])/ },
  { flag: 'b2b', value: true, label: 'b2b', pattern: /\b(?:b2b|back[- ]to[- ]back|no rest|0 days rest)\b/ },
  { flag: 'rest_adv', value: true, label: 'rest_adv', pattern: /\b(?:rest advantage|rest adv|rested|more rest)\b/ },
  { flag: 'vs_top10_def', value: true, label: 'vs_top10_def', pattern: /\b(?:vs\.?|against)?\s*(?:top[- ]?10|elite)\s*(?:def|defense|defenses)\b/ },
  { flag: 'vs_top10_off', value: true, label: 'vs_top10_off', pattern: /\b(?:vs\.?|against)?\s*(?:top[- ]?10|elite)\s*(?:off|offense|offenses)\b/ },
];

export const NBA_ZONE_GROUPS: readonly ZoneGroupDef[] = [
  { metricId: 'rimFreq', label: 'Restricted Area %', shortLabel: 'Rim%', zoneIds: ['rim'] },
  { metricId: 'paintFreq', label: 'Paint (Non-RA) %', shortLabel: 'Paint%', zoneIds: ['paint'] },
  { metricId: 'midFreq', label: 'Mid-Range %', shortLabel: 'Mid%', zoneIds: ['mid_left', 'mid_right'] },
  { metricId: 'corner3Freq', label: 'Corner 3 %', shortLabel: 'C3%', zoneIds: ['corner_3_left', 'corner_3_right'] },
  { metricId: 'atb3Freq', label: 'Above-the-Break 3 %', shortLabel: 'ATB3%', zoneIds: ['atb_3'] },
];

export const NBA_BALANCE_COVARIATES: readonly BalanceCovariateDef[] = [
  { id: 'vsTop10Def', label: 'vs top-10 defense', flag: 'vs_top10_def' },
  { id: 'garbageTime', label: 'garbage time', flag: 'garbage_time' },
  { id: 'clutch', label: 'clutch', flag: 'clutch' },
  { id: 'playoffs', label: 'playoffs', flag: 'playoffs' },
  { id: 'b2b', label: 'back-to-back', flag: 'b2b' },
  { id: 'home', label: 'home games', flag: 'home' },
  { id: 'lateGame', label: '4th quarter', periodAtLeast: 4 },
];

export const NBA_NL_PERIOD_RULES: readonly NlPeriodRule[] = [
  {
    pattern: /\b(?:q([1-4])|([1-4])(?:st|nd|rd|th)\s*(?:qtr|quarter))\b/,
    parse: (m) => {
      const q = Number(m[1] ?? m[2]);
      return { min: q, max: q, label: `Q${q}` };
    },
  },
  { pattern: /\b(?:second half|2nd half|2h)\b/, parse: () => ({ min: 3, label: '2H' }) },
  { pattern: /\b(?:first half|1st half|1h)\b/, parse: () => ({ max: 2, label: '1H' }) },
];

const zoneMap = new Map(NBA_ZONES.map((z) => [z.id, z]));
const contextMap = new Map(NBA_CONTEXT_FLAGS.map((c) => [c.id, c]));

export const NBAPlugin: SportPlugin = {
  id: 'nba',
  name: 'National Basketball Association',
  shortName: 'NBA',
  teamSize: 5,
  periodLabel: 'Q',
  periodDurationSec: 720,
  regulationPeriods: 4,
  overtimePeriodDurationSec: 300,
  surface: {
    kind: 'half_court',
    width: 50,
    length: 47,
    unit: 'ft',
    targetX: RIM_X,
    targetY: RIM_Y,
    threePtRadius: THREE_R,
    cornerThreeX: CORNER_X,
    paintHalfWidth: PAINT_HALF_W,
    paintLength: PAINT_L,
    restrictedRadius: RESTRICTED_R,
    rimRadius: 0.75,
    backboardY: 4.0,
    freeThrowCircleRadius: 6.0,
  },
  zones: NBA_ZONES,
  contextFlags: NBA_CONTEXT_FLAGS,
  metrics: NBA_METRICS,
  classifyZone: classifyNbaShotZone,
  getZoneById: (id) => zoneMap.get(id),
  getContextFlagById: (id) => contextMap.get(id),
  customMetricVars: ['rimFreq'],
  nlContextRules: NBA_NL_CONTEXT_RULES,
  nlExampleQuery: 'Jokic with Murray',
  nlPeriodRules: NBA_NL_PERIOD_RULES,
  shotEventTypes: ['shot_2', 'shot_3'],
  shotValueTypes: [
    { eventType: 'shot_2', isThree: false },
    { eventType: 'shot_3', isThree: true },
  ],
  scoringUnit: 2,
  keyZone: { label: 'Rim Frequency', shortLabel: 'Rim%', zoneIds: ['rim'] },
  zoneGroups: NBA_ZONE_GROUPS,
  balanceCovariates: NBA_BALANCE_COVARIATES,
  scoreStateFlags: ['garbage_time', 'clutch'],
  ratingSigmas: { rating: 112, netRating: 158, xRating: 46, xNetRating: 65 },
  fuzz: {
    // Order matters: it fixes the seeded random-AST stream.
    contextFlags: ['playoffs', 'clutch', 'garbage_time', 'b2b', 'rest_adv', 'vs_top10_def', 'vs_top10_off', 'home'],
    scoreDiff: { spread: 30, span: 12 },
    durationSec: { min: 70, spread: 25, span: 10 },
    possessions: { spread: 4, span: 2 },
  },
};

export const NBA_CORNER_BREAK_Y = CORNER_BREAK_Y;
