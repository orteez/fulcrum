/**
 * The NBA sport module: plugin definition, its NL phrasings, golden evaluation cases and the
 * Monte-Carlo inference simulations that are written against NBA zones. Nothing outside this folder
 * (and tests / apps) may be required for generic core code: `boundary.test.ts` enforces that.
 */
import { registerSportPlugin } from '../plugins/registry.js';
import { fingerprintMetricsFor } from '../transforms/fingerprint.js';
import { NBAPlugin } from './plugin.js';

export * from './plugin.js';
export * from './golden-cases.js';
export * from './simulations.js';

registerSportPlugin(NBAPlugin);

/** The NBA fingerprint metric list (kept under its historic name for existing consumers). */
export const FINGERPRINT_METRICS = fingerprintMetricsFor(NBAPlugin);
