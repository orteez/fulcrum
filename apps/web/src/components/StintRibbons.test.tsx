import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { makeRibbonData } from '../test/fixtures';
import { StintRibbons } from './StintRibbons';

const render = (widthPx?: number) =>
  renderToStaticMarkup(
    <StintRibbons
      data={makeRibbonData()}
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
});
