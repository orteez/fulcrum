import type { DataSource, InferenceBasis, PlayerLeagueBaseline, RatingSigmas } from '@fulcrum/core';
import type { runQueryAll } from '../governor.js';
import type { EntityIndex } from './context.js';
import type { DatasetCoverage } from './coverage.js';

/** What every endpoint module needs from the runner; nothing else leaks in. */
export interface EndpointDeps {
  /** Sport of the loaded dataset; ASTs naming another sport are rejected. */
  sport?: string;
  index: EntityIndex;
  coverage: DatasetCoverage;
  /** Runs one statement on its own isolated connection (`runQueryAll`, ADR-0007). */
  queryAll: (sql: string) => ReturnType<typeof runQueryAll>;
  leagueBaselines: readonly PlayerLeagueBaseline[];
  /** Provenance of the dataset, for result wording. */
  dataSource: DataSource;
  /** Constant sigmas in force: measured on this dataset, else the sport's built-ins. */
  sigmas: RatingSigmas;
  basis: InferenceBasis;
}
