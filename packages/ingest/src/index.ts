import type { DatasetAdapter } from './types.js';
import { nbaCsvAdapter } from './adapters/nba-csv.js';
import { nbaLiveAdapter } from './adapters/nba-live.js';

export * from './types.js';
export * from './stint-builder.js';
export * from './context-flags.js';
export * from './shot-quality.js';
export * from './pipeline.js';
export * from './writer.js';
export * from './adapters/nba-csv.js';
export * from './adapters/nba-live.js';

export const ADAPTERS: ReadonlyMap<string, DatasetAdapter> = new Map(
  [nbaCsvAdapter, nbaLiveAdapter].map((a) => [a.name, a]),
);
