import type { SportPlugin } from './sport-plugin.js';

/** Sport modules (e.g. `../nba`) register themselves on import; generic code never names a sport. */
const plugins = new Map<string, SportPlugin>();

export function registerSportPlugin(plugin: SportPlugin): void {
  plugins.set(plugin.id, plugin);
}

export function getSportPlugin(sportId: string): SportPlugin {
  const plugin = plugins.get(sportId);
  if (!plugin) {
    throw new Error(`Unknown sport plugin "${sportId}". Registered: ${Array.from(plugins.keys()).join(', ')}`);
  }
  return plugin;
}

export function listSportPlugins(): SportPlugin[] {
  return Array.from(plugins.values());
}
