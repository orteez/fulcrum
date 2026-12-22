import type { ContextFilterNode, DateRangeFilterNode, FilterNode, GroupFilterNode, QueryAST, RangeFilterNode } from './query-ast.js';
import type { PlayerMeta } from '../schema/player.js';
import type { SportPlugin } from '../plugins/sport-plugin.js';

export type FilterChipKind =
  | 'subject'
  | 'with_player'
  | 'without_player'
  | 'context'
  | 'range'
  | 'date_range'
  | 'season'
  | 'min_possessions'
  | 'custom_filter';

export interface FilterChip {
  id: string;
  kind: FilterChipKind;
  label: string;
  prefix: string;
  /** Optional linked entity ID (playerId or context flag id) */
  refId?: string;
  /** For context chips: true (include) or false (exclude) */
  flagValue?: boolean;
  removable: boolean;
  flippable: boolean;
}

function getPlayerShortName(players: readonly PlayerMeta[], id: string): string {
  return players.find((p) => p.id === id)?.shortName ?? id;
}

function flattenAndChildren(node: FilterNode | undefined): FilterNode[] {
  if (!node) return [];
  if (node.type === 'group' && node.op === 'AND') {
    return node.children;
  }
  return [node];
}

function wrapAndChildren(children: FilterNode[]): FilterNode | undefined {
  if (children.length === 0) return undefined;
  if (children.length === 1 && children[0]) return children[0];
  return { type: 'group', op: 'AND', children };
}

function formatRangeChip(node: RangeFilterNode): string {
  const name =
    node.field === 'score_diff'
      ? 'Score Δ'
      : node.field === 'period'
        ? 'Period'
        : node.field === 'duration_sec'
          ? 'Dur(s)'
          : 'Poss';
  if (node.min !== undefined && node.max !== undefined) {
    return `${name} ${node.min} to ${node.max}`;
  }
  if (node.min !== undefined) {
    return `${name} ≥ ${node.min}`;
  }
  if (node.max !== undefined) {
    return `${name} ≤ ${node.max}`;
  }
  return name;
}

function formatDateChip(node: DateRangeFilterNode): string {
  if (node.start && node.end) return `${node.start} → ${node.end}`;
  if (node.start) return `≥ ${node.start}`;
  if (node.end) return `≤ ${node.end}`;
  return 'Any date';
}

/**
 * Bidirectional projection: translates a typed QueryAST into interactive UI filter chips.
 */
