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

  it('says "within noise" / "beyond noise" from deltaHalos.netRtg.distinguishable (the same flag as the card), not from cohort band overlap', () => {
    const result = makeQueryResult();
    result.cohortA = { ...result.cohortA, reliability: 'high' };
    result.cohortB = { ...result.cohortB, reliability: 'high' };
    result.reliability = 'high';
    result.lowSampleWarning = false;
    // Cohort bands that do NOT overlap must not by themselves produce "beyond noise".
    const haloA = result.cohortA.halos['netRtg']!;
    const haloB = result.cohortB.halos['netRtg']!;
    result.cohortA = { ...result.cohortA, halos: { ...result.cohortA.halos, netRtg: { ...haloA, ciLow: 0, ciHigh: 1 } } };
    result.cohortB = { ...result.cohortB, halos: { ...result.cohortB.halos, netRtg: { ...haloB, ciLow: 20, ciHigh: 30 } } };

    result.deltaHalos = { ...result.deltaHalos, netRtg: { ...result.deltaHalos.netRtg, distinguishable: false } };
    expect(buildHeadline(result)).toMatchObject({ noise: 'within_noise' });
    expect(buildHeadline(result).text).toContain('(within noise)');

    // Overlapping bands must not hide a BH-distinguishable delta either.
    result.cohortB = { ...result.cohortB, halos: { ...result.cohortB.halos, netRtg: { ...haloB, ciLow: 0, ciHigh: 1 } } };
    result.deltaHalos = { ...result.deltaHalos, netRtg: { ...result.deltaHalos.netRtg, distinguishable: true } };
    expect(buildHeadline(result)).toMatchObject({ noise: 'beyond_noise' });
    expect(buildHeadline(result).text).toContain('(beyond noise)');
  });

  it('treats result.reliability = noisy as a low sample even when both cohort tiers are fine', () => {
    const result = makeQueryResult();
    result.cohortA = { ...result.cohortA, reliability: 'high' };
    result.cohortB = { ...result.cohortB, reliability: 'high' };
    result.lowSampleWarning = false;
    result.reliability = 'noisy';
    expect(buildHeadline(result).noise).toBe('low_sample');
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

  it('never prints a NetRtg number for a cohort that has possessions but no defensive possessions', () => {
    const result = makeQueryResult();
    result.cohortB = { ...result.cohortB, defPossessions: 0 };
    const h = buildHeadline(result);
    expect(h.noise).toBe('no_data');
    expect(h.text).not.toContain('NetRtg +');
  });
});
