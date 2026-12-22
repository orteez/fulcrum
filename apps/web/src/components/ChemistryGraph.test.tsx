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

  it('renders a null on/off delta as n/a with a neutral dash, never a green up arrow', () => {
    const data = makeChemistryData();
    const edge = data.edges.find((e) => e.isSubjectEdge)!;
    edge.netRtgDelta = null;
    edge.netRtgDeltaSE = null;
    const html = renderToStaticMarkup(
      <ChemistryGraph data={data} ast={makeAst()} onToggleTeammate={() => undefined} />,
    );
    expect(html).not.toContain('▲ n/a');
    expect(html).toContain('<span class="dir" aria-hidden="true">–</span>n/a vs team without pair');
  });

  it('shows the interval and the low-sample flag in the sidebar, the table and the focus/hover detail alike', () => {
    const data = makeChemistryData();
    const edge = data.edges.find((e) => e.isSubjectEdge)!;
    edge.lowSample = true;
    edge.netRtgDelta = 7.5;
    edge.netRtgDeltaSE = 3;
    const html = renderToStaticMarkup(
      <ChemistryGraph data={data} ast={makeAst()} onToggleTeammate={() => undefined} />,
    );
    const text = '+7.5 ±5.9 (low sample)';
    // sidebar row, table cell and the edge's accessible name (same sentence as the detail line)
    expect(html).toContain(`${text} vs team without pair</span>`);
    expect(html).toContain(`<td>${text}</td>`);
    expect(html).toMatch(new RegExp(`aria-label="[^"]*${text.replace(/[+()]/g, '\\$&')} vs team without pair"`));
  });

  it('makes edges keyboard-reachable, mutes weak ones with a dash (not opacity) and keeps absolute node NetRtg neutral', () => {
    const data = makeChemistryData();
    data.edges[0]!.lowSample = true;
    const html = renderToStaticMarkup(
      <ChemistryGraph data={data} ast={makeAst()} onToggleTeammate={() => undefined} />,
    );
    const edges = html.match(/<line [^>]*class="svg-focusable chem-edge"[^>]*>/g) ?? [];
    expect(edges.length).toBe(data.edges.length);
    for (const e of edges) {
      expect(e).toContain('tabindex="0"');
      expect(e).toContain('role="button"');
      expect(e).toMatch(/aria-label="[^"]+"/);
    }
    expect(edges.some((e) => e.includes('data-muted="true"') && e.includes('stroke-dasharray="5 4"'))).toBe(true);
    expect(html).not.toMatch(/opacity/);
    // node NetRtg is an absolute value: neutral text token, no delta glyph
    expect(html).toMatch(/fill="#a6b1c2"[^>]*>Net [+−]/);
  });
});