export function astToFilterChips(
  ast: QueryAST,
  players: readonly PlayerMeta[],
  plugin: SportPlugin,
): FilterChip[] {
  const chips: FilterChip[] = [];

  chips.push({
    id: `subject:${ast.subjectPlayerId}`,
    kind: 'subject',
    prefix: 'PLAYER',
    label: getPlayerShortName(players, ast.subjectPlayerId),
    refId: ast.subjectPlayerId,
    removable: false,
    flippable: false,
  });

  for (const id of ast.wowy.withIds) {
    chips.push({
      id: `with:${id}`,
      kind: 'with_player',
      prefix: 'WITH',
      label: getPlayerShortName(players, id),
      refId: id,
      removable: true,
      flippable: true,
    });
  }

  for (const id of ast.wowy.withoutIds) {
    chips.push({
      id: `without:${id}`,
      kind: 'without_player',
      prefix: 'W/O',
      label: getPlayerShortName(players, id),
      refId: id,
      removable: true,
      flippable: true,
    });
  }

  const topChildren = flattenAndChildren(ast.filter);
  topChildren.forEach((child, idx) => {
    if (child.type === 'context') {
      const def = plugin.getContextFlagById(child.flag);
      const usingQuickFalseLabel = !child.value && Boolean(def?.quickLabelWhenFalse);
      const label = usingQuickFalseLabel
        ? (def?.quickLabelWhenFalse ?? child.flag)
        : child.value
          ? (def?.shortLabel ?? child.flag)
          : `Not ${def?.shortLabel ?? child.flag}`;
      chips.push({
        id: `ctx:${child.flag}`,
        kind: 'context',
        prefix: usingQuickFalseLabel ? 'EXCL' : child.value ? 'IS' : 'NOT',
        label: usingQuickFalseLabel ? (def?.shortLabel ?? child.flag) : label,
        refId: child.flag,
        flagValue: child.value,
        removable: true,
        flippable: true,
      });
    } else if (child.type === 'range') {
      chips.push({
        id: `range:${child.field}:${idx}`,
        kind: 'range',
        prefix: 'RANGE',
        label: formatRangeChip(child),
        removable: true,
        flippable: false,
      });
    } else if (child.type === 'date_range') {
      chips.push({
        id: `date:${idx}`,
        kind: 'date_range',
        prefix: 'DATE',
        label: formatDateChip(child),
        removable: true,
        flippable: false,
      });
    } else if (child.type === 'season') {
      chips.push({
        id: `season:${idx}`,
        kind: 'season',
        prefix: 'SEASON',
        label: child.seasons.join(', '),
        removable: true,
        flippable: false,
      });
    } else {
      chips.push({
        id: `custom:${idx}`,
        kind: 'custom_filter',
        prefix: child.type === 'not' ? 'NOT' : child.type === 'group' ? child.op : 'LINEUP',
        label: summarizeFilterNode(child, players, plugin),
        removable: true,
        flippable: false,
      });
    }
  });

  if (ast.minPossessions > 0) {
    chips.push({
      id: 'min_poss',
      kind: 'min_possessions',
      prefix: 'MIN',
      label: `${ast.minPossessions} poss`,
      removable: true,
      flippable: false,
    });
  }

  return chips;
}

function summarizeFilterNode(
  node: FilterNode,
  players: readonly PlayerMeta[],
  plugin: SportPlugin,
): string {
  switch (node.type) {
    case 'context': {
      const def = plugin.getContextFlagById(node.flag);
      return `${node.value ? '' : '!'}${def?.shortLabel ?? node.flag}`;
    }
    case 'lineup': {
      const names = node.playerIds.map((id) => getPlayerShortName(players, id)).join(', ');
      const side = node.side === 'opponent' ? 'opp ' : '';
      const op =
        node.op === 'has_all' ? 'hasAll' : node.op === 'has_any' ? 'hasAny' : 'noneOf';
      return `${side}${op}(${names})`;
    }
    case 'range':
      return formatRangeChip(node);
    case 'date_range':
      return formatDateChip(node);
    case 'season':
      return `season ${node.seasons.join(', ')}`;
    case 'not':
      return `NOT (${summarizeFilterNode(node.child, players, plugin)})`;
    case 'group':
      return `(${node.children.map((c) => summarizeFilterNode(c, players, plugin)).join(` ${node.op} `)})`;
  }
}

export function setSubjectPlayer(ast: QueryAST, playerId: string): QueryAST {
  return {
    ...ast,
    subjectPlayerId: playerId,
    wowy: {
      withIds: ast.wowy.withIds.filter((id) => id !== playerId),
      withoutIds: ast.wowy.withoutIds.filter((id) => id !== playerId),
    },
  };
}

export function addPlayerToWowy(
  ast: QueryAST,
  playerId: string,
  bucket: 'with' | 'without',
): QueryAST {
  if (playerId === ast.subjectPlayerId) return ast;
  const withIds = ast.wowy.withIds.filter((id) => id !== playerId);
  const withoutIds = ast.wowy.withoutIds.filter((id) => id !== playerId);
  if (bucket === 'with') withIds.push(playerId);
  else withoutIds.push(playerId);
  return { ...ast, wowy: { withIds, withoutIds } };
}

