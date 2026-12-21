import type { QueryResult } from '@fulcrum/core';
import { formatPp, formatSignedNumber, topChangedZone } from './zone-shift';

export type NoiseVerdict = 'within_noise' | 'beyond_noise' | 'low_sample' | 'no_data';

export interface Headline {
  /** One plain-language sentence summarising the finding, derived from result data only. */
  text: string;
  noise: NoiseVerdict;
  topZoneId: string | null;
}

function intervalsOverlap(a: { ciLow: number; ciHigh: number } | undefined, b: { ciLow: number; ciHigh: number } | undefined): boolean | null {
  if (!a || !b) return null;
  return a.ciLow <= b.ciHigh && b.ciLow <= a.ciHigh;
}

/**
 * Auto-generated finding, e.g.
 * `w/ Murray vs w/o Murray: Rim share +9.0 pp, NetRtg +4.2 (within noise)`.
 * Uses only values already present in the result; never invents statistics.
 */
export function buildHeadline(result: QueryResult): Headline {
  const { cohortA, cohortB, deltas, deltaCourt } = result;

  if (cohortA.possessions <= 0 || cohortB.possessions <= 0) {
    const empty = cohortA.possessions <= 0 ? cohortA.label : cohortB.label;
    return {
      text: `No possessions match "${empty}" with these filters, so there is nothing to compare. Loosen a filter or pick another teammate.`,
      noise: 'no_data',
      topZoneId: null,
    };
  }

  const top = topChangedZone(deltaCourt.zones);
  const shotPart = top ? `${top.shortLabel} share ${formatPp(top.freqDelta)}, ` : '';

  const lowSample = cohortA.reliability === 'noisy' || cohortB.reliability === 'noisy' || result.lowSampleWarning;
  const overlap = intervalsOverlap(cohortA.halos['netRtg'], cohortB.halos['netRtg']);
  let noise: NoiseVerdict;
  let verdict: string;
  if (lowSample) {
    noise = 'low_sample';
    verdict = 'low sample, treat as noise';
  } else if (overlap === false) {
    noise = 'beyond_noise';
    verdict = 'beyond noise';
  } else {
    noise = 'within_noise';
    verdict = 'within noise';
  }

  return {
    text: `${cohortA.label} vs ${cohortB.label}: ${shotPart}NetRtg ${formatSignedNumber(deltas.netRtg, 1)} (${verdict})`,
    noise,
    topZoneId: top?.zoneId ?? null,
  };
}
