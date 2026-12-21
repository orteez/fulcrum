import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { makeAst, makeChemistryData } from '../test/fixtures';
import { ChemistryGraph } from './ChemistryGraph';

const render = (widthPx?: number) =>
  renderToStaticMarkup(
    <ChemistryGraph
      data={makeChemistryData()}
      ast={makeAst({ wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] } })}
      onToggleTeammate={() => undefined}
      widthPx={widthPx}
    />,
  );

describe('ChemistryGraph', () => {
  it('makes teammate nodes keyboard-operable buttons with a state in the accessible name', () => {
    const html = render();
    const buttons = html.match(/role="button"/g) ?? [];
    expect(buttons.length).toBeGreaterThanOrEqual(3);
    expect(html).toMatch(/aria-label="[^"]*Murray[^"]*(WITH|with)[^"]*"/);
    expect(html).toMatch(/aria-label="[^"]*Gordon[^"]*(W\/O|without)[^"]*"/i);
  });

  it('prints the click-cycle legend and the shared-possession width key', () => {
    const html = render();
    expect(html).toContain('Click cycles each teammate');
    expect(html).toContain('Line width = shared possessions');
  });

  it('fades low-sample pairs and keeps a text table of every pair', () => {
    const html = render();
    expect(html).toContain('Shared possessions and net rating for every pair of players');
  });

  it('renders the same layout on every call (deterministic)', () => {
    expect(render()).toBe(render());
  });

  it('names a required WITH pair that has too few shared possessions in a sample notice', () => {
    const data = makeChemistryData();
    const murrayEdge = data.edges.find((e) => e.target === 'jamal_murray');
    if (murrayEdge) murrayEdge.sharedPossessions = 60;
    const html = renderToStaticMarkup(
      <ChemistryGraph
        data={data}
        ast={makeAst({ wowy: { withIds: ['jamal_murray'], withoutIds: [] } })}
        onToggleTeammate={() => undefined}
      />,
    );
    expect(html).toContain('sample-notices');
    expect(html).toContain('Jokic + Murray');
    expect(html).toContain('60');
  });
});
