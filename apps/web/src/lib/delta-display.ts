import type { CohortMetrics, DeltaInference, QueryResult, SeMethod } from '@fulcrum/core';
import { deltaTone, directionGlyph, type DeltaTone } from './metric-valence';

/**
 * ONE decision, shared by the screen (LuckSplitCard, headline, KPIs) and the broadcast export, about how
 * an A-minus-B delta is displayed (ADR-0019, AGENTS rules 15-16):
 *  - `no_data`        a cohort has no possessions / shot attempts behind the metric: shown as "n/a", never as 0;
 *  - `uncalibrated`   the SE is a constant not measured on this dataset: number and interval shown muted, never
 *                     judged (ADR-0019 Amendment B);
 *  - `within_noise`   BH-adjusted interval does not exclude zero (`deltaHalos[x].distinguishable === false`): muted, never hidden;
 *  - `distinguishable` the only "real difference" flag: coloured by valence;
 *  - `unmeasured`     no interval exists for this metric (custom / expected metrics): plain valence tone.
 */
export type DeltaState = 'no_data' | 'uncalibrated' | 'within_noise' | 'distinguishable' | 'unmeasured';

export interface DeltaIntervalView {
  halfWidth: number;
  ciLow: number;
  ciHigh: number;
  se: number;
  z: number;
  pAdj: number;
  seMethod: SeMethod;
}

export interface DeltaView {
  metricId: string;
  state: DeltaState;
  /** `null` when the delta is not defined (a cohort is empty). */
  delta: number | null;
  /** Neutral whenever the delta is muted or undefined. */
  tone: DeltaTone;
  glyph: '▲' | '▼' | '–';
  /** True for `no_data`, `uncalibrated` and `within_noise`: skip tone, glyph emphasis and the interval claim. */
  muted: boolean;
  interval: DeltaIntervalView | null;
}

type Side = 'a' | 'b';

const SHOT_METRICS = new Set(['tsPct', 'efgPct', 'threeFreq', 'rimFreq']);
const DEF_METRICS = new Set(['defRtg', 'xDefRtg']);
const NET_METRICS = new Set(['netRtg', 'xNetRtg']);

/** Whether a cohort has anything behind `metricId` (possessions, defensive possessions or shot attempts). */
export function cohortHasData(result: QueryResult, side: Side, metricId: string): boolean {
  const cohort: CohortMetrics = side === 'a' ? result.cohortA : result.cohortB;
  const raw = side === 'a' ? result.rawTotals?.cohortA : result.rawTotals?.cohortB;
  if (!(cohort.possessions > 0)) return false;
  if (DEF_METRICS.has(metricId) || NET_METRICS.has(metricId)) {
    if (!(cohort.defPossessions > 0)) return false;
  }
  if (SHOT_METRICS.has(metricId) && raw && !(raw.off.fga > 0)) return false;
  return true;
}

/** Labels of the cohorts that have no data behind `metricId` (for "n/a (no possessions in X)" text). */
export function emptyCohortLabels(result: QueryResult, metricId: string): string[] {
  const out: string[] = [];
  if (!cohortHasData(result, 'a', metricId)) out.push(result.cohortA.label);
  if (!cohortHasData(result, 'b', metricId)) out.push(result.cohortB.label);
  return out;
}

function intervalView(di: DeltaInference): DeltaIntervalView {
  return {
    halfWidth: (di.ciHigh - di.ciLow) / 2,
    ciLow: di.ciLow,
    ciHigh: di.ciHigh,
    se: di.se,
    z: di.z,
    pAdj: di.pAdj,
    seMethod: di.seMethod,
  };
}

