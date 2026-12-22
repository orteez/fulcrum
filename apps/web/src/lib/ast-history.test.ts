import { describe, expect, it } from 'vitest';
import { makeAst } from '../test/fixtures';
import {
  canRedo,
  canUndo,
  createHistory,
  HISTORY_LIMIT,
  historyShortcut,
  isTextEditingTarget,
  pushHistory,
  redoHistory,
  sameAst,
  undoHistory,
  type HistoryEntry,
} from './ast-history';

const entry = (withIds: string[], label = 'x'): HistoryEntry => ({
  ast: makeAst({ wowy: { withIds, withoutIds: [] } }),
  nlText: `text:${withIds.join(',')}`,
  label,
});

describe('ast-history', () => {
  it('records changes and undoes/redoes them in order', () => {
    let h = createHistory(entry([]));
    h = pushHistory(h, entry(['jamal_murray'], 'a'));
    h = pushHistory(h, entry(['jamal_murray', 'aaron_gordon'], 'b'));
    expect(canUndo(h)).toBe(true);
    expect(canRedo(h)).toBe(false);

    const u1 = undoHistory(h)!;
    expect(u1.entry.ast.wowy.withIds).toEqual(['jamal_murray']);
    expect(u1.entry.nlText).toBe('text:jamal_murray');
    const u2 = undoHistory(u1.history)!;
    expect(u2.entry.ast.wowy.withIds).toEqual([]);
    expect(undoHistory(u2.history)).toBeNull();

    const r1 = redoHistory(u2.history)!;
    expect(r1.entry.ast.wowy.withIds).toEqual(['jamal_murray']);
    const r2 = redoHistory(r1.history)!;
    expect(r2.entry.ast.wowy.withIds).toEqual(['jamal_murray', 'aaron_gordon']);
    expect(redoHistory(r2.history)).toBeNull();
  });

  it('clears the redo stack when a new change follows an undo', () => {
    let h = createHistory(entry([]));
    h = pushHistory(h, entry(['jamal_murray']));
    h = undoHistory(h)!.history;
    expect(canRedo(h)).toBe(true);
    h = pushHistory(h, entry(['aaron_gordon']));
    expect(canRedo(h)).toBe(false);
  });

  it('ignores identical ASTs (no empty undo steps) but keeps the newest NL text', () => {
    let h = createHistory(entry(['jamal_murray']));
    const same = { ...entry(['jamal_murray']), nlText: 'Jokic w/ Murray' };
    h = pushHistory(h, same);
    expect(h.past).toHaveLength(0);
    expect(h.present?.nlText).toBe('Jokic w/ Murray');
    expect(sameAst(entry([]).ast, entry(['jamal_murray']).ast)).toBe(false);
  });

  it('bounds the history length', () => {
    let h = createHistory(entry([]));
    for (let i = 0; i < HISTORY_LIMIT + 20; i++) {
      h = pushHistory(h, { ...entry([]), ast: makeAst({ minPossessions: i + 1 }) });
    }
    expect(h.past.length).toBe(HISTORY_LIMIT);
  });

  it('never mutates previous history objects', () => {
    const h0 = createHistory(entry([]));
    const snapshot = JSON.stringify(h0);
    pushHistory(h0, entry(['jamal_murray']));
    expect(JSON.stringify(h0)).toBe(snapshot);
  });
});

describe('keyboard shortcuts', () => {
  const k = (key: string, o: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }> = {}) =>
    historyShortcut({ key, ctrlKey: false, metaKey: false, shiftKey: false, ...o });

  it('maps Ctrl/Cmd+Z to undo and Shift/Y variants to redo', () => {
    expect(k('z', { ctrlKey: true })).toBe('undo');
    expect(k('z', { metaKey: true })).toBe('undo');
    expect(k('Z', { metaKey: true, shiftKey: true })).toBe('redo');
    expect(k('y', { ctrlKey: true })).toBe('redo');
    expect(k('z')).toBeNull();
    expect(k('a', { ctrlKey: true })).toBeNull();
  });

  it('leaves native undo alone while typing in text fields', () => {
    expect(isTextEditingTarget({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(isTextEditingTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isTextEditingTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isTextEditingTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isTextEditingTarget({ tagName: 'BUTTON' })).toBe(false);
    expect(isTextEditingTarget({ tagName: 'INPUT', type: 'checkbox' })).toBe(false);
    expect(isTextEditingTarget(null)).toBe(false);
  });
});
