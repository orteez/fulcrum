/**
 * Which court zone the inspector shows. A resting mouse pointer must never override keyboard focus or a
 * tap: selecting (focus, Enter/Space, click, tap) clears any stale hover, and only a fresh pointer-enter
 * can bring hover back. Pure so it is testable without a DOM (AGENTS rule 19, testing rule 6).
 */
export interface ZoneInteraction {
  hoveredZoneId: string | null;
  selectedZoneId: string | null;
}

export type ZoneInteractionEvent =
  | { type: 'hover'; zoneId: string }
  | { type: 'unhover' }
  | { type: 'select'; zoneId: string };

export const INITIAL_ZONE_INTERACTION: ZoneInteraction = { hoveredZoneId: null, selectedZoneId: null };

export function zoneInteractionReducer(state: ZoneInteraction, event: ZoneInteractionEvent): ZoneInteraction {
  switch (event.type) {
    case 'hover':
      return state.hoveredZoneId === event.zoneId ? state : { ...state, hoveredZoneId: event.zoneId };
    case 'unhover':
      return state.hoveredZoneId === null ? state : { ...state, hoveredZoneId: null };
    case 'select':
      return { hoveredZoneId: null, selectedZoneId: event.zoneId };
  }
}

export const activeZoneId = (s: ZoneInteraction): string | null => s.hoveredZoneId ?? s.selectedZoneId;