export function deltaView(result: QueryResult, metricId: string): DeltaView {
  const empty = emptyCohortLabels(result, metricId).length > 0;
  const raw = (result.deltas as unknown as Record<string, number | undefined>)[metricId];
  if (empty || raw === undefined || !Number.isFinite(raw)) {
    return { metricId, state: 'no_data', delta: null, tone: 'neutral', glyph: '–', muted: true, interval: null };
  }
  const di = (result.deltaHalos as unknown as Record<string, DeltaInference | undefined>)[metricId];
  if (!di) {
    return {
      metricId,
      state: 'unmeasured',
      delta: raw,
      tone: deltaTone(metricId, raw),
      glyph: directionGlyph(raw),
      muted: false,
      interval: null,
    };
  }
  const interval = intervalView(di);
  if (di.uncalibrated) {
    return { metricId, state: 'uncalibrated', delta: raw, tone: 'neutral', glyph: directionGlyph(raw), muted: true, interval };
  }
  if (!di.distinguishable) {
    return { metricId, state: 'within_noise', delta: raw, tone: 'neutral', glyph: directionGlyph(raw), muted: true, interval };
  }
  return {
    metricId,
    state: 'distinguishable',
    delta: raw,
    tone: deltaTone(metricId, raw),
    glyph: directionGlyph(raw),
    muted: false,
    interval,
  };
}

export const DELTA_NA = 'n/a';

// ---------------------------------------------------------------------------------------------
// Interval wording is driven by how the interval was actually computed (ADR-0019), not hard-coded.
// ---------------------------------------------------------------------------------------------

const SE_LABEL: Record<SeMethod, string> = {
  game_cluster: 'game-clustered',
  stint_ratio: 'stint-level ratio',
  binomial: 'Wilson',
  constant_sigma: 'assumed-variance',
};

export function seMethodLabel(method: SeMethod, uncalibrated = false): string {
  return uncalibrated && method === 'constant_sigma' ? `uncalibrated ${SE_LABEL[method]}` : SE_LABEL[method];
}

/**
 * e.g. "game-clustered and Wilson" - the unique interval methods behind the metrics a view displays.
 * Falls back to the delta intervals when the cohort halos carry none.
 */
export function intervalMethodsLabel(result: QueryResult, metricIds: readonly string[]): string {
  const methods = new Set<SeMethod>();
  for (const id of metricIds) {
    for (const halo of [result.cohortA.halos[id], result.cohortB.halos[id]]) {
      if (halo?.seMethod) methods.add(halo.seMethod);
    }
    const di = (result.deltaHalos as unknown as Record<string, DeltaInference | undefined>)[id];
    if (di?.seMethod) methods.add(di.seMethod);
  }
  const uncalibrated = result.inferenceBasis.calibration === 'uncalibrated';
  const labels = [...methods].map((m) => seMethodLabel(m, uncalibrated));
  if (labels.length === 0) return 'confidence';
  if (labels.length === 1) return labels[0]!;
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]!}`;
}

/** The single "(95% band)" noun phrase used in subtitles, legends and the export. */
export function bandWording(result: QueryResult, metricIds: readonly string[]): string {
  return `${intervalMethodsLabel(result, metricIds)} 95% bands`;
}

// ---------------------------------------------------------------------------------------------
// Headline verdict
// ---------------------------------------------------------------------------------------------

export type NoiseVerdict = 'within_noise' | 'beyond_noise' | 'low_sample' | 'no_data' | 'uncalibrated';

/**
 * The NetRtg verdict used by the headline and the export. It reads the same BH-adjusted
 * `deltaHalos.netRtg.distinguishable` as the card (never an overlap of the two cohort bands, which is a
 * stricter and different test) plus `result.reliability` and the cohort tiers for the low-sample case.
 */
export function netRtgVerdict(result: QueryResult): NoiseVerdict {
  const view = deltaView(result, 'netRtg');
  if (view.state === 'no_data') return 'no_data';
  if (view.state === 'uncalibrated') return 'uncalibrated';
  const lowSample =
    result.reliability === 'noisy' ||
    result.cohortA.reliability === 'noisy' ||
    result.cohortB.reliability === 'noisy' ||
    result.lowSampleWarning;
  if (lowSample) return 'low_sample';
  return view.state === 'distinguishable' ? 'beyond_noise' : 'within_noise';
}
