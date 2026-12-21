import { describe, expect, it } from 'vitest';
import { isPausedFor, restoreFocusTarget } from './toast-focus';

const el = (isConnected: boolean) => ({ isConnected, focus: () => undefined });

describe('restoreFocusTarget', () => {
  it('prefers the element focus came from while it is still mounted', () => {
    const prev = el(true);
    expect(restoreFocusTarget(prev, el(true))).toBe(prev);
  });
  it('falls back to main when the origin was removed, and to null when nothing is mounted', () => {
    const main = el(true);
    expect(restoreFocusTarget(el(false), main)).toBe(main);
    expect(restoreFocusTarget(null, main)).toBe(main);
    expect(restoreFocusTarget(null, el(false))).toBeNull();
  });
});

describe('isPausedFor (pause must not outlive a dismissed toast)', () => {
  it('is paused only for the toast it was set on', () => {
    expect(isPausedFor(4, 4)).toBe(true);
    expect(isPausedFor(4, 5)).toBe(false); // next toast after click-dismiss: not frozen
    expect(isPausedFor(4, null)).toBe(false);
    expect(isPausedFor(null, 4)).toBe(false);
  });
});
