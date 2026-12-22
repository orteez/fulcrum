import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { makeAst } from '../test/fixtures';
import { ApiError } from '../api/client';
import { ExportMenu, exportErrorMessage, EXPORT_FORMATS, STALE_EXPORT_HINT } from './ExportMenu';

const ast = makeAst();

describe('ExportMenu', () => {
  const html = renderToStaticMarkup(<ExportMenu tab="chemistry" ast={ast} disabled={false} />);

  it('is a labelled group with one named, keyboard-reachable button per format', () => {
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Export chemistry pairs data"');
    expect(html.match(/<button/g)).toHaveLength(EXPORT_FORMATS.length);
    for (const { label } of EXPORT_FORMATS) expect(html).toContain(`aria-label="Download chemistry pairs as ${label}"`);
    expect(html).not.toContain('tabindex="-1"');
    expect(html).not.toContain('disabled');
  });

  it('announces results through a polite live region', () => {
    expect(html).toMatch(/role="status"[^>]*aria-live="polite"|aria-live="polite"[^>]*role="status"/);
  });

  it('is disabled with an explanation when the result is stale or there is no query', () => {
    const stale = renderToStaticMarkup(<ExportMenu tab="wowy" ast={ast} disabled />);
    expect(stale.match(/disabled=""/g)).toHaveLength(3);
    expect(stale).toContain(`title="${STALE_EXPORT_HINT}"`);
    const none = renderToStaticMarkup(<ExportMenu tab="wowy" ast={null} disabled={false} />);
    expect(none.match(/disabled=""/g)).toHaveLength(3);
  });

  it('never dims with opacity or hard-codes a colour', () => {
    expect(html).not.toMatch(/opacity|#[0-9a-f]{3,6}\b|style=/i);
  });

  it('names the view being exported', () => {
    expect(renderToStaticMarkup(<ExportMenu tab="wowy" ast={ast} disabled={false} />)).toContain('split table');
    expect(renderToStaticMarkup(<ExportMenu tab="ribbons" ast={ast} disabled={false} />)).toContain('stint ribbons');
  });

  it('turns an ApiError into a message with the request id', () => {
    expect(exportErrorMessage(new ApiError('Too many requests', 429, null, 'req-9'))).toBe('Export failed: Too many requests (request req-9)');
    expect(exportErrorMessage(new TypeError('x'))).toBe('Export failed: network error');
  });
});
