import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DOMParser } from '@xmldom/xmldom';
import { describe, expect, it } from 'vitest';
import { makeQueryResult } from '../test/fixtures';
import { WowyDeltaCourt } from './WowyDeltaCourt';

const render = (widthPx?: number, result = makeQueryResult()) =>
  renderToStaticMarkup(<WowyDeltaCourt result={result} widthPx={widthPx} />);

describe('WowyDeltaCourt', () => {
  it('leads with a plain-language headline naming both groups', () => {
    const result = makeQueryResult();
    const html = render(undefined, result);
    expect(html).toContain('id="court-headline"');
    expect(html).toContain(result.cohortA.label);
  });

  it('exposes court zones as focusable buttons for keyboard users', () => {
    const html = render();
    const zones = html.match(/role="button"[^>]*tabindex="0"|tabindex="0"[^>]*role="button"/g) ?? [];
    expect(zones.length).toBeGreaterThanOrEqual(makeQueryResult().deltaCourt.zones.length);
  });

  it('states shot-share deltas in pp and never as a bare percent delta', () => {
    const html = render();
    expect(html).toMatch(/[+-]\d+\.\d pp/);
    expect(html).not.toMatch(/>[+-]\d+(\.\d+)?%</);
  });

  it('offers a zone-by-zone table as the accessible text alternative', () => {
    const html = render();
    expect(html).toContain('<details class="zone-table-wrap">');
    expect(html).toContain('<caption class="sr-only">');
    expect(html).toContain('scope="row"');
  });

  it('keeps every SVG text at least 12 effective px on a 340px-wide container', () => {
    const width = 340;
    const html = render(width);
    const svgMatch = html.match(/<svg[^>]*viewBox="-26 -1\.2 52 42\.4"[\s\S]*?<\/svg>/);
    expect(svgMatch).not.toBeNull();
    const doc = new DOMParser().parseFromString(svgMatch![0], 'image/svg+xml');
    const texts = Array.from(doc.getElementsByTagName('text'));
    expect(texts.length).toBeGreaterThan(0);
    for (const t of texts) {
      const fs = Number(t.getAttribute('font-size'));
      if (!Number.isFinite(fs) || fs === 0) continue;
      expect((fs * width) / 52).toBeGreaterThanOrEqual(11.99);
    }
  });

  it('shows at most 6 numeric zone labels', () => {
    const html = render();
    const svgMatch = html.match(/<svg[^>]*viewBox="-26 -1\.2 52 42\.4"[\s\S]*?<\/svg>/);
    const doc = new DOMParser().parseFromString(svgMatch![0], 'image/svg+xml');
    const numeric = Array.from(doc.getElementsByTagName('text')).filter((t) => / pp$|^[+-]?\d/.test((t.textContent ?? '').trim()));
    expect(numeric.length).toBeLessThanOrEqual(6);
  });

  it('gives the court SVG a title and description', () => {
    const html = render();
    expect(html).toContain('<title');
    expect(html).toContain('<desc');
  });

  it('shows the zone table instead of a court for a sport without a half court', () => {
    const base = makeQueryResult();
    const html = render(undefined, { ...base, ast: { ...base.ast, sport: 'hockey' } });
    expect(html).toContain('Zone map not available');
    expect(html).not.toContain('court-svg');
    expect(html).not.toContain('court-mode-freq');
    expect(html).toMatch(/<details class="zone-table-wrap" open="">/);
    expect(html).toContain('class="zone-table"');
  });
});
