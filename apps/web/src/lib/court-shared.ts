import * as d3 from 'd3';
import { getSportPlugin, NBA_CORNER_BREAK_Y, NBAPlugin, type SportPlugin, type ZoneSplitStat } from '@fulcrum/core';
import { TOKENS } from './design-tokens';
import { formatPp, formatSignedNumber, zoneHasData, type CourtMode } from './zone-shift';

/**
 * Court rendering primitives shared by the on-screen WowyDeltaCourt (React) and the broadcast export
 * (SVG string), so geometry, zone fills and label placement can never drift apart.
 */

export const COURT_VIEWBOX = '-26 -1.2 52 42.4';
export const COURT_HEIGHT = 40;

export interface ShapeDef {
  tag: 'rect' | 'line' | 'path' | 'circle';
  /** Presentation attributes in camelCase (React style); the exporter converts to kebab-case. */
  attrs: Record<string, string | number>;
}

/** Only a basketball half court can be drawn; other sports get the zone table (ADR-0025). */
export function hasZoneMap(sportId: string): boolean {
  return getSportPlugin(sportId).surface.kind === 'half_court';
}

/** Court markings in native surface coordinates (y up from the baseline). */
export function courtLineShapes(plugin: SportPlugin = NBAPlugin): ShapeDef[] {
  const rimY = plugin.surface.targetY;
  const r3 = plugin.surface.threePtRadius ?? 23.75;
  const cx3 = plugin.surface.cornerThreeX ?? 22;
  const paintW = plugin.surface.paintHalfWidth ?? 8;
  const paintL = plugin.surface.paintLength ?? 19;
  const cby = NBA_CORNER_BREAK_Y;
  return [
    { tag: 'rect', attrs: { x: -25, y: 0, width: 50, height: 40, strokeOpacity: 0.45 } },
    { tag: 'rect', attrs: { x: -paintW, y: 0, width: paintW * 2, height: paintL } },
    { tag: 'line', attrs: { x1: -6, y1: 0, x2: -6, y2: paintL, strokeOpacity: 0.3 } },
    { tag: 'line', attrs: { x1: 6, y1: 0, x2: 6, y2: paintL, strokeOpacity: 0.3 } },
    { tag: 'path', attrs: { d: `M -6 ${paintL} A 6 6 0 0 0 6 ${paintL}` } },
    { tag: 'path', attrs: { d: `M -6 ${paintL} A 6 6 0 0 1 6 ${paintL}`, strokeDasharray: '0.9 0.9', strokeOpacity: 0.45 } },
    { tag: 'path', attrs: { d: `M -4 ${rimY} A 4 4 0 0 0 4 ${rimY}` } },
    { tag: 'line', attrs: { x1: -cx3, y1: 0, x2: -cx3, y2: cby } },
    { tag: 'line', attrs: { x1: cx3, y1: 0, x2: cx3, y2: cby } },
    { tag: 'path', attrs: { d: `M ${-cx3} ${cby} A ${r3} ${r3} 0 0 0 ${cx3} ${cby}` } },
    { tag: 'line', attrs: { x1: -3, y1: 4, x2: 3, y2: 4, strokeWidth: 0.34 } },
    { tag: 'circle', attrs: { cx: 0, cy: rimY, r: 0.75, stroke: TOKENS.chalk, strokeWidth: 0.28 } },
  ];
}

export const COURT_LINE_STROKE = 'rgba(217, 211, 199, 0.78)';
export const COURT_LINE_WIDTH = 0.22;

export const FREQ_DOMAIN: [number, number, number] = [-0.1, 0, 0.1];
export const PPS_DOMAIN: [number, number, number] = [-0.25, 0, 0.25];

export function zoneColorScale(mode: CourtMode): (v: number) => string {
  const scale = d3
    .scaleLinear<string>()
    .domain(mode === 'freq' ? FREQ_DOMAIN : PPS_DOMAIN)
    .range([TOKENS.divNeg, TOKENS.zero, TOKENS.divPos])
    .clamp(true);
  // Always hex so the screen and the exported SVG carry byte-identical colours.
  return (v) => d3.color(scale(v))?.formatHex() ?? TOKENS.zero;
}

/** Fill for a zone: diverging colour, or the (token) court colour when no shots exist in either group. */
export function zoneFillColor(zone: ZoneSplitStat, mode: CourtMode, scale = zoneColorScale(mode)): string {
  if (!zoneHasData(zone)) return TOKENS.court;
  const v = mode === 'freq' ? zone.freqDelta : zone.ppsDelta;
  return v === null ? TOKENS.court : scale(v);
}

/** Share of the neutral `zero` token mixed into the diverging fill of a within-noise zone. */
export const MUTED_ZONE_MIX = 0.6;
/** Dotted outline that marks a within-noise zone on screen and in the export (a cue that is not colour). */
export const NOISE_OUTLINE_DASH = '0.35 0.35';

/**
 * Within-noise zones keep their sign but wash toward the neutral token: a solid, fully-opaque colour
 * (tested >= 3:1 on the court in design-tokens.test.ts) instead of an opacity fade (AGENTS rule 18).
 */
export function mutedZoneFill(fill: string): string {
  return d3.color(d3.interpolateRgb(fill, TOKENS.zero)(MUTED_ZONE_MIX))?.formatHex() ?? TOKENS.zero;
}

export interface ZoneLook {
  fill: string;
  noData: boolean;
  /** Has data but the shift is not significant for this mode: muted fill + dotted outline + "within noise" text. */
  withinNoise: boolean;
}

/** The ONE per-zone look decision, shared by the screen court and the broadcast export. */
export function zoneLook(zone: ZoneSplitStat, mode: CourtMode, scale = zoneColorScale(mode)): ZoneLook {
  if (!zoneHasData(zone)) return { fill: TOKENS.court, noData: true, withinNoise: false };
  const base = zoneFillColor(zone, mode, scale);
  const significant = mode === 'freq' ? zone.freqSignificant : zone.ppsSignificant;
  return significant
    ? { fill: base, noData: false, withinNoise: false }
    : { fill: mutedZoneFill(base), noData: false, withinNoise: true };
}

/** Where a zone's numeric label sits, in already-flipped (upright text) SVG coordinates. */
export function zoneLabelAnchor(zone: Pick<ZoneSplitStat, 'zoneId' | 'cx' | 'cy'>): { x: number; y: number } {
  const sy = (y: number) => COURT_HEIGHT - y;
  const ly =
    zone.zoneId === 'paint' ? sy(zone.cy) - 2.4 : sy(zone.cy) + (zone.zoneId === 'atb_3' ? 0 : 0.4);
  return { x: zone.cx, y: zone.zoneId === 'rim' ? sy(2.8) : ly };
}

export function formatZoneValue(zone: ZoneSplitStat, mode: CourtMode): string {
  return mode === 'freq' ? formatPp(zone.freqDelta) : formatSignedNumber(zone.ppsDelta);
}

export function kebab(attr: string): string {
  return attr.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}