export function toggleWithWithoutPlayer(ast: QueryAST, playerId: string): QueryAST {
  if (ast.wowy.withIds.includes(playerId)) {
    return addPlayerToWowy(ast, playerId, 'without');
  }
  if (ast.wowy.withoutIds.includes(playerId)) {
    return addPlayerToWowy(ast, playerId, 'with');
  }
  return ast;
}

export function removePlayerFromWowy(ast: QueryAST, playerId: string): QueryAST {
  return {
    ...ast,
    wowy: {
      withIds: ast.wowy.withIds.filter((id) => id !== playerId),
      withoutIds: ast.wowy.withoutIds.filter((id) => id !== playerId),
    },
  };
}

export function getContextFlagState(ast: QueryAST, flag: string): boolean | null {
  const top = flattenAndChildren(ast.filter);
  const match = top.find((n): n is ContextFilterNode => n.type === 'context' && n.flag === flag);
  return match ? match.value : null;
}

export function setContextFlag(ast: QueryAST, flag: string, value: boolean | null): QueryAST {
  const others = flattenAndChildren(ast.filter).filter(
    (n) => !(n.type === 'context' && n.flag === flag),
  );
  if (value !== null) {
    others.push({ type: 'context', flag, value });
  }
  return { ...ast, filter: wrapAndChildren(others) };
}

export function cycleContextFlag(ast: QueryAST, flag: string, defaultQuickValue = true): QueryAST {
  const current = getContextFlagState(ast, flag);
  if (current === null) return setContextFlag(ast, flag, defaultQuickValue);
  if (current === defaultQuickValue) return setContextFlag(ast, flag, null);
  return setContextFlag(ast, flag, defaultQuickValue);
}

export function removeTopFilterAt(ast: QueryAST, index: number): QueryAST {
  const children = flattenAndChildren(ast.filter);
  const next = children.filter((_, idx) => idx !== index);
  return { ...ast, filter: wrapAndChildren(next) };
}

export function removeChipById(ast: QueryAST, chipId: string): QueryAST {
  if (chipId.startsWith('with:')) {
    return removePlayerFromWowy(ast, chipId.slice(5));
  }
  if (chipId.startsWith('without:')) {
    return removePlayerFromWowy(ast, chipId.slice(8));
  }
  if (chipId.startsWith('ctx:')) {
    return setContextFlag(ast, chipId.slice(4), null);
  }
  if (chipId === 'min_poss') {
    return { ...ast, minPossessions: 0 };
  }
  const parts = chipId.split(':');
  const idx = Number(parts[parts.length - 1]);
  if (Number.isInteger(idx) && idx >= 0) {
    return removeTopFilterAt(ast, idx);
  }
  return ast;
}

export function setMinPossessions(ast: QueryAST, minPossessions: number): QueryAST {
  return { ...ast, minPossessions: Math.max(0, Math.round(minPossessions)) };
}

export function ensureRootGroup(filter: FilterNode | undefined): GroupFilterNode {
  if (!filter) return { type: 'group', op: 'AND', children: [] };
  if (filter.type === 'group') return filter;
  return { type: 'group', op: 'AND', children: [filter] };
}

export function formatAstFootnote(
  ast: QueryAST,
  players: readonly PlayerMeta[],
  plugin: SportPlugin,
): string {
  const subject = getPlayerShortName(players, ast.subjectPlayerId);
  const parts: string[] = [subject];
  if (ast.wowy.withIds.length > 0) {
    parts.push(`w/ ${ast.wowy.withIds.map((id) => getPlayerShortName(players, id)).join(' & ')}`);
  }
  if (ast.wowy.withoutIds.length > 0) {
    parts.push(`w/o ${ast.wowy.withoutIds.map((id) => getPlayerShortName(players, id)).join(' & ')}`);
  }
  if (ast.filter) {
    parts.push(summarizeFilterNode(ast.filter, players, plugin));
  }
  if (ast.minPossessions > 0) {
    parts.push(`min ${ast.minPossessions} poss`);
  }
  return parts.join(' • ');
}

export { summarizeFilterNode };
