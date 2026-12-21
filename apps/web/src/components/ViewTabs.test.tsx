import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ViewTabs, VIEW_TAB_DEFS } from './ViewTabs';

describe('ViewTabs', () => {
  const html = renderToStaticMarkup(<ViewTabs active="chemistry" onSelect={() => undefined} />);

  it('is a WAI-ARIA tablist with one tab per view, each controlling a panel', () => {
    expect(html).toContain('role="tablist"');
    expect(html.match(/role="tab"/g)).toHaveLength(VIEW_TAB_DEFS.length);
    for (const def of VIEW_TAB_DEFS) {
      expect(html).toContain(`aria-controls="panel-${def.id}"`);
      expect(html).toContain(`id="tab-${def.id}"`);
    }
  });

  it('marks exactly one tab selected and keeps only it in the tab order (roving tabindex)', () => {
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
    expect(html.match(/tabindex="-1"/g)).toHaveLength(VIEW_TAB_DEFS.length - 1);
    expect(html).toMatch(/id="tab-chemistry"[^>]*aria-selected="true"/);
  });
});
