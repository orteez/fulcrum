import {
  astToFilterChips,
  isNlSeason,
  NBAPlugin,
  type FilterNode,
  type PlayerMeta,
  type QueryAST,
  type SportPlugin,
} from '@fulcrum/core';

/** Phrase for each boolean context flag value, mirroring what the NL compiler recognizes. */
const CONTEXT_PHRASES: Record<string, { true?: string; false?: string }> = {
  garbage_time: { true: 'garbage time', false: 'non-garbage' },
  clutch: { true: 'clutch', false: 'non-clutch' },
  playoffs: { true: 'playoffs', false: 'regular season' },
  home: { true: 'home games', false: 'away games' },
  b2b: { true: 'b2b' },
  rest_adv: { true: 'rest advantage' },
  vs_top10_def: { true: 'vs top 10 defense' },
  vs_top10_off: { true: 'vs top 10 offense' },
};

function phraseForFilter(node: FilterNode): string | null {
  switch (node.type) {
    case 'context':
      return CONTEXT_PHRASES[node.flag]?.[node.value ? 'true' : 'false'] ?? null;
    case 'range': {
      if (node.field === 'score_diff') {
        if (node.min !== undefined && node.max !== undefined) {
          return node.min === -node.max && node.max > 0 ? `within ${node.max}` : null;
        }
        if (node.min !== undefined && node.min >= 1) return `up ${node.min}`;
        if (node.max !== undefined && node.max <= -1) return `down ${-node.max}`;
        return null;
      }
      if (node.field === 'period') {
        if (node.min !== undefined && node.min === node.max && node.min >= 1 && node.min <= 4) {
          return `Q${node.min}`;
        }
        if (node.min === 3 && node.max === undefined) return 'second half';
        if (node.max === 2 && node.min === undefined) return 'first half';
      }
      return null;
    }
    case 'date_range':
      return node.start && !node.end ? `since ${node.start}` : null;
    case 'season':
      return node.seasons.every((s) => isNlSeason(s)) ? `${node.seasons.join(' and ')} season` : null;
    case 'not':
      return node.child.type === 'season' && node.child.seasons.every((s) => isNlSeason(s))
        ? `excluding ${node.child.seasons.join(' and ')} season`
        : null;
    default:
      return null;
  }
}

export interface AstText {
  text: string;
  /** False when the AST holds filters (OR/NOT groups, lineup rules...) that natural language cannot express. */
  lossless: boolean;
}

/**
 * Canonical natural-language rendering of a QueryAST, so the NL input never goes stale after chip,
 * chemistry or undo edits. `compileNaturalLanguageToAst(astToNlText(ast).text)` reproduces the AST
 * whenever `lossless` is true.
 */
export function astToNlText(ast: QueryAST, players: readonly PlayerMeta[]): AstText {
  const nameOf = (id: string): string => {
    const p = players.find((x) => x.id === id);
    if (!p) return id;
    const clashes = players.filter(
      (x) =>
        x.id !== p.id &&
        (x.shortName.toLowerCase() === p.shortName.toLowerCase() ||
          x.name.split(' ').slice(-1)[0]?.toLowerCase() === p.shortName.toLowerCase()),
    );
    return clashes.length > 0 ? p.name : p.shortName;
  };

  const parts: string[] = [nameOf(ast.subjectPlayerId)];
  for (const id of ast.wowy.withIds) parts.push(`w/ ${nameOf(id)}`);
  for (const id of ast.wowy.withoutIds) parts.push(`w/o ${nameOf(id)}`);

  let lossless = true;
  const topLevel: FilterNode[] = !ast.filter
    ? []
    : ast.filter.type === 'group' && ast.filter.op === 'AND'
      ? ast.filter.children
      : [ast.filter];
  for (const node of topLevel) {
    const phrase = phraseForFilter(node);
    if (phrase) parts.push(phrase);
    else lossless = false;
  }
  if (ast.minPossessions !== 100) parts.push(`min ${ast.minPossessions} poss`);
  if (ast.customMetrics.length > 0) lossless = false;

  return { text: parts.join(' '), lossless };
}

