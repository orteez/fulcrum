import type { QueryAST } from '@fulcrum/core';

/**
 * Order-insensitive JSON: object keys sorted, WOWY id sets sorted, display-only `meta` dropped. The
 * server echoes the AST it ran, so a result is "for this query" exactly when the canonical forms match.
 */
function canonical(value: unknown, path: readonly string[] = []): unknown {
  if (Array.isArray(value)) {
    const items = value.map((v) => canonical(v, path));
    const last = path[path.length - 1];
    return path[0] === 'wowy' && (last === 'withIds' || last === 'withoutIds') ? items.sort() : items;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (path.length === 0 && key === 'meta') continue;
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonical(v, [...path, key]);
    }
    return out;
  }
  return value;
}

export function canonicalAstKey(ast: QueryAST): string {
  return JSON.stringify(canonical(ast));
}

/** True when a result computed for `resultAst` answers the query currently on screen (`current`). */
export function resultMatchesAst(resultAst: QueryAST, current: QueryAST): boolean {
  return canonicalAstKey(resultAst) === canonicalAstKey(current);
}
