import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { makeQueryResult } from '../test/fixtures';
import { LuckSplitCard } from './LuckSplitCard';
import { WowyDeltaCourt } from './WowyDeltaCourt';

describe('ADR-0019 rendering of the inference fields', () => {
  it('mutes non-distinguishable deltas as "within noise" and keeps distinguishable ones coloured', () => {
    const result = makeQueryResult();
    result.deltaHalos = {
      ...result.deltaHalos,
      pace: { ...result.deltaHalos.pace, distinguishable: false },
      offRtg: { ...result.deltaHalos.offRtg, distinguishable: true },
    };
    const html = renderToStaticMarkup(<LuckSplitCard result={result} />);
    expect(html).toContain('within noise');
    // Every row still renders (muted, not hidden).
    expect(html.match(/class="halo-row"/g)).toHaveLength(8);
    const rows = html.split('class="halo-row"').slice(1);
    const pace = rows.find((r) => r.includes('>Pace<'))!;
    const off = rows.find((r) => r.includes('>OffRtg<'))!;
    expect(pace).toContain('within noise');
    expect(pace).toContain('tone-neutral');
    // Muted by a dashed outline + the words "within noise" (never by opacity, AGENTS rule 18).
    expect(pace).toContain('noise-muted');
    expect(pace).not.toContain('opacity');
    expect(off).not.toContain('noise-muted');
    expect(off).not.toContain('within noise');
  });

  it('labels the Rim% scope from the result data and surfaces warnings', () => {
    const lineup = makeQueryResult();
    expect(renderToStaticMarkup(<LuckSplitCard result={lineup} />)).toContain('Style: subject rim share');
    const onOff = makeQueryResult({ onOff: true });
    expect(renderToStaticMarkup(<LuckSplitCard result={onOff} />)).toContain('Style: team rim share (ON/OFF)');
    onOff.warnings = ['Luck is biased under this filter: clutch selects on the score state'];
    const html = renderToStaticMarkup(<LuckSplitCard result={onOff} />);
    expect(html).toContain('Luck is biased under this filter');
  });

  it('renders no-data court zones neutral and dashed, with no NaN anywhere', () => {
    const result = makeQueryResult();
    const html = renderToStaticMarkup(<WowyDeltaCourt result={result} />);
    expect(result.deltaCourt.zones.some((z) => z.noData)).toBe(true);
    expect(html).toContain('stroke-dasharray="0.8 0.6"');
    expect(html).not.toContain('NaN');
  });
});
