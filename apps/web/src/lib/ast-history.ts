import type { QueryAST } from '@fulcrum/core';

/**
 * Hook-free, immutable undo/redo history of query states. Every user-visible AST change (chips,
 * chemistry toggles, NL submits, presets) is recorded so any change can be undone.
 */
export interface HistoryEntry {
  ast: QueryAST;
  /** NL input text that matches `ast` (restored on undo/redo so the input never goes stale). */
  nlText: string;
  /** Human description of the change that produced this entry, e.g. `Query changed: +WITH Murray`. */
  label: string;
}

export interface AstHistory {
  past: HistoryEntry[];
  present: HistoryEntry | null;
  future: HistoryEntry[];
}

export const HISTORY_LIMIT = 50;

export function createHistory(initial?: HistoryEntry): AstHistory {
  return { past: [], present: initial ?? null, future: [] };
}

export function sameAst(a: QueryAST, b: QueryAST): boolean {
  // `meta.nlQuery` is provenance, not query semantics.
  const strip = (x: QueryAST) => JSON.stringify({ ...x, meta: undefined });
  return strip(a) === strip(b);
}

/** Records a new present state; identical ASTs are ignored and the redo stack is cleared. */
export function pushHistory(history: AstHistory, entry: HistoryEntry, limit = HISTORY_LIMIT): AstHistory {
  if (history.present && sameAst(history.present.ast, entry.ast)) {
    // Keep the freshest NL text without creating an undo step.
    return { ...history, present: { ...history.present, nlText: entry.nlText } };
  }
  const past = history.present ? [...history.past, history.present] : [...history.past];
  return {
    past: past.slice(-limit),
    present: entry,
    future: [],
  };
}

export function canUndo(history: AstHistory): boolean {
  return history.past.length > 0;
}

export function canRedo(history: AstHistory): boolean {
  return history.future.length > 0;
}

/** Moves one step back. `entry` is the state that becomes current. */
export function undoHistory(history: AstHistory): { history: AstHistory; entry: HistoryEntry } | null {
  const target = history.past[history.past.length - 1];
  if (!target || !history.present) return null;
  return {
    entry: target,
    history: {
      past: history.past.slice(0, -1),
      present: target,
      future: [history.present, ...history.future],
    },
  };
}

export function redoHistory(history: AstHistory): { history: AstHistory; entry: HistoryEntry } | null {
  const target = history.future[0];
  if (!target || !history.present) return null;
  return {
    entry: target,
    history: {
      past: [...history.past, history.present],
      present: target,
      future: history.future.slice(1),
    },
  };
}

/** True when keyboard focus is in an element where Ctrl/Cmd+Z must keep its native text-editing meaning. */
export function isTextEditingTarget(target: { tagName?: string; isContentEditable?: boolean; type?: string } | null): boolean {
  if (!target) return false;
  const tag = (target.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const t = (target.type ?? 'text').toLowerCase();
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(t);
  }
  return Boolean(target.isContentEditable);
}

export type HistoryShortcut = 'undo' | 'redo' | null;

/** Maps a keydown to a history action: Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl+Y redo. */
export function historyShortcut(e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey?: boolean;
}): HistoryShortcut {
  if (e.altKey) return null;
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return null;
  const key = e.key.toLowerCase();
  if (key === 'z') return e.shiftKey ? 'redo' : 'undo';
  if (key === 'y' && !e.metaKey) return 'redo';
  return null;
}
