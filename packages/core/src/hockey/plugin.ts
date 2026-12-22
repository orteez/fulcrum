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

/*
 * Ice hockey, 5 skaters + goalie per side. Surface: the attacking zone, x in [-42.5, 42.5] ft across the
 * rink and y in [0, 64] ft out from the goal line (64 = blue line). A "possession" is one attacking-zone
 * possession; points are goals and `expected_value` is xG.
 */
const HALF_WIDTH = 42.5;
const BLUE_LINE_Y = 64;
const SLOT_HALF_W = 11;
const INNER_SLOT_Y = 20;
const HIGH_SLOT_Y = 40;

function rect(x0: number, y0: number, x1: number, y1: number): string {
  return `M ${x0} ${y0} L ${x0} ${y1} L ${x1} ${y1} L ${x1} ${y0} Z`;
}

function zone(id: string, label: string, shortLabel: string, x0: number, y0: number, x1: number, y1: number): ShotZoneDef {
  return { id, label, shortLabel, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, isThree: false, path: rect(x0, y0, x1, y1) };
}

export const HOCKEY_ZONES: readonly ShotZoneDef[] = [
  zone('inner_slot', 'Inner Slot', 'Slot', -SLOT_HALF_W, 0, SLOT_HALF_W, INNER_SLOT_Y),
  zone('high_slot', 'High Slot', 'High Slot', -SLOT_HALF_W, INNER_SLOT_Y, SLOT_HALF_W, HIGH_SLOT_Y),
  zone('left_circle', 'Left Circle', 'L Circle', -HALF_WIDTH, 0, -SLOT_HALF_W, HIGH_SLOT_Y),
  zone('right_circle', 'Right Circle', 'R Circle', SLOT_HALF_W, 0, HALF_WIDTH, HIGH_SLOT_Y),
  zone('left_point', 'Left Point', 'L Point', -HALF_WIDTH, HIGH_SLOT_Y, 0, BLUE_LINE_Y),
  zone('right_point', 'Right Point', 'R Point', 0, HIGH_SLOT_Y, HALF_WIDTH, BLUE_LINE_Y),
];

export function classifyHockeyShotZone(x: number, y: number): string {
  if (y > HIGH_SLOT_Y) return x < 0 ? 'left_point' : 'right_point';
  if (Math.abs(x) <= SLOT_HALF_W) return y <= INNER_SLOT_Y ? 'inner_slot' : 'high_slot';
  return x < 0 ? 'left_circle' : 'right_circle';
}

export const HOCKEY_ZONE_GROUPS: readonly ZoneGroupDef[] = [
  { metricId: 'innerSlotFreq', label: 'Inner Slot %', shortLabel: 'Slot%', zoneIds: ['inner_slot'] },
  { metricId: 'highSlotFreq', label: 'High Slot %', shortLabel: 'HSlot%', zoneIds: ['high_slot'] },
  { metricId: 'circleFreq', label: 'Faceoff Circle %', shortLabel: 'Circle%', zoneIds: ['left_circle', 'right_circle'] },
  { metricId: 'pointFreq', label: 'Point Shot %', shortLabel: 'Point%', zoneIds: ['left_point', 'right_point'] },
];

const flag = (id: string, label: string, shortLabel: string, description: string, extra: Partial<ContextFlagDef> = {}): ContextFlagDef => ({
  id,
  label,
  shortLabel,
  description,
  defaultQuickValue: true,
  ...extra,
});

