import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  compileNaturalLanguageToAst,
  NBAPlugin,
  NL_AMBIGUITY_FIXTURE_PLAYERS,
  type PlayerMeta,
} from '@fulcrum/core';
import type { NlApiResponse } from '../api/client';
import { GORDON, JOKIC, MURRAY } from '../test/fixtures';
import { ParsedAsPanel } from './ParsedAsPanel';

const ROSTER: PlayerMeta[] = [JOKIC, MURRAY, GORDON, ...NL_AMBIGUITY_FIXTURE_PLAYERS];

function render(query: string, roster: readonly PlayerMeta[] = ROSTER): { html: string; result: NlApiResponse } {
  const result: NlApiResponse = { ...compileNaturalLanguageToAst(query, roster, NBAPlugin), compileTimeMs: 1 };
  const html = renderToStaticMarkup(
    <ParsedAsPanel result={result} query={query} players={roster} onPickSuggestion={() => undefined} />,
  );
  return { html, result };
}

describe('ParsedAsPanel', () => {
  it('shows a categorical parse state and a Parsed-as line, never a percentage', () => {
    const { html, result } = render('Jokic with Murray without Gordon', [JOKIC, MURRAY, GORDON]);
    expect(result.state).toBe('clear');
    expect(html).toContain('Parsed as');
    expect(html).toContain('Murray');
    expect(html).not.toMatch(/\d+%\s*(confidence|match)/i);
    expect(html).not.toMatch(/confidence/i);
  });

  it('marks unmatched words visibly and for screen readers', () => {
    const { html } = render('Jokic with Murray banana');
    expect(html).toContain('pw unmatched');
    expect(html).toContain('(not understood)');
  });

  it('asks the user to choose between ambiguous players instead of guessing', () => {
    const { html, result } = render('Jokic with Murray');
    expect(result.suggestions.some((s) => s.kind === 'ambiguous_alias')).toBe(true);
    expect(html).toContain('Did you mean');
    expect(html).toContain('Keegan Murray');
    expect(html).toContain('Jamal Murray');
  });

  it('prompts for a subject and shows no Parsed-as line when no player is recognized', () => {
    const { html, result } = render('clutch non-garbage splits');
    expect(result.ast).toBeNull();
    expect(result.state).toBe('needs_input');
    expect(html).not.toContain('Parsed as');
    expect(html).toContain('parsed-prompt');
  });
});
