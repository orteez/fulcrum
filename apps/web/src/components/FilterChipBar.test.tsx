import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { makeAst, makeMeta } from '../test/fixtures';
import { FilterChipBar } from './FilterChipBar';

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
