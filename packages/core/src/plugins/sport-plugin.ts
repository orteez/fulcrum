export interface SurfaceGeometry {
  kind: 'half_court' | 'pitch' | 'rink' | 'field';
  width: number;
  length: number;
  unit: 'ft' | 'm';
  targetX: number;
  targetY: number;
  /** NBA-specific optional dimensions exposed generically for renderers */
  threePtRadius?: number;
  cornerThreeX?: number;
  paintHalfWidth?: number;
  paintLength?: number;
  restrictedRadius?: number;
  rimRadius?: number;
  backboardY?: number;
  freeThrowCircleRadius?: number;
}

export interface ShotZoneDef {
  id: string;
  label: string;
  shortLabel: string;
  /** Representative centroid in sport surface coordinates (NBA: x in [-25,25], y in [0,47]) */
  cx: number;
  cy: number;
  isThree: boolean;
  /** SVG path in native surface coordinate space (x: -25..25, y: 0..47) */
  path: string;
}

export interface ContextFlagDef {
  id: string;
  label: string;
  shortLabel: string;
  description: string;
  /** Default polarity when toggled from quick chips (e.g., garbage_time defaults to exclude=false) */
  defaultQuickValue: boolean;
  quickLabelWhenFalse?: string;
  /**
   * The flag only means something when the dataset records it. A dataset where it never appears
   * matches NOTHING for either polarity, so "not home" cannot silently mean "everything" (ADR-0029).
   */
  requiresRecording?: boolean;
}

export interface MetricDef {
  id: string;
  label: string;
  shortLabel: string;
  description: string;
  format: 'rating' | 'percent' | 'pace' | 'signed' | 'pps';
  higherIsBetter: boolean;
  hasExpectedGhost: boolean;
  /** Display axis range for halo visualization */
  defaultMin: number;
  defaultMax: number;
}

/**
 * One natural-language phrasing of a context flag. Rules are tried in declaration order and the first
 * rule that hits for a given flag wins, so list the negated phrasing ("non-garbage") before the plain one.
 * `pattern` runs against the normalized (lower-cased, de-accented) query; use `(?<![a-z0-9])`-style
 * boundaries around punctuation, never `\b` (AGENTS.md).
 */
export interface NlContextRule {
  flag: string;
  value: boolean;
  pattern: RegExp;
  /** Suffix of the `ctx:<label>` matched token. */
  label: string;
}

/** A named group of zones: one shot-diet column of the Outlier Fingerprint. */
export interface ZoneGroupDef {
  /** Fingerprint metric id, unique within the sport. */
  metricId: string;
  label: string;
  shortLabel: string;
  zoneIds: readonly string[];
}

/** The sport's headline shot-location share (`CohortMetrics.keyZoneShare`; legacy field name `rimFreq`). */
export interface KeyZoneDef {
  label: string;
  shortLabel: string;
  zoneIds: readonly string[];
}

/** One confounding covariate: the possession share with a context flag, or from a period onwards. */
export type BalanceCovariateDef = { id: string; label: string } & ({ flag: string } | { periodAtLeast: number });

/** One natural-language period phrasing. Rules are tried in order and the first hit wins. */
export interface NlPeriodRule {
  pattern: RegExp;
  parse: (match: RegExpMatchArray) => { min?: number; max?: number; label: string };
}

/** Per-possession scoring SDs (per 100 possessions) behind the constant-sigma fallbacks (ADR-0019). */
export interface RatingSigmas {
  rating: number;
  netRating: number;
  xRating: number;
  xNetRating: number;
  /** Pace SE x sqrt(possessions per side); default `PACE_SIGMA_PER_SQRT_POSS`. Measured by calibration. */
  pace?: number;
}

/** Value ranges the seeded random-AST property test draws this sport's filters from. */
export interface FuzzProfile {
  contextFlags: readonly string[];
  scoreDiff: { spread: number; span: number };
  durationSec: { min: number; spread: number; span: number };
  possessions: { spread: number; span: number };
}

export interface SportPlugin {
  id: string;
  name: string;
  shortName: string;
  teamSize: number;
  periodLabel: string;
  periodDurationSec: number;
  /** Number of regulation periods (NBA: 4). Periods past this are overtime. */
  regulationPeriods: number;
  /** Length of each overtime period in seconds (NBA: 300). */
  overtimePeriodDurationSec: number;
  surface: SurfaceGeometry;
  zones: readonly ShotZoneDef[];
  contextFlags: readonly ContextFlagDef[];
  metrics: readonly MetricDef[];
  /**
   * Zone of a shot location. `isThree`, when given, is the shot's RECORDED value and settles a
   * two/three disagreement with the coordinates (ADR-0029).
   */
  classifyZone: (x: number, y: number, isThree?: boolean) => string;
  /**
   * Event types that record the shot's value. Zones must agree with them (`ShotZoneDef.isThree`);
   * absent when the sport's event types carry no value.
   */
  shotValueTypes?: readonly { eventType: string; isThree: boolean }[];
  getZoneById: (id: string) => ShotZoneDef | undefined;
  getContextFlagById: (id: string) => ContextFlagDef | undefined;
  /**
   * Sport-specific custom-metric variables on top of the generic whitelist (`GENERIC_METRIC_VARS`),
   * e.g. NBA `rimFreq`. The engine supplies a value for each of them.
   */
  customMetricVars: readonly string[];
  /** Deterministic NL phrasings of this sport's context flags (see `NlContextRule`). */
  nlContextRules: readonly NlContextRule[];
  /** A short example query naming the subject first, shown in NL hints (e.g. "Jokic with Murray"). */
  nlExampleQuery: string;
  nlPeriodRules: readonly NlPeriodRule[];
  /** `event_type` values that are shots (zone, shot-diet and shot-dot populations). */
  shotEventTypes: readonly string[];
  /** Points of an ordinary score (basketball 2, hockey 1); an `isThree` zone is worth one more. */
  scoringUnit: number;
  keyZone: KeyZoneDef;
  zoneGroups: readonly ZoneGroupDef[];
  balanceCovariates: readonly BalanceCovariateDef[];
  /** Context flags that select on the score state (and therefore bias luck). */
  scoreStateFlags: readonly string[];
  ratingSigmas: RatingSigmas;
  fuzz: FuzzProfile;
}

/** Seconds in a regulation game: the ONLY source of the pace / ribbon-axis game length. */
export function regulationDurationSec(plugin: Pick<SportPlugin, 'periodDurationSec' | 'regulationPeriods'>): number {
  return plugin.periodDurationSec * plugin.regulationPeriods;
}
