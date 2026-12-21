import { describe, expect, it } from 'vitest';
import { FINGERPRINT_METRICS } from '@fulcrum/core';
import {
  deltaTone,
  directionGlyph,
  fingerprintTone,
  summarizeFingerprint,
  valenceOf,
} from './metric-valence';

describe('metric valence', () => {
  it('classifies every fingerprint metric explicitly (no accidental default)', () => {
    for (const m of FINGERPRINT_METRICS) {
      expect(['good_high', 'good_low', 'neutral']).toContain(valenceOf(m.id));
    }
  });

  it('never valence-colours neutral style metrics', () => {
    for (const id of ['pace', 'threeFreq', 'rimFreq', 'midFreq', 'paintFreq', 'corner3Freq', 'atb3Freq', 'shotShare', 'luckOffDelta']) {
      expect(deltaTone(id, 5)).toBe('neutral');
      expect(deltaTone(id, -5)).toBe('neutral');
    }
  });

  it('colours quality metrics by direction (lower DefRtg is good)', () => {
    expect(deltaTone('netRtg', 2)).toBe('pos');
    expect(deltaTone('netRtg', -2)).toBe('neg');
    expect(deltaTone('defRtg', -3)).toBe('pos');
    expect(deltaTone('defRtg', 3)).toBe('neg');
    expect(deltaTone('netRtg', 0)).toBe('neutral');
  });

  it('adds a colour-independent direction glyph', () => {
    expect(directionGlyph(1)).toBe('▲');
    expect(directionGlyph(-1)).toBe('▼');
    expect(directionGlyph(0)).toBe('–');
  });

  it('gives neutral fingerprint extremes a hue-free tone and counts them separately', () => {
    expect(fingerprintTone({ metricId: 'rimFreq', tier: 'extreme_low' })).toBe('neutral-low');
    expect(fingerprintTone({ metricId: 'rimFreq', tier: 'extreme_high' })).toBe('neutral-high');
    expect(fingerprintTone({ metricId: 'defRtg', tier: 'extreme_low' })).toBe('neg');
    expect(fingerprintTone({ metricId: 'netRtg', tier: 'extreme_high' })).toBe('pos');
    expect(
      summarizeFingerprint([
        { metricId: 'netRtg', tier: 'extreme_high' },
        { metricId: 'rimFreq', tier: 'extreme_low' },
        { metricId: 'pace', tier: 'extreme_high' },
        { metricId: 'defRtg', tier: 'extreme_low' },
      ]),
    ).toEqual({ elite: 1, weak: 1, unusualHigh: 1, unusualLow: 1 });
  });
});
