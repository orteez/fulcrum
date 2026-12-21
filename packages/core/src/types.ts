import type { QueryAST } from './ast/query-ast.js';
import type { DeltaCourtData } from './transforms/delta-court.js';
import type { CohortMetrics } from './transforms/split-card.js';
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

export interface MetaResponse {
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
