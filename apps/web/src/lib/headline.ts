import type { QueryResult } from '@fulcrum/core';
import { UNCALIBRATED_REASON } from '@fulcrum/core';
import { emptyCohortLabels, netRtgVerdict, type NoiseVerdict } from './delta-display';
import { formatPp, formatSignedNumber, topChangedZone } from './zone-shift';

export type { NoiseVerdict };

export interface Headline {
  /** One plain-language sentence summarising the finding, derived from result data only. */
  text: string;
  noise: NoiseVerdict;
  topZoneId: string | null;
}

/**
 * Auto-generated finding, e.g.
 * `w/ Murray vs w/o Murray: Rim share +9.0 pp, NetRtg +4.2 (within noise)`.
 * Uses only values already present in the result; never invents statistics.
 */
export function buildHeadline(result: QueryResult): Headline {
  const { cohortA, cohortB, deltas, deltaCourt } = result;

  const emptyLabels = emptyCohortLabels(result, 'netRtg');
  if (emptyLabels.length > 0) {
    return {
      text: `No possessions match "${emptyLabels[0]}" with these filters, so there is nothing to compare. Loosen a filter or pick another teammate.`,
      noise: 'no_data',
      topZoneId: null,
    };
  }

  const top = topChangedZone(deltaCourt.zones);
  const shotPart = top ? `${top.shortLabel} share ${formatPp(top.freqDelta)}, ` : '';

  // Same BH-adjusted decision as the card (deltaHalos.netRtg.distinguishable) + result.reliability.
  const noise = netRtgVerdict(result);
  const verdict =
    noise === 'uncalibrated'
      ? UNCALIBRATED_REASON
      : noise === 'low_sample'
      ? 'low sample, treat as noise'
      : noise === 'beyond_noise'
        ? 'beyond noise'
        : 'within noise';

  return {
    text: `${cohortA.label} vs ${cohortB.label}: ${shotPart}NetRtg ${formatSignedNumber(deltas.netRtg, 1)} (${verdict})`,
    noise,
    topZoneId: top?.zoneId ?? null,
  };
}
