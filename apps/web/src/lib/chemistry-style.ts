import * as d3 from 'd3';
import { blend } from './contrast';
import { TOKENS } from './design-tokens';

/** Diverging colour for an edge's NetRtg change vs team baseline (shared zero token at the centre). */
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
}

/**
 * Edges are faded by shared possessions through HUE (mixing toward the neutral zero token), never by
 * alpha, so even the faintest edge keeps >= 3:1 contrast against the canvas.
 */
export function edgeStyle(
  edge: { sharedPossessions: number; netRtgDelta: number | null; isSubjectEdge: boolean },
  maxPossessions: number,
): EdgeStyle {
  const weight = Math.max(0, Math.min(1, edge.sharedPossessions / Math.max(1, maxPossessions)));
  const base = divergingScale(edge.netRtgDelta ?? 0);
  const strength = edge.isSubjectEdge ? 0.55 + 0.45 * weight : 0.25 + 0.5 * weight;
  return {
    color: toHex(blend(rgbStringToHex(base), strength, TOKENS.zero)),
    width: 1.6 + weight * 8.4,
    weight,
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
