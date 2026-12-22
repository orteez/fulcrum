import React, { useEffect, useState } from 'react';
import type { PlayerMeta, PresetQuery } from '@fulcrum/core';
import type { NlApiResponse } from '../api/client';
import type { SuggestionAction } from '../lib/nl-view';
import { ParsedAsPanel } from './ParsedAsPanel';
import { SyntaxHelp } from './SyntaxHelp';

interface QueryBarProps {
  initialQuery: string;
  presets: PresetQuery[];
  onSubmitNl: (query: string) => void;
  onSelectPreset: (preset: PresetQuery) => void;
  loading: boolean;
  /** True while metadata is missing: the shell still renders but input is disabled. */
  disabled?: boolean;
  telemetry: {
    mode?: string;
    compileTimeMs?: number;
    queryTimeMs?: number;
    stintsCount?: number;
  };
  /** Latest NL compile result and the exact query text that produced it. */
  parse?: { result: NlApiResponse; query: string } | null;
  players?: readonly PlayerMeta[];
  onPickSuggestion?: (action: SuggestionAction) => void;
  /** AST has filters natural language cannot express (the input shows the expressible part). */
  hasAdvancedFilters?: boolean;
  /** Mark presets as the primary first-run path. */
  prominentPresets?: boolean;
}

export const QueryBar: React.FC<QueryBarProps> = ({
  initialQuery,
  presets,
  onSubmitNl,
  onSelectPreset,
  loading,
  disabled = false,
  telemetry,
  parse,
  players = [],
  onPickSuggestion,
  hasAdvancedFilters = false,
  prominentPresets = false,
}) => {
  const [text, setText] = useState(initialQuery);

  useEffect(() => {
    setText(initialQuery);
  }, [initialQuery]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (trimmed.length === 0 || disabled) return;
    onSubmitNl(trimmed);
  };

  return (
    <>
      <form className="nl-form" onSubmit={handleSubmit}>
        <div className="nl-input-wrap">
          <span className="nl-icon" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
          </span>
          <input
            id="nl-query-input"
            className="nl-input"
            type="text"
            value={text}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            placeholder={
              presets.length > 0 || players.length === 0
                ? 'Ask e.g. “Jokic with Murray without Gordon non-garbage min 120 poss”'
                : `Ask e.g. “${players[0]!.shortName} on/off non-garbage”`
            }
            aria-label="Natural language analytics query"
            aria-describedby={hasAdvancedFilters ? 'nl-advanced-note' : undefined}
          />
        </div>
        <SyntaxHelp onUseExample={(q) => setText(q)} />
        <button id="nl-query-submit" type="submit" className="btn btn-primary" disabled={loading || disabled}>
          {loading ? 'Running…' : 'Run question'}
        </button>
      </form>
      {hasAdvancedFilters && (
        <p id="nl-advanced-note" className="nl-advanced-note">
          Advanced filters (OR/NOT groups, lineup rules or custom metrics) are active and can only be edited in the
          chips and Power-User panel; the text above shows the part that can be written as a sentence.
        </p>
      )}

      {parse && onPickSuggestion && (
        <ParsedAsPanel
          result={parse.result}
          query={parse.query}
          players={players}
          onPickSuggestion={onPickSuggestion}
        />
      )}

      <div className={`presets-row${prominentPresets ? ' prominent' : ''}`}>
        <div className="presets-list" role="group" aria-label="Example questions">
          {presets.length > 0 && (
            <span className="presets-label">{prominentPresets ? 'Start with an example' : 'Examples'}</span>
          )}
          {presets.map((p) => (
            <button
              key={p.id}
              id={`preset-${p.id}`}
              type="button"
              className="preset-btn"
              title={p.description}
              disabled={disabled}
              onClick={() => onSelectPreset(p)}
            >
              {p.label}
            </button>
          ))}
        </div>
        <div className="telemetry-strip" aria-label="Run details">
          {telemetry.mode && (
            <span className="telemetry-item">
              parsed by <strong>{telemetry.mode === 'llm' ? 'language model' : telemetry.mode === 'preset' ? 'preset' : 'rules'}</strong>
            </span>
          )}
          {telemetry.compileTimeMs !== undefined && telemetry.mode !== 'preset' && (
            <span className="telemetry-item">
              parse <strong>{telemetry.compileTimeMs.toFixed(1)}ms</strong>
            </span>
          )}
          {telemetry.queryTimeMs !== undefined && (
            <span className="telemetry-item">
              query <strong>{telemetry.queryTimeMs.toFixed(1)}ms</strong>
            </span>
          )}
          {telemetry.stintsCount !== undefined && (
            <span className="telemetry-item">
              <strong>{telemetry.stintsCount.toLocaleString()}</strong> lineup stints
            </span>
          )}
        </div>
      </div>
    </>
  );
};
