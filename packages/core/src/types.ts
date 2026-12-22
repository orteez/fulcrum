import type { InferenceBasis } from './stats/provenance.js';
import type { QueryAST } from './ast/query-ast.js';
import type { DeltaCourtData } from './transforms/delta-court.js';
import type {
  CohortMetrics,
  MetricScope,
  RawTeamTotals,
  ReliabilityTier,
} from './transforms/split-card.js';
import type {
  BalanceDiagnostics,
  DeltaHalos,
  DeltaMetricId,
  InferenceSummary,
} from './transforms/delta-inference.js';
import type { OutlierFingerprintData } from './transforms/fingerprint.js';
import type { PlayerMeta, TeamMeta } from './schema/player.js';
import type { ContextFlagDef, MetricDef, ShotZoneDef, SurfaceGeometry } from './plugins/sport-plugin.js';

export interface QueryResult {
  ast: QueryAST;
  subject: PlayerMeta;
  team: TeamMeta;
  cohortA: CohortMetrics;
  cohortB: CohortMetrics;
  deltas: {
    netRtg: number;
    xNetRtg: number;
    offRtg: number;
    xOffRtg: number;
    defRtg: number;
    xDefRtg: number;
    pace: number;
    tsPct: number;
    efgPct: number;
    threeFreq: number;
    rimFreq: number;
    customMetrics: Record<string, number>;
  };
  /** A - B delta with SE, 95% interval, z and a Benjamini-Hochberg "distinguishable" flag (ADR-0019). */
  deltaHalos: DeltaHalos;
  /** Calibration and shot model behind the intervals and expected points. */
  inferenceBasis: InferenceBasis;
  /** Multiplicity bookkeeping for the displayed family of deltas. */
  inference: InferenceSummary;
  /** Reliability of the A-vs-B comparison, tiered on the NetRtg delta SE (both cohorts). */
  reliability: ReliabilityTier;
  /** Population (`subject` or on-court `team`) each displayed metric describes. */
  metricScopes: Record<DeltaMetricId, MetricScope>;
  /** Confounding diagnostics: how different the cohorts' contexts are. */
  balance: BalanceDiagnostics;
  /** Unscaled cohort totals before the shared metric layer (what the oracle audits). */
  rawTotals: {
    cohortA: { off: RawTeamTotals; def: RawTeamTotals };
    cohortB: { off: RawTeamTotals; def: RawTeamTotals };
  };
  /** Human-readable cautions (luck bias under score filters, imbalance, multiplicity, fallbacks). */
  warnings: string[];
  deltaCourt: DeltaCourtData;
  fingerprint?: OutlierFingerprintData;
  lowSampleWarning: boolean;
  dateRange: {
    start: string | null;
    end: string | null;
  };
  gamesCount: number;
  queryTimeMs: number;
  /** Omitted by the API unless EXPOSE_SQL_PREVIEW=1 (ADR-0018). */
  sqlPreview?: {
    cohortAWhere: string;
    cohortBWhere: string;
  };
  footnote: string;
}

export interface PresetQuery {
  id: string;
  label: string;
  description: string;
  nlQuery: string;
  ast: QueryAST;
}

/** Where the served dataset came from (ADR-0010 / ADR-0024); synthetic numbers are never presented as real. */
export const DATA_SOURCES = ['synthetic', 'external', 'ingested'] as const;
export type DataSource = (typeof DATA_SOURCES)[number];

export interface MetaResponse {
  dataSource: DataSource;
  sport: {
    id: string;
    name: string;
    shortName: string;
    teamSize: number;
    periodLabel: string;
    surface: SurfaceGeometry;
    zones: readonly ShotZoneDef[];
    contextFlags: readonly ContextFlagDef[];
    metrics: readonly MetricDef[];
  };
  teams: TeamMeta[];
  players: PlayerMeta[];
  presets: PresetQuery[];
  dataset: {
    stints: number;
    events: number;
    dateMin: string;
    dateMax: string;
  };
}
