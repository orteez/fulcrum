import { describe, expect, it } from 'vitest';
import { NBAPlugin } from '@fulcrum/core';
import { makeQueryResult } from '../test/fixtures';
import { TOKENS } from './design-tokens';
import { courtLineShapes, formatZoneValue, kebab, zoneColorScale, zoneFillColor, zoneLabelAnchor } from './court-shared';

describe('court-shared', () => {
  const zones = makeQueryResult().deltaCourt.zones;

  it('describes the half-court from the sport plugin (rim, three-point arc, paint, corners)', () => {
    const shapes = courtLineShapes(NBAPlugin);
    expect(shapes.length).toBeGreaterThanOrEqual(10);
    expect(shapes.some((s) => s.tag === 'circle' && s.attrs['cy'] === NBAPlugin.surface.targetY)).toBe(true);
    expect(shapes.filter((s) => s.tag === 'path').length).toBeGreaterThanOrEqual(4);
  });

  it('uses the single shared zero token at zero delta and the diverging ends at the extremes', () => {
    const scale = zoneColorScale('freq');
    expect(scale(0)).toBe(TOKENS.zero);
    expect(scale(0.5)).toBe(TOKENS.divPos);
    expect(scale(-0.5)).toBe(TOKENS.divNeg);
  });

  it('fills zones that have no shots with the court colour rather than a fake zero', () => {
    const empty = { ...zones[0]!, withAttempts: 0, withoutAttempts: 0 };
    expect(zoneFillColor(empty, 'freq')).toBe(TOKENS.court);
  });

  it('formats zone values with pp for shares and plain signed numbers for PPS', () => {
    const rim = zones.find((z) => z.zoneId === 'rim')!;
    expect(formatZoneValue(rim, 'freq')).toMatch(/pp$/);
    expect(formatZoneValue(rim, 'pps')).not.toMatch(/pp|%/);
  });

  it('places labels inside the court and converts camelCase attrs', () => {
    for (const z of zones) {
      const a = zoneLabelAnchor(z);
      expect(a.x).toBeGreaterThanOrEqual(-25);
      expect(a.x).toBeLessThanOrEqual(25);
      expect(a.y).toBeGreaterThan(-1);
      expect(a.y).toBeLessThan(41);
    }
    expect(kebab('strokeDasharray')).toBe('stroke-dasharray');
  });
});
