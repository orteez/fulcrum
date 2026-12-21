import React from 'react';
import type { PlayerMeta } from '@fulcrum/core';
import type { NlApiResponse } from '../api/client';
import {
  buildParsedChips,
  buildSuggestionActions,
  needsInputPrompt,
  PARSE_STATE_COPY,
  type SuggestionAction,
} from '../lib/nl-view';

interface ParsedAsPanelProps {
  result: NlApiResponse;
  /** The query text that was compiled (used to build one-click rewrites). */
  query: string;
  players: readonly PlayerMeta[];
  onPickSuggestion: (action: SuggestionAction) => void;
}

/**
 * Shows exactly how a natural-language question was understood: parse state, a "Parsed as" chip line
 * (subject, WITH/W-O, filters, min possessions with a default marker), matched vs UNMATCHED words,
 * warnings, and one-click "did you mean" choices.
 */
export const ParsedAsPanel: React.FC<ParsedAsPanelProps> = ({ result, query, players, onPickSuggestion }) => {
  const copy = PARSE_STATE_COPY[result.state];
  const actions = buildSuggestionActions(query, result.suggestions);
  const chips = result.ast ? buildParsedChips(result.ast, result, players) : [];

  return (
    <section className={`parsed-as parse-${result.state}`} aria-label="How your question was understood">
      <div className="parsed-head">
        <span className={`parse-state ${copy.tone}`}>
          <span className="parse-state-glyph" aria-hidden="true">
            {result.state === 'clear' ? '✓' : result.state === 'check_parse' ? '!' : '?'}
          </span>
          {copy.label}
        </span>
        <span className="parsed-hint">{copy.hint}</span>
      </div>

      {result.ast ? (
        <div className="parsed-line">
          <span className="parsed-label">Parsed as</span>
          <ul className="parsed-chips">
            {chips.map((c) => (
              <li key={c.id} className={`parsed-chip kind-${c.kind}${c.assumed ? ' assumed' : ''}`}>
                <span className="chip-prefix">{c.prefix}</span> {c.label}
                {c.isDefault && <span className="chip-flag"> default</span>}
                {c.assumed && <span className="chip-flag"> assumed</span>}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="parsed-prompt">{needsInputPrompt(result.needs)}</p>
      )}

      {result.words.length > 0 && (
        <p className="parsed-words" aria-label="Your words, with understood and unrecognized words marked">
          {result.words.map((w, i) => (
            <span
              key={`${w.text}-${i}`}
              className={`pw ${w.status}${w.role ? ` role-${w.role}` : ''}`}
              title={w.status === 'unmatched' ? 'Not understood. This word was ignored.' : undefined}
            >
              {w.text}
              {w.status === 'unmatched' && <span className="sr-only"> (not understood)</span>}
              {i < result.words.length - 1 ? ' ' : ''}
            </span>
          ))}
        </p>
      )}

      {result.warnings.length > 0 && (
        <ul className="parsed-warnings warning-banner" role="alert">
          {result.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}

      {actions.length > 0 && (
        <div className="did-you-mean" role="group" aria-label="Did you mean">
          <span className="parsed-label">Did you mean</span>
          {actions.map((a) => (
            <button key={a.id} type="button" className="btn did-you-mean-btn" onClick={() => onPickSuggestion(a)}>
              {a.candidate.name}
              <span className="dym-team"> ({a.candidate.teamId.toUpperCase()})</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
};
