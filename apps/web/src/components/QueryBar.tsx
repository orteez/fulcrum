import React, { useState, useEffect } from 'react';
import type { PresetQuery } from '@fulcrum/core';

interface QueryBarProps {
  initialQuery: string;
  presets: PresetQuery[];
  onSubmitNl: (query: string) => void;
  onSelectPreset: (preset: PresetQuery) => void;
  loading: boolean;
  telemetry: {
    mode?: string;
    confidence?: number;
    compileTimeMs?: number;
    queryTimeMs?: number;
    stintsCount?: number;
  };
}

export const QueryBar: React.FC<QueryBarProps> = ({
  initialQuery,
  presets,
  onSubmitNl,
  onSelectPreset,
  loading,
  telemetry,
}) => {
  const [text, setText] = useState(initialQuery);

  useEffect(() => {
    setText(initialQuery);
  }, [initialQuery]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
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
            onChange={(e) => setText(e.target.value)}
            placeholder="Ask e.g. “Jokic with Murray without Gordon non-garbage min 120 poss”"
            aria-label="Natural language analytics query"
          />
        </div>
        <button id="nl-query-submit" type="submit" className="btn btn-primary" disabled={loading}>
          {loading ? 'Querying…' : 'Compile & Run'}
        </button>
      </form>

      <div className="presets-row">
        <div className="presets-list">
          <span className="presets-label">Presets</span>
          {presets.map((p) => (
            <button
              key={p.id}
              id={`preset-${p.id}`}
              type="button"
              className="preset-btn"
              title={p.description}
              onClick={() => onSelectPreset(p)}
            >
              {p.label}
            </button>
          ))}
        </div>
        <div className="telemetry-strip">
          {telemetry.mode && (
            <span className="telemetry-item">
              AST <strong>{telemetry.mode}</strong>
              {telemetry.confidence !== undefined ? ` (${Math.round(telemetry.confidence * 100)}%)` : ''}
            </span>
          )}
          {telemetry.compileTimeMs !== undefined && (
            <span className="telemetry-item">
              parse <strong>{telemetry.compileTimeMs.toFixed(1)}ms</strong>
            </span>
          )}
          {telemetry.queryTimeMs !== undefined && (
            <span className="telemetry-item">
              OLAP <strong>{telemetry.queryTimeMs.toFixed(1)}ms</strong>
            </span>
          )}
          {telemetry.stintsCount !== undefined && (
            <span className="telemetry-item">
              <strong>{telemetry.stintsCount.toLocaleString()}</strong> stints
            </span>
          )}
        </div>
      </div>
    </>
  );
};