export const HOCKEY_CONTEXT_FLAGS: readonly ContextFlagDef[] = [
  flag('blowout', 'Blowout', 'Blowout', 'Third period with a margin of three or more goals', {
    defaultQuickValue: false,
    quickLabelWhenFalse: 'No Blowouts',
  }),
  flag('late_close', 'Late & Close', 'Late/Close', 'Final 5 minutes of the 3rd period or OT, within one goal'),
  flag('close_game', 'Close Game', 'Close', 'Score within one goal at the start of the shift'),
  flag('playoffs', 'Playoffs', 'Playoffs', 'Postseason games'),
  flag('b2b', 'Back-to-Back', 'B2B', 'Second night of a back-to-back'),
  flag('rest_adv', 'Rest Advantage', 'Rest Adv', 'More days of rest than the opponent'),
  flag('home', 'Home Ice', 'Home', 'The team is playing at home'),
  flag('vs_strong_def', 'vs Strong Defence', 'Strong D', 'Opponent is a top-half defensive team'),
  flag('vs_strong_off', 'vs Strong Offence', 'Strong O', 'Opponent is a top-half offensive team'),
];

const metric = (
  id: string,
  label: string,
  shortLabel: string,
  description: string,
  format: MetricDef['format'],
  higherIsBetter: boolean,
  hasExpectedGhost: boolean,
  defaultMin: number,
  defaultMax: number,
): MetricDef => ({ id, label, shortLabel, description, format, higherIsBetter, hasExpectedGhost, defaultMin, defaultMax });

export const HOCKEY_METRICS: readonly MetricDef[] = [
  metric('netRtg', 'Net Goal Rate', 'Net', 'Goal differential per 100 possessions (actual vs xG ghost)', 'signed', true, true, -4, 4),
  metric('offRtg', 'Goals For Rate', 'GF', 'Goals per 100 possessions', 'rating', true, true, 0, 8),
  metric('defRtg', 'Goals Against Rate', 'GA', 'Goals allowed per 100 possessions (lower is better)', 'rating', false, true, 0, 8),
  metric('tsPct', 'Shooting %', 'S%', 'Goals per shot attempt', 'percent', true, true, 0.02, 0.14),
  metric('efgPct', 'Shooting % (unweighted)', 'S%', 'Goals per shot attempt (hockey has no weighted makes)', 'percent', true, true, 0.02, 0.14),
  metric('pace', 'Pace', 'Pace', 'Possessions per 60 minutes', 'pace', true, false, 80, 120),
  metric('threeFreq', 'Long-Range Rate', 'n/a', 'Not used in hockey (always 0)', 'percent', true, false, 0, 1),
  metric('rimFreq', 'Inner Slot Share', 'Slot%', 'Share of shot attempts from the inner slot', 'percent', true, false, 0.05, 0.6),
];

export const HOCKEY_BALANCE_COVARIATES: readonly BalanceCovariateDef[] = [
  { id: 'vsStrongDef', label: 'vs strong defence', flag: 'vs_strong_def' },
  { id: 'home', label: 'home ice', flag: 'home' },
  { id: 'blowout', label: 'blowout', flag: 'blowout' },
  { id: 'lateClose', label: 'late and close', flag: 'late_close' },
  { id: 'playoffs', label: 'playoffs', flag: 'playoffs' },
  { id: 'b2b', label: 'back-to-back', flag: 'b2b' },
  { id: 'lateGame', label: '3rd period', periodAtLeast: 3 },
];

