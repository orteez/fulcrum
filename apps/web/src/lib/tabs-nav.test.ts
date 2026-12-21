import { describe, expect, it } from 'vitest';
import { nextTabIndex, tabIndexFor } from './tabs-nav';

describe('tabs-nav', () => {
  it('moves with arrows and wraps at both ends', () => {
    expect(nextTabIndex('ArrowRight', 0, 3)).toBe(1);
    expect(nextTabIndex('ArrowRight', 2, 3)).toBe(0);
    expect(nextTabIndex('ArrowLeft', 0, 3)).toBe(2);
    expect(nextTabIndex('ArrowLeft', 2, 3)).toBe(1);
  });
  it('supports Home/End and ignores other keys', () => {
    expect(nextTabIndex('Home', 2, 3)).toBe(0);
    expect(nextTabIndex('End', 0, 3)).toBe(2);
    expect(nextTabIndex('Enter', 0, 3)).toBeNull();
    expect(nextTabIndex('ArrowRight', 0, 0)).toBeNull();
  });
  it('keeps only the selected tab in the tab sequence', () => {
    expect(tabIndexFor(true)).toBe(0);
    expect(tabIndexFor(false)).toBe(-1);
  });
});
