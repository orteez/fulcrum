import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { InferenceBasis, QueryResult } from '@fulcrum/core';
import { buildBroadcastCardSvg } from './BroadcastExport';
import { LuckSplitCard } from './LuckSplitCard';
import { edgeView } from '../lib/chemistry-view';
import { deltaView } from '../lib/delta-display';
import { buildHeadline } from '../lib/headline';
import { makeQueryResult } from '../test/fixtures';

const basis: InferenceBasis = {
  calibration: 'uncalibrated',
  calibrationNote: 'Not calibrated.',
  shotModel: { name: 'league-zone-prior', basis: 'league_average' },
};

function uncalibrated(): QueryResult {
  const result = makeQueryResult({ onOff: true });
  result.inferenceBasis = basis;
  for (const id of ['netRtg', 'offRtg', 'defRtg'] as const) {
    result.deltaHalos[id] = { ...result.deltaHalos[id], uncalibrated: true, distinguishable: false, seMethod: 'constant_sigma' };
  }
  return result;
}

describe('uncalibrated, league-average-model results on screen and export (ADR-0019 Amendment B)', () => {
  it('mutes the delta but keeps number and interval, with a text reason', () => {
    const view = deltaView(uncalibrated(), 'netRtg');
    expect(view).toMatchObject({ state: 'uncalibrated', muted: true, tone: 'neutral' });
    expect(view.delta).not.toBeNull();
    expect(view.interval!.halfWidth).toBeGreaterThan(0);
    expect(buildHeadline(uncalibrated())).toMatchObject({ noise: 'uncalibrated' });
    const edge = edgeView({ netRtgDelta: 4, netRtgDeltaSE: 2, lowSample: false, distinguishable: false, uncalibrated: true });
    expect(edge).toMatchObject({ state: 'uncalibrated', muted: true, note: 'uncalibrated, not tested' });
  });

  it('never calls it luck', () => {
    const html = renderToStaticMarkup(<LuckSplitCard result={uncalibrated()} />);
    expect(html).toContain('uncalibrated, not tested');
    expect(html).toContain('Expected-Points Split Card');
    expect(html).toContain('shooting above league expectation');
    expect(html).not.toMatch(/Luck-Adjusted|shooting-luck|>luck /);
    const svg = buildBroadcastCardSvg(uncalibrated(), 'ingested');
    expect(svg).toContain('Verdict: not tested.');
    expect(svg).toContain('shooting above league expectation, not luck');
    expect(svg).not.toContain('Luck (A)');
  });

  it('leaves synthetic wording alone', () => {
    const svg = buildBroadcastCardSvg(makeQueryResult(), 'synthetic');
    expect(svg).toContain('Luck (A)');
    expect(svg).not.toContain('data-role="basis-note"');
  });
});
