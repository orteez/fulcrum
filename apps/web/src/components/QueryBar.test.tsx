import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { makeAst } from '../test/fixtures';
import { QueryBar } from './QueryBar';

const preset = { id: 'p1', label: 'Jokic with Murray', description: 'd', nlQuery: 'Jokic w/ Murray', ast: makeAst() };

const base = {
  initialQuery: '',
  presets: [preset],
  onSubmitNl: () => undefined,
  onSelectPreset: () => undefined,
  loading: false,
  telemetry: {},
};

describe('QueryBar', () => {
  it('renders the shell with a disabled input while metadata is missing', () => {
    const html = renderToStaticMarkup(<QueryBar {...base} disabled />);
    expect(html).toMatch(/<input[^>]*disabled/);
    expect(html).toContain('Jokic with Murray');
  });

  it('offers a syntax help trigger that is a labelled button', () => {
    const html = renderToStaticMarkup(<QueryBar {...base} />);
    expect(html).toContain('aria-label="Query syntax help"');
    expect(html).toContain('aria-expanded="false"');
  });

  it('shows first-run presets prominently', () => {
    const html = renderToStaticMarkup(<QueryBar {...base} prominentPresets />);
    expect(html).toContain('presets-row prominent');
    expect(html).toContain('Start with an example');
  });

  it('explains when filters are too advanced for the text box', () => {
    const html = renderToStaticMarkup(<QueryBar {...base} hasAdvancedFilters />);
    expect(html).toContain('nl-advanced-note');
  });
});
