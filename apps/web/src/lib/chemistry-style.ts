import * as d3 from 'd3';
import { blend } from './contrast';
import { edgeView } from './chemistry-view';
import { TOKENS } from './design-tokens';

/**
 * Diverging colour for an edge's NetRtg change vs the team without the pair (shared zero token at the
 * centre). The domain only scales hue; it never decides whether an edge is emphasised.
 */
export const EDGE_DELTA_DOMAIN: [number, number, number] = [-8, 0, 8];

const divergingScale = d3
  .scaleLinear<string>()
  .domain(EDGE_DELTA_DOMAIN)
  .range([TOKENS.divNeg, TOKENS.zero, TOKENS.divPos])
  .clamp(true);

export interface EdgeStyle {
  color: string;
  width: number;
  /** 0 (few shared possessions) .. 1 (the most shared possessions on this graph). */
  weight: number;
  /** Muted edges (low sample / within noise / no data) carry no valence hue and are dashed, never faded. */
  muted: boolean;
  dash: string | undefined;
}

/** Dash pattern of a muted edge (a shape cue that survives greyscale, unlike a hue shift). */
export const MUTED_EDGE_DASH = '5 4';

/**
 * Edges are faded by shared possessions through HUE (mixing toward the neutral zero token), never by
 * alpha, so even the faintest edge keeps >= 3:1 contrast against the canvas.
 */
export function edgeStyle(
  edge: {
    sharedPossessions: number;
    netRtgDelta: number | null;
    netRtgDeltaSE?: number | null;
    isSubjectEdge: boolean;
    lowSample?: boolean;
    distinguishable?: boolean | undefined;
    uncalibrated?: boolean | undefined;
  },
  maxPossessions: number,
): EdgeStyle {
  const weight = Math.max(0, Math.min(1, edge.sharedPossessions / Math.max(1, maxPossessions)));
  const width = 1.6 + weight * 8.4;
  const view = edgeView({
    netRtgDelta: edge.netRtgDelta,
    netRtgDeltaSE: edge.netRtgDeltaSE ?? null,
    lowSample: edge.lowSample ?? false,
    distinguishable: edge.distinguishable,
    uncalibrated: edge.uncalibrated,
  });
  // Rule 15: emphasis is gated on a sample floor / significance, not on a fixed magnitude cutoff. A muted
  // edge keeps its width (shared possessions) but loses the diverging hue and is dashed.
  if (view.muted) return { color: TOKENS.zero, width, weight, muted: true, dash: MUTED_EDGE_DASH };
  const base = divergingScale(edge.netRtgDelta ?? 0);
  const strength = edge.isSubjectEdge ? 0.55 + 0.45 * weight : 0.25 + 0.5 * weight;
  return {
    color: toHex(blend(rgbStringToHex(base), strength, TOKENS.zero)),
    width,
    weight,
    muted: false,
    dash: undefined,
  };
}

function toHex(h: string): string {
  return h;
}

function rgbStringToHex(color: string): string {
  const c = d3.color(color);
  if (!c) return TOKENS.zero;
  const rgb = c.rgb();
  const h = (v: number) => Math.round(v).toString(16).padStart(2, '0');
  return `#${h(rgb.r)}${h(rgb.g)}${h(rgb.b)}`;
}

/** Representative sample widths for the pair-n legend. */
export function pairLegendSamples(maxPossessions: number): Array<{ possessions: number; width: number }> {
  const max = Math.max(1, maxPossessions);
  return [0.15, 0.5, 1].map((f) => ({
    possessions: Math.round(max * f),
    width: 1.6 + f * 8.4,
  }));
}