/** Negated phrasing first within a flag: the first hit per flag wins. */
export const HOCKEY_NL_CONTEXT_RULES: readonly NlContextRule[] = [
  { flag: 'blowout', value: false, label: 'no_blowout', pattern: /\b(?:non[- ]?blowouts?|no blowouts?|exclud\w* blowouts?|without blowouts?)\b/ },
  { flag: 'blowout', value: true, label: 'blowout', pattern: /\bblowouts?\b/ },
  { flag: 'late_close', value: true, label: 'late_close', pattern: /\b(?:late and close|clutch|crunch time)\b/ },
  { flag: 'close_game', value: true, label: 'close_game', pattern: /\b(?:close games?|one[- ]goal games?)\b/ },
  { flag: 'playoffs', value: false, label: 'regular_season', pattern: /\b(?:regular season|reg season|non[- ]?playoffs?|no playoffs?)\b/ },
  { flag: 'playoffs', value: true, label: 'playoffs', pattern: /\b(?:playoffs?|postseason|post[- ]?season)\b/ },
  { flag: 'b2b', value: true, label: 'b2b', pattern: /\b(?:b2b|back[- ]to[- ]back)\b/ },
  { flag: 'rest_adv', value: true, label: 'rest_adv', pattern: /\b(?:rest advantage|rest adv|rested|more rest)\b/ },
  { flag: 'home', value: false, label: 'road', pattern: /\b(?:on the road|road games?|away games?)\b/ },
  { flag: 'home', value: true, label: 'home', pattern: /\b(?:at home|home ice|home games?)\b/ },
  { flag: 'vs_strong_def', value: true, label: 'vs_strong_def', pattern: /\b(?:vs\.?|against)?\s*(?:strong|elite|top)\s*(?:def|defen[cs]es?)\b/ },
  { flag: 'vs_strong_off', value: true, label: 'vs_strong_off', pattern: /\b(?:vs\.?|against)?\s*(?:strong|elite|top)\s*(?:off|offen[cs]es?)\b/ },
];

const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3 };

export const HOCKEY_NL_PERIOD_RULES: readonly NlPeriodRule[] = [
  {
    pattern: /\b(?:p([1-3])|([1-3])(?:st|nd|rd|th)\s*period|(first|second|third)\s*period)\b/,
    parse: (m) => {
      const p = Number(m[1] ?? m[2] ?? ORDINALS[m[3] ?? '']);
      return { min: p, max: p, label: `P${p}` };
    },
  },
  { pattern: /\b(?:overtime|ot)\b/, parse: () => ({ min: 4, label: 'OT' }) },
];

const zoneMap = new Map(HOCKEY_ZONES.map((z) => [z.id, z]));
const contextMap = new Map(HOCKEY_CONTEXT_FLAGS.map((c) => [c.id, c]));

export const HockeyPlugin: SportPlugin = {
  id: 'hockey',
  name: 'Ice Hockey (synthetic league)',
  shortName: 'Hockey',
  teamSize: 6,
  periodLabel: 'P',
  periodDurationSec: 1200,
  regulationPeriods: 3,
  overtimePeriodDurationSec: 300,
  surface: { kind: 'rink', width: 2 * HALF_WIDTH, length: BLUE_LINE_Y, unit: 'ft', targetX: 0, targetY: 0 },
  zones: HOCKEY_ZONES,
  contextFlags: HOCKEY_CONTEXT_FLAGS,
  metrics: HOCKEY_METRICS,
  classifyZone: classifyHockeyShotZone,
  getZoneById: (id) => zoneMap.get(id),
  getContextFlagById: (id) => contextMap.get(id),
  customMetricVars: ['keyZoneShare'],
  nlContextRules: HOCKEY_NL_CONTEXT_RULES,
  nlExampleQuery: 'Brennholt with Kastelvik',
  nlPeriodRules: HOCKEY_NL_PERIOD_RULES,
  shotEventTypes: ['shot'],
  scoringUnit: 1,
  keyZone: { label: 'Inner Slot Share', shortLabel: 'Slot%', zoneIds: ['inner_slot'] },
  zoneGroups: HOCKEY_ZONE_GROUPS,
  balanceCovariates: HOCKEY_BALANCE_COVARIATES,
  scoreStateFlags: ['blowout', 'late_close', 'close_game'],
  // Per-possession SDs of goals / xG (pts per 100), measured on the synthetic hockey generator.
  ratingSigmas: { rating: 21, netRating: 29, xRating: 6, xNetRating: 8 },
  fuzz: {
    contextFlags: HOCKEY_CONTEXT_FLAGS.map((f) => f.id),
    scoreDiff: { spread: 6, span: 2 },
    durationSec: { min: 35, spread: 25, span: 10 },
    possessions: { spread: 3, span: 1 },
  },
};
