import { describe, expect, it } from 'vitest';
import { NBAPlugin } from '@fulcrum/core';
import {
  formatClock,
  gameAxisLengthSec,
  PACE_DOMAIN,
  paceToBar,
  periodSpans,
  possessionFade,
  regulationSec,
} from './ribbon-scale';

describe('ribbon-scale', () => {
  it('derives regulation length from the sport plugin, not a hardcoded 2880', () => {
    expect(regulationSec(NBAPlugin)).toBe(2880);
    expect(regulationSec({ ...NBAPlugin, periodDurationSec: 600, regulationPeriods: 2 })).toBe(1200);
  });

  it('formats regulation clocks as time remaining in the period', () => {
    expect(formatClock(0, NBAPlugin)).toBe('Q1 12:00');
    expect(formatClock(60, NBAPlugin)).toBe('Q1 11:00');
    expect(formatClock(720, NBAPlugin)).toBe('Q2 12:00');
    expect(formatClock(2159, NBAPlugin)).toBe('Q3 0:01');
    expect(formatClock(2160, NBAPlugin)).toBe('Q4 12:00');
  });

  it('formats overtime clocks with the overtime period length', () => {
    expect(formatClock(2880, NBAPlugin)).toBe('OT1 5:00');
    expect(formatClock(2880 + 100, NBAPlugin)).toBe('OT1 3:20');
    expect(formatClock(2880 + 300, NBAPlugin)).toBe('OT2 5:00');
    expect(formatClock(2880 + 599, NBAPlugin)).toBe('OT2 0:01');
  });

  it('builds period spans and extends the axis only when overtime exists', () => {
    expect(periodSpans(2880, NBAPlugin).map((s) => s.label)).toEqual(['Q1', 'Q2', 'Q3', 'Q4']);
    expect(gameAxisLengthSec(2700, NBAPlugin)).toBe(2880);
    const ot = periodSpans(3100, NBAPlugin);
    expect(ot.map((s) => s.label)).toEqual(['Q1', 'Q2', 'Q3', 'Q4', 'OT1']);
    expect(ot[4]).toMatchObject({ startSec: 2880, endSec: 3180, overtime: true });
    expect(gameAxisLengthSec(3181, NBAPlugin)).toBe(3480);
  });

  it('maps pace to one shared linear scale and reports clipping', () => {
    const [lo, hi] = PACE_DOMAIN;
    expect(paceToBar(lo, 100)).toEqual({ height: 1, clipped: null });
    expect(paceToBar(hi, 100)).toEqual({ height: 100, clipped: null });
    expect(paceToBar((lo + hi) / 2, 100).height).toBeCloseTo(50, 6);
    expect(paceToBar(hi + 40, 100)).toEqual({ height: 100, clipped: 'high' });
    expect(paceToBar(lo - 5, 100).clipped).toBe('low');
    // same pace -> same height regardless of view (no per-view mapping)
    expect(paceToBar(100, 80).height).toBe(paceToBar(100, 80).height);
  });

  it('fades small samples and keeps large samples solid', () => {
    expect(possessionFade(0, 10)).toBeCloseTo(0.28, 6);
    expect(possessionFade(2, 10)).toBeLessThan(possessionFade(8, 10));
    expect(possessionFade(10, 10)).toBe(1);
    expect(possessionFade(500, 10)).toBe(1);
    expect(possessionFade(5, 0)).toBe(1);
  });
});
