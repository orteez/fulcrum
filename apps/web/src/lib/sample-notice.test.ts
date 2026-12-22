import { describe, expect, it } from 'vitest';
import { pairSampleNotices, resultSampleNotices, sampleNotices } from './sample-notice';

describe('sampleNotices', () => {
  it('names the cohort, its possession count, the tier and the minimum', () => {
    const [n] = sampleNotices([{ label: 'w/ Murray', possessions: 84, reliability: 'noisy' }], 100);
    expect(n?.kind).toBe('low');
    expect(n?.text).toContain('"w/ Murray" has only 84 possessions');
    expect(n?.text).toContain('noisy (low reliability)');
    expect(n?.text).toContain('below your 100-possession minimum');
  });

  it('gives zero-possession cohorts an explicit empty state', () => {
    const [n] = sampleNotices([{ label: 'w/o Jokic', possessions: 0 }], 100);
    expect(n?.kind).toBe('empty');
    expect(n?.text).toContain('No possessions match "w/o Jokic"');
  });

  it('is silent for healthy cohorts and flags noisy tier even above the minimum', () => {
    expect(sampleNotices([{ label: 'Jokic ON', possessions: 900, reliability: 'high' }], 100)).toEqual([]);
    expect(sampleNotices([{ label: 'x', possessions: 110, reliability: 'noisy' }], 100)[0]?.text).not.toContain('below your');
  });

  it('derives the tier from possessions when not provided', () => {
    expect(sampleNotices([{ label: 'x', possessions: 50 }], 0)[0]?.tier).toBe('noisy');
  });

  it('summarises the weakest chemistry pairs, capped', () => {
    const notices = pairSampleNotices(
      [
        { label: 'Jokic + Murray', possessions: 900 },
        { label: 'Jokic + Gordon', possessions: 40 },
        { label: 'Jokic + MPJ', possessions: 70 },
        { label: 'Jokic + KCP', possessions: 10 },
        { label: 'Jokic + Brown', possessions: 20 },
      ],
      100,
      2,
    );
    expect(notices.map((n) => n.subject)).toEqual(['Jokic + KCP', 'Jokic + Brown']);
  });
});

describe('resultSampleNotices', () => {
  const base = {
    cohortA: { label: 'w/ Murray', possessions: 440, reliability: 'high' as const },
    cohortB: { label: 'w/o Murray', possessions: 90, reliability: 'noisy' as const },
    ast: { minPossessions: 100 },
    lowSampleWarning: true,
  };

  it('names the offending cohort from the result', () => {
    const notices = resultSampleNotices(base);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.subject).toBe('w/o Murray');
  });

  it('never emits an anonymous banner when the engine flags low sample', () => {
    const notices = resultSampleNotices({
      ...base,
      cohortB: { label: 'w/o Murray', possessions: 400, reliability: 'high' },
    });
    expect(notices[0]?.subject).toBe('w/o Murray');
    expect(notices[0]?.text).toContain('possessions');
  });

  it('is empty for healthy cohorts without the engine flag', () => {
    expect(
      resultSampleNotices({ ...base, cohortB: { label: 'x', possessions: 400, reliability: 'high' }, lowSampleWarning: false }),
    ).toEqual([]);
  });
});
