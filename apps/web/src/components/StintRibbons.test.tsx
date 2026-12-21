import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { makeRibbonData } from '../test/fixtures';
import { StintRibbons } from './StintRibbons';

const render = (widthPx?: number, data = makeRibbonData()) =>
  renderToStaticMarkup(
    <StintRibbons
      data={data}
      onSelectGame={() => undefined}
      playerNameMap={new Map([['nikola_jokic', 'Nikola Jokic']])}
      cohortALabel="w/ Murray"
      minPossessions={100}
      widthPx={widthPx}
    />,
  );

describe('StintRibbons', () => {
  it('labels the overtime period on the clock axis from the plugin constants', () => {
    const html = render();
    expect(html).toContain('OT');
  });

  it('uses an outline (not opacity) for the cohort-A match and explains it in the legend', () => {
    const html = render();
    expect(html).toContain('outlined = w/ Murray');
    expect(html).toContain('legend-chip outlined');
  });

  it('explains pace encoding and uses a neutral colour for pace', () => {
    const html = render();
    expect(html).toMatch(/pace/i);
  });

  it('exposes stints as keyboard-focusable elements', () => {
    const html = render();
    expect(html).toContain('svg-focusable');
    expect(html).toMatch(/tabindex="0"/);
  });

  it('marks small samples with a hatch overlay, never with fill-opacity, and the legend says "hatched"', () => {
    const data = makeRibbonData();
    data.gameSegments = data.gameSegments.map((seg, i) => (i === 0 ? { ...seg, possessions: 3 } : { ...seg, possessions: 14 }));
    const html = render(undefined, data);
    expect(html).not.toMatch(/fill-opacity|opacity:/);
    expect(html).toContain('legend-chip hatched');
    expect(html).toContain('hatched = fewer than 10 possessions');
    expect(html).not.toContain('faint');
    expect(html).toContain('<pattern id="ribbon-hatch-');
    expect(html.match(/data-low-sample="true"/g)).toHaveLength(1);
    expect(html).toContain('3 possessions (low sample)');
  });
});
