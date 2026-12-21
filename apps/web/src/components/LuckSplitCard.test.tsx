import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { makeQueryResult } from '../test/fixtures';
import { LuckSplitCard } from './LuckSplitCard';

const render = (result = makeQueryResult()) =>
  renderToStaticMarkup(<LuckSplitCard result={result} />);

describe('LuckSplitCard', () => {
  it('renders cohort labels, possessions and one halo row per metric', () => {
    const result = makeQueryResult();
    const html = render(result);
    expect(html).toContain('Luck-Adjusted Split Card');
    expect(html).toContain(result.cohortA.label);
    expect(html).toContain(result.cohortB.label);
    expect(html).toContain(`${result.cohortA.possessions.toLocaleString()} poss`);
    for (const label of ['NetRtg', 'OffRtg', 'DefRtg', 'TS%', 'eFG%', 'Pace', '3PAr', 'Rim%']) {
      expect(html).toContain(`>${label}<`);
    }
    expect(html.match(/class="halo-row"/g)).toHaveLength(8);
    expect(html).toContain(result.footnote);
    expect(html).toContain('2024-10-22 – 2025-04-13');
    expect(html).toContain('58 games');
  });

  it('colours hero deltas by sign (lower DefRtg is an improvement)', () => {
    const result = makeQueryResult();
    result.deltas = { ...result.deltas, netRtg: 6.2, offRtg: -1.4, defRtg: -4.8 };
    const html = render(result);
    expect(html).toContain('<div class="kpi-delta pos"><span class="dir" aria-hidden="true">▲</span>+6.2</div>');
    expect(html).toContain('<div class="kpi-delta neg"><span class="dir" aria-hidden="true">▼</span>-1.4</div>');
    expect(html).toContain('<div class="kpi-delta pos"><span class="dir" aria-hidden="true">▼</span>-4.8</div>');
  });

  it('names the low-sample cohort, its possessions and reliability tier', () => {
    const result = makeQueryResult();
    expect(render(result)).not.toContain('Small sample:');
    result.cohortA = { ...result.cohortA, possessions: 84, reliability: 'noisy' };
    result.lowSampleWarning = true;
    const html = render(result);
    expect(html).toContain('Small sample:');
    expect(html).toContain(`&quot;${result.cohortA.label}&quot; has only 84 possessions`);
    expect(html).toContain('noisy (low reliability)');
    expect(html).toContain(`below your ${result.ast.minPossessions}-possession minimum`);
  });

  it('gives zero-possession cohorts an explicit empty state', () => {
    const result = makeQueryResult();
    result.cohortB = { ...result.cohortB, possessions: 0 };
    const html = render(result);
    expect(html).toContain('No data:');
    expect(html).toContain(`No possessions match &quot;${result.cohortB.label}&quot;`);
  });

  it('uses real cohort labels, never the Cohort A/B jargon', () => {
    const html = render();
    expect(html).not.toMatch(/Cohort [AB]/);
    expect(html).toContain('assumed-variance 95% band');
  });

  it('never valence-colours neutral style metrics (Pace, 3PAr, Rim%)', () => {
    const result = makeQueryResult();
    result.deltas = { ...result.deltas, pace: 6, threeFreq: -0.05, rimFreq: 0.09, tsPct: 0.03 };
    // ADR-0019: a delta inside the noise is muted to neutral, so mark TS% as distinguishable here.
    result.deltaHalos = { ...result.deltaHalos, tsPct: { ...result.deltaHalos.tsPct, distinguishable: true } };
    const html = render(result);
    const row = (label: string) => html.split('class="halo-row"').find((r) => r.includes(`>${label}<`)) ?? '';
    for (const label of ['Pace', '3PAr', 'Rim%']) {
      expect(row(label), label).toContain('tone-neutral');
      expect(row(label), label).not.toContain('tone-pos');
      expect(row(label), label).not.toContain('tone-neg');
    }
    expect(row('TS%')).toContain('tone-pos');
  });

  it('renders halo tracks as uniform-scale HTML (no preserveAspectRatio=none) with min/max ticks', () => {
    const html = render();
    expect(html).not.toContain('preserveAspectRatio="none"');
    expect(html).toContain('class="halo-axis"');
    expect(html).toContain('<span>-26</span>');
    expect(html).toContain('<span>26</span>');
  });

  it('marks clipped confidence bands with an arrowhead', () => {
    const result = makeQueryResult();
    const halo = result.cohortA.halos['netRtg']!;
    result.cohortA = {
      ...result.cohortA,
      halos: { ...result.cohortA.halos, netRtg: { ...halo, actual: 20, ciLow: 10, ciHigh: 60 } },
    };
    expect(render(result)).toContain('halo-clip right');
  });

  it('escapes hostile cohort labels and footnotes (React text escaping)', () => {
    const hostile = '<img src=x onerror=alert(1)> & "q"';
    const result = makeQueryResult({ label: hostile, footnote: hostile });
    const html = render(result);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;');
  });

  it('renders custom metrics with delta fallback to a - b', () => {
    const result = makeQueryResult();
    result.ast = {
      ...result.ast,
      customMetrics: [{ id: 'spacing', label: 'Spacing', expression: '3PAr * 2', format: 'number' }],
    };
    result.cohortA = { ...result.cohortA, customMetrics: { spacing: 0.9 } };
    result.cohortB = { ...result.cohortB, customMetrics: { spacing: 0.6 } };
    const html = render(result);
    expect(html).toContain('Spacing');
    expect(html).toContain('+0.30');
    expect(html).toContain('0.90 / 0.60');
  });
});
