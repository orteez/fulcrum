import type { PlayerLeagueBaseline } from '@fulcrum/core';
import type { runQueryAll } from '../governor.js';
import type { EntityIndex } from './context.js';

/** What every endpoint module needs from the runner; nothing else leaks in. */
export interface EndpointDeps {
  index: EntityIndex;
  /** Runs one statement on its own isolated connection (`runQueryAll`, ADR-0007). */
  queryAll: (sql: string) => ReturnType<typeof runQueryAll>;
  leagueBaselines: readonly PlayerLeagueBaseline[];
}
