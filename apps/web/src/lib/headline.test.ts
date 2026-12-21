import { describe, expect, it } from 'vitest';
import { makeQueryResult } from '../test/fixtures';
import { buildHeadline } from './headline';

describe('buildHeadline', () => {
  it('summarises the top shot-diet shift and NetRtg delta from result data only', () => {
    const result = makeQueryResult();
    const h = buildHeadline(result);
    expect(h.text.startsWith(`${result.cohortA.label} vs ${result.cohortB.label}: `)).toBe(true);
    expect(h.text).toContain('Rim share +');
    expect(h.text).toContain(' pp');
    expect(h.text).toContain(`NetRtg ${result.deltas.netRtg >= 0 ? '+' : '−'}${Math.abs(result.deltas.netRtg).toFixed(1)}`);
    expect(h.topZoneId).toBe('rim');
  });

  it('says "within noise" when the NetRtg intervals overlap and "beyond noise" when they do not', () => {
    const result = makeQueryResult();
    const halo = result.cohortA.halos['netRtg']!;
    result.cohortA = { ...result.cohortA, reliability: 'high', halos: { ...result.cohortA.halos, netRtg: { ...halo, ciLow: 0, ciHigh: 10 } } };
    result.cohortB = { ...result.cohortB, reliability: 'high', halos: { ...result.cohortB.halos, netRtg: { ...result.cohortB.halos['netRtg']!, ciLow: 5, ciHigh: 12 } } };
    result.lowSampleWarning = false;
    expect(buildHeadline(result)).toMatchObject({ noise: 'within_noise' });
    expect(buildHeadline(result).text).toContain('(within noise)');

    result.cohortB = { ...result.cohortB, halos: { ...result.cohortB.halos, netRtg: { ...result.cohortB.halos['netRtg']!, ciLow: 20, ciHigh: 30 } } };
    expect(buildHeadline(result)).toMatchObject({ noise: 'beyond_noise' });
  });

  it('flags low-sample cohorts instead of implying a finding', () => {
    const result = makeQueryResult();
    result.cohortA = { ...result.cohortA, reliability: 'noisy' };
    const h = buildHeadline(result);
    expect(h.noise).toBe('low_sample');
    expect(h.text).toContain('low sample');
  });

  it('explains empty cohorts explicitly', () => {
    const result = makeQueryResult();
    result.cohortA = { ...result.cohortA, possessions: 0 };
    const h = buildHeadline(result);
    expect(h.noise).toBe('no_data');
    expect(h.text).toContain(`No possessions match "${result.cohortA.label}"`);
    expect(h.topZoneId).toBeNull();
  });
});