export interface CohortLabels {
  a: string;
  b: string;
}

/** Mirrors the engine's cohort labelling so chemistry/ribbons can name cohorts without a WOWY result. */
export function cohortLabelsFromAst(ast: QueryAST, players: readonly PlayerMeta[]): CohortLabels {
  const short = (id: string) => players.find((p) => p.id === id)?.shortName ?? id;
  const s = short(ast.subjectPlayerId);
  const w = ast.wowy.withIds.map(short).join(' & ');
  const wo = ast.wowy.withoutIds.map(short).join(' & ');
  if (ast.wowy.withIds.length > 0 && ast.wowy.withoutIds.length > 0) {
    return { a: `w/ ${w}, w/o ${wo}`, b: `Other ${s} min` };
  }
  if (ast.wowy.withIds.length > 0) return { a: `w/ ${w}`, b: `w/o ${w}` };
  if (ast.wowy.withoutIds.length > 0) return { a: `w/o ${wo}`, b: `w/ ${wo}` };
  return { a: `${s} ON`, b: `${s} OFF` };
}

function chipKeys(ast: QueryAST, players: readonly PlayerMeta[], plugin: SportPlugin): Set<string> {
  return new Set(
    astToFilterChips(ast, players, plugin)
      .filter((c) => c.kind !== 'subject' && c.kind !== 'with_player' && c.kind !== 'without_player')
      .map((c) => `${c.prefix} ${c.label}`),
  );
}

/**
 * Human summary of what changed between two ASTs, e.g. `Query changed: +WITH Murray`.
 */
export function describeAstChange(
  prev: QueryAST | null,
  next: QueryAST,
  players: readonly PlayerMeta[],
  plugin: SportPlugin = NBAPlugin,
): string {
  if (!prev) return 'Query loaded';
  const short = (id: string) => players.find((p) => p.id === id)?.shortName ?? id;
  const parts: string[] = [];

  if (prev.subjectPlayerId !== next.subjectPlayerId) {
    parts.push(`subject ${short(prev.subjectPlayerId)} → ${short(next.subjectPlayerId)}`);
  }

  const prevRole = new Map<string, 'with' | 'without'>();
  prev.wowy.withIds.forEach((id) => prevRole.set(id, 'with'));
  prev.wowy.withoutIds.forEach((id) => prevRole.set(id, 'without'));
  const nextRole = new Map<string, 'with' | 'without'>();
  next.wowy.withIds.forEach((id) => nextRole.set(id, 'with'));
  next.wowy.withoutIds.forEach((id) => nextRole.set(id, 'without'));

  const tag = (r: 'with' | 'without') => (r === 'with' ? 'WITH' : 'W/O');
  for (const [id, role] of nextRole) {
    const before = prevRole.get(id);
    if (!before) parts.push(`+${tag(role)} ${short(id)}`);
    else if (before !== role) parts.push(`${short(id)} ${tag(before)} → ${tag(role)}`);
  }
  for (const [id, role] of prevRole) {
    if (!nextRole.has(id)) parts.push(`−${tag(role)} ${short(id)}`);
  }

  const before = chipKeys(prev, players, plugin);
  const after = chipKeys(next, players, plugin);
  for (const k of after) if (!before.has(k)) parts.push(`+${k}`);
  for (const k of before) if (!after.has(k)) parts.push(`−${k}`);

  if (prev.minPossessions !== next.minPossessions) {
    parts.push(`min ${prev.minPossessions} → ${next.minPossessions} poss`);
  }
  if (JSON.stringify(prev.customMetrics) !== JSON.stringify(next.customMetrics)) {
    parts.push('custom metrics');
  }

  return parts.length > 0 ? `Query changed: ${parts.join(', ')}` : 'Query updated';
}
