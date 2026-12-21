import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { makeAst, makeMeta } from '../test/fixtures';
import fs from 'node:fs';
import path from 'node:path';
import { FilterChipBar, RangeEditor } from './FilterChipBar';

const render = (withIds: string[], withoutIds: string[]) =>
  renderToStaticMarkup(
    <FilterChipBar
      ast={makeAst({ wowy: { withIds, withoutIds } })}
      meta={makeMeta()}
      onChangeAst={() => undefined}
    />,
  );

describe('FilterChipBar WITH / W-O toggle', () => {
  it('renders a visible two-button toggle per teammate with aria-pressed reflecting the state', () => {
    const html = render(['jamal_murray'], ['aaron_gordon']);
    expect(html.match(/class="chip-toggle-btn"/g)).toHaveLength(4);
    // Murray is WITH: first button pressed, second not
    expect(html).toMatch(/aria-label="Murray: [^"]*"[^>]*><button[^>]*aria-pressed="true"[^>]*>WITH<\/button><button[^>]*aria-pressed="false"[^>]*>W\/O<\/button>/);
    // Gordon is W/O: first button not pressed, second pressed
    expect(html).toMatch(/aria-label="Gordon: [^"]*"[^>]*><button[^>]*aria-pressed="false"[^>]*>WITH<\/button><button[^>]*aria-pressed="true"[^>]*>W\/O<\/button>/);
  });

  it('uses outline style (dashed class) plus text, not colour alone, to tell W/O from WITH', () => {
    const html = render(['jamal_murray'], ['aaron_gordon']);
    expect(html).toContain('chip chip-with');
    expect(html).toContain('chip chip-without');
    expect(html).toContain('W/O');
  });
});

describe('FilterChipBar chips (finding 11)', () => {
  const renderWith = (filter: unknown) =>
    renderToStaticMarkup(
      <FilterChipBar ast={makeAst({ filter: filter as never })} meta={makeMeta()} onChangeAst={() => undefined} />,
    );

  it('range and date chips are plain labels, not focusable buttons without handlers', () => {
    const html = renderWith({
      type: 'group',
      op: 'AND',
      children: [
        { type: 'range', field: 'score_diff', min: -5, max: 5 },
        { type: 'date_range', start: '2025-01-01', end: '2025-02-01' },
      ],
    });
    expect(html).toContain('class="chip-label"');
    expect(html).toContain('RANGE');
    expect(html).toContain('DATE');
    // the only chip-btn buttons left are context toggles
    expect(html).not.toMatch(/class="chip-btn"[^>]*><span class="chip-prefix">(RANGE|DATE)/);
  });

  it('context chips stay real toggle buttons with aria-pressed', () => {
    const html = renderWith({ type: 'context', flag: 'clutch', value: true });
    expect(html).toMatch(/class="chip-btn" aria-pressed="true"/);
  });

  it('the + Teammate trigger is wired for a managed popover (aria-expanded + controls)', () => {
    const html = render(['jamal_murray'], []);
    expect(html).toContain('id="add-teammate-btn"');
    expect(html).toMatch(/id="add-teammate-btn"[^>]*aria-expanded="false"[^>]*aria-controls="add-teammate-panel"/);
  });

  it('no hard-coded player id literal remains in the chip bar source', () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'FilterChipBar.tsx'), 'utf8');
    expect(src).not.toMatch(/stephen_curry|nikola_jokic|jamal_murray|aaron_gordon/);
  });
});

describe('RangeEditor draft', () => {
  it('renders labelled min/max inputs seeded from the node and no error', () => {
    const html = renderToStaticMarkup(
      <RangeEditor node={{ type: 'range', field: 'score_diff', min: -5, max: 5 }} onCommit={() => undefined} />,
    );
    expect(html).toContain('aria-label="score_diff min"');
    expect(html).toContain('aria-label="score_diff max"');
    expect(html).toContain('value="-5"');
    expect(html).toContain('value="5"');
    expect(html).not.toContain('role="alert"');
  });
});
