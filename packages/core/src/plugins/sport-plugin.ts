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
  classifyZone: (x: number, y: number) => string;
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
}

/** Seconds in a regulation game: the ONLY source of the pace / ribbon-axis game length. */
export function regulationDurationSec(plugin: Pick<SportPlugin, 'periodDurationSec' | 'regulationPeriods'>): number {
  return plugin.periodDurationSec * plugin.regulationPeriods;
}
