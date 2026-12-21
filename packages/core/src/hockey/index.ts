/** The ice hockey sport module (ADR-0025): plugin, fictional roster and golden NL cases. */
import { registerSportPlugin } from '../plugins/registry.js';
import { HockeyPlugin } from './plugin.js';

export * from './plugin.js';
export * from './roster.js';
export * from './golden-cases.js';

registerSportPlugin(HockeyPlugin);
