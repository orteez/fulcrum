import { describe, expect, it } from 'vitest';
import { makeQueryResult } from '../test/fixtures';
import { bandWording, cohortHasData, deltaView, emptyCohortLabels, netRtgVerdict } from './delta-display';

describe('deltaView: one muted/no-data decision for screen and export', () => {
  it('colours a distinguishable delta by valence and mutes a within-noise one (never hides it)', () => {
    const r = makeQueryResult();
    r.deltaHalos = {
      ...r.deltaHalos,
      offRtg: { ...r.deltaHalos.offRtg, distinguishable: true },
      pace: { ...r.deltaHalos.pace, distinguishable: false },
    };
    const off = deltaView(r, 'offRtg');
    expect(off).toMatchObject({ state: 'distinguishable', muted: false });
    expect(off.tone).toBe(r.deltas.offRtg > 0 ? 'pos' : 'neg');
    expect(off.interval?.halfWidth).toBeGreaterThan(0);

    const pace = deltaView(r, 'pace');
    expect(pace).toMatchObject({ state: 'within_noise', muted: true, tone: 'neutral' });
    expect(pace.delta).toBe(r.deltas.pace); // still displayed
    expect(pace.interval).not.toBeNull();
  });

  it('a cohort with zero possessions yields n/a: null delta, neutral tone, dash glyph, no interval', () => {
    const r = makeQueryResult();
    r.cohortB = { ...r.cohortB, possessions: 0 };
    for (const id of ['netRtg', 'offRtg', 'defRtg', 'pace', 'tsPct', 'efgPct', 'threeFreq', 'rimFreq']) {
      expect(deltaView(r, id), id).toMatchObject({ state: 'no_data', delta: null, tone: 'neutral', glyph: '–', muted: true, interval: null });
    }
    expect(emptyCohortLabels(r, 'netRtg')).toEqual([r.cohortB.label]);
  });

  it('defensive possessions gate only the defence-dependent ratings; shot attempts gate shot metrics', () => {
    const r = makeQueryResult();
    r.cohortA = { ...r.cohortA, defPossessions: 0 };
    expect(cohortHasData(r, 'a', 'offRtg')).toBe(true);
    expect(deltaView(r, 'offRtg').state).not.toBe('no_data');
    expect(deltaView(r, 'defRtg').state).toBe('no_data');
    expect(deltaView(r, 'netRtg').state).toBe('no_data');

    const shots = makeQueryResult();
    shots.rawTotals = {
      ...shots.rawTotals,
      cohortB: { ...shots.rawTotals.cohortB, off: { ...shots.rawTotals.cohortB.off, fga: 0 } },
    };
    expect(deltaView(shots, 'tsPct').state).toBe('no_data');
    expect(deltaView(shots, 'rimFreq').state).toBe('no_data');
    expect(deltaView(shots, 'offRtg').state).not.toBe('no_data');
  });

  it('metrics without an interval (expected / custom) are plain valence-toned, not muted', () => {
    const r = makeQueryResult();
    const v = deltaView(r, 'xNetRtg');
    expect(v.state).toBe('unmeasured');
    expect(v.muted).toBe(false);
  });
});

describe('netRtgVerdict', () => {
  it('follows deltaHalos.netRtg.distinguishable, reliability and emptiness', () => {
    const r = makeQueryResult();
    r.cohortA = { ...r.cohortA, reliability: 'high' };
    r.cohortB = { ...r.cohortB, reliability: 'high' };
    r.reliability = 'high';
    r.lowSampleWarning = false;
    r.deltaHalos = { ...r.deltaHalos, netRtg: { ...r.deltaHalos.netRtg, distinguishable: true } };
    expect(netRtgVerdict(r)).toBe('beyond_noise');
    r.deltaHalos = { ...r.deltaHalos, netRtg: { ...r.deltaHalos.netRtg, distinguishable: false } };
    expect(netRtgVerdict(r)).toBe('within_noise');
    r.reliability = 'noisy';
    expect(netRtgVerdict(r)).toBe('low_sample');
    r.cohortA = { ...r.cohortA, possessions: 0 };
    expect(netRtgVerdict(r)).toBe('no_data');
  });
});

describe('bandWording: driven by the SE method carried in the data', () => {
  it('never says "assumed-variance" for game-clustered or stint-ratio intervals', () => {
    const r = makeQueryResult();
    const ids = ['netRtg', 'offRtg', 'defRtg'];
    for (const id of ids) {
      r.cohortA.halos[id] = { ...r.cohortA.halos[id]!, seMethod: 'game_cluster' };
      r.cohortB.halos[id] = { ...r.cohortB.halos[id]!, seMethod: 'game_cluster' };
      (r.deltaHalos as unknown as Record<string, { seMethod: string }>)[id] = { ...(r.deltaHalos as never as Record<string, { seMethod: string }>)[id]!, seMethod: 'game_cluster' };
    }
    expect(bandWording(r, ids)).toBe('game-clustered 95% bands');
    r.cohortA.halos['tsPct'] = { ...r.cohortA.halos['tsPct']!, seMethod: 'stint_ratio' };
    r.cohortB.halos['tsPct'] = { ...r.cohortB.halos['tsPct']!, seMethod: 'binomial' };
    expect(bandWording(r, [...ids, 'tsPct'])).toBe('game-clustered, stint-level ratio and Wilson 95% bands');
  });

  it('names the assumed-variance fallback only when that is what the data says', () => {
    const r = makeQueryResult();
    for (const id of ['netRtg']) {
      r.cohortA.halos[id] = { ...r.cohortA.halos[id]!, seMethod: 'constant_sigma' };
      r.cohortB.halos[id] = { ...r.cohortB.halos[id]!, seMethod: 'constant_sigma' };
      (r.deltaHalos as never as Record<string, { seMethod: string }>)[id]!.seMethod = 'constant_sigma';
    }
    expect(bandWording(r, ['netRtg'])).toBe('assumed-variance 95% bands');
  });
});
