import type { SportPlugin } from '@fulcrum/core';

const SAFE_RE = /^[a-z0-9_]+$/i;

/** `'a', 'b'` for plugin-declared identifiers (zones, event types, flags); rejects anything else. */
export function sqlWordList(words: readonly string[]): string {
  return words
    .map((w) => {
      if (!SAFE_RE.test(w)) throw new Error(`Unsafe plugin identifier "${w}"`);
      return `'${w}'`;
    })
    .join(', ');
}

/** `events` predicate selecting the sport's shot attempts. */
export function shotEventsSql(plugin: Pick<SportPlugin, 'shotEventTypes'>): string {
  return `event_type IN (${sqlWordList(plugin.shotEventTypes)})`;
}
