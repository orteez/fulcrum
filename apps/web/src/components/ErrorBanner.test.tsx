import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ErrorBanner } from './ErrorBanner';

describe('ErrorBanner', () => {
  it('shows the message as an alert and the request id when the API supplied one', () => {
    const html = renderToStaticMarkup(<ErrorBanner message="Query failed (503)" requestId="req-42" />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Query failed (503)');
    expect(html).toContain('(reference req-42)');
  });
  it('omits the reference when there is none and escapes hostile text', () => {
    const html = renderToStaticMarkup(<ErrorBanner message="<img onerror=x>" requestId={null} />);
    expect(html).not.toContain('reference');
    expect(html).not.toContain('<img');
  });
});
