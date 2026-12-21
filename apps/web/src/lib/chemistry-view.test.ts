import { describe, expect, it } from 'vitest';
import { edgeDeltaText, edgeView, nodeNetRtgText } from './chemistry-view';
import { edgeStyle, MUTED_EDGE_DASH } from './chemistry-style';
import { TOKENS } from './design-tokens';

const edge = (over: Partial<Parameters<typeof edgeView>[0]> = {}) => ({
  netRtgDelta: 6,
  netRtgDeltaSE: 2,
  lowSample: false,
  ...over,
});

describe('edgeView', () => {
  it('a null delta is n/a with a neutral dash glyph, never a green up arrow', () => {
    const v = edgeView(edge({ netRtgDelta: null, netRtgDeltaSE: null }));
    expect(v).toMatchObject({ state: 'no_data', delta: null, tone: 'neutral', glyph: '–', muted: true });
    expect(edgeDeltaText(v)).toBe('n/a');
  });

  it('low sample is muted but kept, with the interval and the reason in the text', () => {
    const v = edgeView(edge({ lowSample: true }));
    expect(v).toMatchObject({ state: 'low_sample', tone: 'neutral', muted: true, glyph: '▲' });
    expect(edgeDeltaText(v)).toBe('+6.0 ±3.9 (low sample)');
  });

  it('uses `distinguishable` only when the data carries it', () => {
    expect(edgeView(edge()).state).toBe('distinguishable');
    expect(edgeView(edge({ distinguishable: undefined })).state).toBe('distinguishable');
    expect(edgeView(edge({ distinguishable: true })).state).toBe('distinguishable');
    const noisy = edgeView(edge({ distinguishable: false }));
    expect(noisy).toMatchObject({ state: 'within_noise', tone: 'neutral', muted: true });
    expect(edgeDeltaText(noisy)).toContain('within noise');
  });

  it('colours a supported edge by sign', () => {
    expect(edgeView(edge({ netRtgDelta: 6 })).tone).toBe('pos');
    expect(edgeView(edge({ netRtgDelta: -6 })).tone).toBe('neg');
  });
});

describe('nodeNetRtgText', () => {
  it('prints n/a when the node has no possessions or no rating', () => {
    expect(nodeNetRtgText({ possessions: 0, netRtg: 0 })).toBe('n/a');
    expect(nodeNetRtgText({ possessions: 300, netRtg: null })).toBe('n/a');
    expect(nodeNetRtgText({ possessions: 300, netRtg: 4.25 })).toBe('+4.3');
  });
});

describe('edgeStyle gating (rule 15: not a fixed magnitude domain)', () => {
  const base = { sharedPossessions: 400, netRtgDelta: 20, netRtgDeltaSE: 2, isSubjectEdge: true };
  it('a huge delta on a low-sample edge gets no valence hue and a dash', () => {
    const s = edgeStyle({ ...base, lowSample: true }, 1000);
    expect(s).toMatchObject({ muted: true, color: TOKENS.zero, dash: MUTED_EDGE_DASH });
  });
  it('a tiny delta on a distinguishable edge keeps its hue (significance, not magnitude, decides)', () => {
    const s = edgeStyle({ ...base, netRtgDelta: 1, distinguishable: true }, 1000);
    expect(s.muted).toBe(false);
    expect(s.dash).toBeUndefined();
  });
  it('a within-noise edge is muted even at +20', () => {
    expect(edgeStyle({ ...base, distinguishable: false }, 1000).muted).toBe(true);
  });
  it('a null delta is muted', () => {
    expect(edgeStyle({ ...base, netRtgDelta: null }, 1000).muted).toBe(true);
  });
});
