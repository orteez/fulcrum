import { describe, expect, it } from 'vitest';
import { makeQueryResult } from '../test/fixtures';
import {
  formatPp,
  formatSignedNumber,
  pickLabelledZones,
  topChangedZone,
  zoneNetShifts,
} from './zone-shift';

describe('zone-shift', () => {
  const zones = makeQueryResult().deltaCourt.zones;

  it('derives one net gain/loss per zone with no from->to pairing', () => {
    const nets = zoneNetShifts(zones, 'freq');
    expect(nets).toHaveLength(zones.length);
    const rim = nets.find((n) => n.zoneId === 'rim')!;
    expect(rim.kind).toBe('gain');
    expect(nets.find((n) => n.zoneId === 'mid_left' || n.zoneId === 'mid_right')?.kind).toBeDefined();
    // zones with no shots are flat/no-data rather than a fake 0 pp shift
    const empty = nets.filter((n) => !n.hasData);
    for (const e of empty) expect(e.kind).toBe('flat');
  });

  it('caps numeric labels and prefers the biggest changes', () => {
    const nets = zoneNetShifts(zones, 'freq');
    const picked = pickLabelledZones(nets, 2);
    expect(picked.size).toBe(2);
    const top = [...nets].filter((n) => n.hasData).sort((a, b) => Math.abs(b.value ?? 0) - Math.abs(a.value ?? 0))[0]!;
    expect(picked.has(top.zoneId)).toBe(true);
    expect(pickLabelledZones(nets).size).toBeLessThanOrEqual(6);
  });

  it('finds the top-changed zone, preferring well-sampled zones', () => {
    const top = topChangedZone(zones);
    expect(top?.zoneId).toBe('rim');
    const flagged = zones.map((z) => (z.zoneId === 'rim' ? { ...z, lowSample: true } : z));
    expect(topChangedZone(flagged)?.zoneId).not.toBe('rim');
    expect(topChangedZone([])).toBeUndefined();
  });

  it('formats percentage-point deltas with pp, never %', () => {
    expect(formatPp(0.09)).toBe('+9.0 pp');
    expect(formatPp(-0.0345)).toBe('−3.5 pp');
    expect(formatPp(0)).toBe('+0.0 pp');
    expect(formatSignedNumber(0.123)).toBe('+0.12');
    expect(formatSignedNumber(-1.5, 1)).toBe('−1.5');
  });
});
