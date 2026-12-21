import { describe, expect, it } from 'vitest';
import { activeZoneId, INITIAL_ZONE_INTERACTION, zoneInteractionReducer as r } from './zone-focus';

describe('zone interaction: focus beats a stale hover', () => {
  it('hover shows the hovered zone, leaving falls back to the selection', () => {
    let s = r(INITIAL_ZONE_INTERACTION, { type: 'select', zoneId: 'rim' });
    s = r(s, { type: 'hover', zoneId: 'mid' });
    expect(activeZoneId(s)).toBe('mid');
    s = r(s, { type: 'unhover' });
    expect(activeZoneId(s)).toBe('rim');
  });

  it('keyboard focus / selection clears a mouse that is merely resting on another zone', () => {
    let s = r(INITIAL_ZONE_INTERACTION, { type: 'hover', zoneId: 'mid' }); // pointer parked on "mid"
    s = r(s, { type: 'select', zoneId: 'corner_l' }); // Tab lands on another zone
    expect(activeZoneId(s)).toBe('corner_l');
    expect(s.hoveredZoneId).toBeNull();
  });

  it('returns the identical state for a no-op so React does not re-render', () => {
    const s = r(INITIAL_ZONE_INTERACTION, { type: 'hover', zoneId: 'a' });
    expect(r(s, { type: 'hover', zoneId: 'a' })).toBe(s);
    expect(r(INITIAL_ZONE_INTERACTION, { type: 'unhover' })).toBe(INITIAL_ZONE_INTERACTION);
  });
});
