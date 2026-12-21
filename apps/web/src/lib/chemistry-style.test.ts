import { describe, expect, it } from 'vitest';
import { contrastRatio } from './contrast';
import { edgeStyle, pairLegendSamples } from './chemistry-style';
import { TOKENS } from './design-tokens';

describe('chemistry edge style', () => {
  it('keeps every edge >= 3:1 against the canvas, even faint non-subject edges', () => {
    for (const isSubjectEdge of [true, false]) {
      for (const sharedPossessions of [0, 5, 100, 500, 1000]) {
        for (const netRtgDelta of [-20, -8, -2, 0, 2, 8, 20]) {
          const s = edgeStyle({ sharedPossessions, netRtgDelta, isSubjectEdge }, 1000);
          expect(contrastRatio(s.color, TOKENS.canvas), JSON.stringify({ isSubjectEdge, sharedPossessions, netRtgDelta })).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  it('fades by shared possessions: more possessions = thicker and further from the neutral zero', () => {
    const few = edgeStyle({ sharedPossessions: 50, netRtgDelta: 8, isSubjectEdge: false }, 1000);
    const many = edgeStyle({ sharedPossessions: 900, netRtgDelta: 8, isSubjectEdge: false }, 1000);
    expect(many.width).toBeGreaterThan(few.width);
    expect(contrastRatio(many.color, TOKENS.zero)).toBeGreaterThan(contrastRatio(few.color, TOKENS.zero));
    expect(many.weight).toBeGreaterThan(few.weight);
  });

  it('uses the shared zero token at zero delta and no weight', () => {
    expect(edgeStyle({ sharedPossessions: 0, netRtgDelta: 0, isSubjectEdge: false }, 1000).color).toBe(TOKENS.zero);
  });

  it('provides a pair-n legend of ascending samples', () => {
    const samples = pairLegendSamples(1000);
    expect(samples.map((s) => s.possessions)).toEqual([150, 500, 1000]);
    expect(samples[0]!.width).toBeLessThan(samples[2]!.width);
  });
});
