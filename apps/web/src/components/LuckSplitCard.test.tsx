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
    expect(html).toContain('<div class="kpi-delta pos">+6.2</div>');
    expect(html).toContain('<div class="kpi-delta neg">-1.4</div>');
    expect(html).toContain('<div class="kpi-delta pos">-4.8</div>');
  });

  it('shows the low-sample warning only when flagged', () => {
    const result = makeQueryResult();
    expect(render(result)).not.toContain('Small sample alert');
    result.lowSampleWarning = true;
    expect(render(result)).toContain(`below your ${result.ast.minPossessions}-possession minimum`);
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
