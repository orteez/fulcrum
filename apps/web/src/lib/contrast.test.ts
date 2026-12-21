import { describe, expect, it } from 'vitest';
import {
  blend,
  contrastRatio,
  deltaE,
  hexToRgb,
  minCvdDeltaE,
  relativeLuminance,
  rgbToHex,
  simulateCvd,
} from './contrast';

describe('contrast utilities', () => {
  it('computes WCAG reference ratios', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
    // #767676 on white is the canonical 4.54:1 AA boundary colour
    expect(contrastRatio('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
  });

  it('is symmetric and parses/prints hex', () => {
    expect(contrastRatio('#123456', '#fedcba')).toBeCloseTo(contrastRatio('#fedcba', '#123456'), 10);
    expect(hexToRgb('#0c0f14')).toEqual([12, 15, 20]);
    expect(rgbToHex([12, 15, 20])).toBe('#0c0f14');
    expect(() => hexToRgb('red')).toThrow();
    expect(relativeLuminance('#000000')).toBe(0);
  });

  it('blends with alpha over an opaque background', () => {
    expect(blend('#ffffff', 0.5, '#000000')).toBe('#808080');
    expect(blend('#ffffff', 0, '#101010')).toBe('#101010');
  });

  it('simulates CVD: greys are invariant, red/green collapse under deuteranopia', () => {
    for (const kind of ['protanopia', 'deuteranopia', 'tritanopia'] as const) {
      const grey = simulateCvd('#808080', kind);
      const [r, g, b] = hexToRgb(grey);
      expect(Math.abs(r - 128)).toBeLessThanOrEqual(2);
      expect(Math.abs(g - 128)).toBeLessThanOrEqual(2);
      expect(Math.abs(b - 128)).toBeLessThanOrEqual(2);
    }
    const normal = deltaE('#ff0000', '#00aa00');
    const cvd = deltaE(simulateCvd('#ff0000', 'deuteranopia'), simulateCvd('#00aa00', 'deuteranopia'));
    expect(cvd).toBeLessThan(normal * 0.6);
  });

  it('minCvdDeltaE is the worst case across vision types', () => {
    const worst = minCvdDeltaE('#ff0000', '#00aa00');
    expect(worst).toBeLessThanOrEqual(deltaE('#ff0000', '#00aa00'));
    expect(minCvdDeltaE('#000000', '#ffffff')).toBeGreaterThan(50);
  });
});
