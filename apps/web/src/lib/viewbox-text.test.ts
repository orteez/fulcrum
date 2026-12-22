import { describe, expect, it } from 'vitest';
import { effectivePx, fontUnits, labelBudget, MIN_TEXT_PX } from './viewbox-text';

describe('viewbox-text', () => {
  it('keeps the design size on wide containers', () => {
    expect(fontUnits(1.5, 900, 52)).toBeCloseTo(1.5, 6);
  });

  it('enlarges text so it never renders below 12 CSS px on narrow containers', () => {
    for (const px of [280, 320, 360, 414, 480, 640]) {
      const u = fontUnits(1.05, px, 52);
      expect(effectivePx(u, px, 52)).toBeGreaterThanOrEqual(MIN_TEXT_PX - 1e-9);
    }
    expect(fontUnits(1.05, 340, 52)).toBeGreaterThan(1.05);
  });

  it('ignores invalid widths and shrinks the label budget on narrow screens', () => {
    expect(fontUnits(1.2, 0, 52)).toBe(1.2);
    expect(fontUnits(1.2, Number.NaN, 52)).toBe(1.2);
    expect(labelBudget(340)).toBe(4);
    expect(labelBudget(900)).toBe(6);
  });
});
