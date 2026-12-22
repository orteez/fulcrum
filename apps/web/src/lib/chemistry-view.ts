import { UNCALIBRATED_REASON, type ChemistryEdge, type ChemistryNode } from '@fulcrum/core';
import { deltaTone, type DeltaTone } from './metric-valence';

/**
 * One decision for how a chemistry pair is displayed, shared by the graph edge, the hover/focus detail
 * line, the sidebar rows and the pair table so they can never disagree (AGENTS rules 15-16).
 *
 *  - `no_data`        the on/off delta is `null` (no defensive possessions on one side): "n/a", neutral, no arrow;
 *  - `low_sample`     fewer shared possessions than the engine floor: kept and shown, but muted;
 *  - `uncalibrated`   the pair's sigma was not measured on this dataset: shown muted, never judged;
 *  - `within_noise`   the data carries `distinguishable === false` (optional; absent => not judged);
 *  - `distinguishable` coloured by sign.
 */
export type EdgeState = 'no_data' | 'low_sample' | 'uncalibrated' | 'within_noise' | 'distinguishable';

export interface EdgeView {
  state: EdgeState;
  delta: number | null;
  tone: DeltaTone;
  glyph: '▲' | '▼' | '–';
  /** 95% half-width of the delta (1.96 x SE) when the SE exists. */
  halfWidth: number | null;
  muted: boolean;
  /** Visible text that explains the muting; empty when the edge is emphasised. */
  note: string;
}

type EdgeInput = Pick<ChemistryEdge, 'netRtgDelta' | 'netRtgDeltaSE' | 'lowSample'> & {
  /** Added by core's inference pass; used only when present. */
  distinguishable?: boolean | undefined;
  uncalibrated?: boolean | undefined;
};

export function edgeView(edge: EdgeInput): EdgeView {
  const delta = edge.netRtgDelta;
  const halfWidth = edge.netRtgDeltaSE !== null && Number.isFinite(edge.netRtgDeltaSE) ? 1.96 * edge.netRtgDeltaSE : null;
  if (delta === null || !Number.isFinite(delta)) {
    return { state: 'no_data', delta: null, tone: 'neutral', glyph: '–', halfWidth: null, muted: true, note: 'n/a, no data' };
  }
  const glyph: EdgeView['glyph'] = delta > 0 ? '▲' : delta < 0 ? '▼' : '–';
  if (edge.lowSample) {
    return { state: 'low_sample', delta, tone: 'neutral', glyph, halfWidth, muted: true, note: 'low sample' };
  }
  if (edge.uncalibrated) {
    return { state: 'uncalibrated', delta, tone: 'neutral', glyph, halfWidth, muted: true, note: UNCALIBRATED_REASON };
  }
  if (edge.distinguishable === false) {
    return { state: 'within_noise', delta, tone: 'neutral', glyph, halfWidth, muted: true, note: 'within noise' };
  }
  return { state: 'distinguishable', delta, tone: deltaTone('netRtg', delta), glyph, halfWidth, muted: false, note: '' };
}

export const signed = (v: number | null, digits = 1): string =>
  v === null ? 'n/a' : `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(digits)}`;

/** `+3.2 ±4.1 (low sample)` / `n/a, no data`: the same string in the sidebar, table and detail line. */
export function edgeDeltaText(view: EdgeView): string {
  if (view.delta === null) return 'n/a';
  const interval = view.halfWidth !== null ? ` ±${view.halfWidth.toFixed(1)}` : '';
  return `${signed(view.delta)}${interval}${view.note ? ` (${view.note})` : ''}`;
}

/** Absolute on-court NetRtg of a node: `null` when the player has no possessions behind it. */
export function nodeNetRtgText(node: Pick<ChemistryNode, 'possessions' | 'netRtg'>): string {
  if (!(node.possessions > 0) || node.netRtg === null) return 'n/a';
  return signed(node.netRtg);
}
