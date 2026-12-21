import React, { useCallback, useEffect, useState } from 'react';
import {
  decodeAstFromUrlParam,
  encodeAstToUrlParam,
  type MetaResponse,
  type PresetQuery,
  type QueryAST,
  type QueryResult,
} from '@fulcrum/core';
import { compileNlQuery, executeQueryAst, fetchMeta } from './api/client';
import { QueryBar } from './components/QueryBar';
import { FilterChipBar } from './components/FilterChipBar';
import { WowyDeltaCourt } from './components/WowyDeltaCourt';
import { LuckSplitCard } from './components/LuckSplitCard';
import { exportBroadcastPng, exportBroadcastSvg } from './components/BroadcastExport';

export const App: React.FC = () => {
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [ast, setAst] = useState<QueryAST | null>(null);
  const [nlText, setNlText] = useState('');
  const [result, setResult] = useState<QueryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [layoutMode, setLayoutMode] = useState<'workbench' | 'card'>('workbench');
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [telemetry, setTelemetry] = useState<{
    mode?: string;
    confidence?: number;
    compileTimeMs?: number;
    queryTimeMs?: number;
    stintsCount?: number;
  }>({});

  const syncAstToUrl = useCallback((nextAst: QueryAST) => {
    try {
      const encoded = encodeAstToUrlParam(nextAst);
      const url = new URL(window.location.href);
      url.searchParams.set('ast', encoded);
      window.history.replaceState({}, '', url.toString());
    } catch {
      // Ignore URL update errors in constrained environments
    }
  }, []);

  const runQuery = useCallback(
    async (nextAst: QueryAST) => {
      setLoading(true);
      setError(null);
      syncAstToUrl(nextAst);
      try {
        const res = await executeQueryAst(nextAst);
        setResult(res);
        setTelemetry((prev) => ({
          ...prev,
          queryTimeMs: res.queryTimeMs,
        }));
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Query failed');
      } finally {
        setLoading(false);
      }
    },
    [syncAstToUrl],
  );

  // Initial load: fetch metadata, hydrate AST from URL (?ast=...) or flagship preset
  useEffect(() => {
    let cancelled = false;
    fetchMeta('nba')
      .then((m) => {
        if (cancelled) return;
        setMeta(m);
        setTelemetry((prev) => ({ ...prev, stintsCount: m.dataset.stints }));

        const params = new URLSearchParams(window.location.search);
        const fromUrl = decodeAstFromUrlParam(params.get('ast'));
        const initialAst = fromUrl ?? m.presets[0]?.ast;
        if (initialAst) {
          setAst(initialAst);
          setNlText(initialAst.meta?.nlQuery ?? m.presets[0]?.nlQuery ?? '');
          void runQuery(initialAst);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to initialize');
      });
    return () => {
      cancelled = true;
    };
  }, [runQuery]);

  const handleAstChange = useCallback(
    (next: QueryAST) => {
      setAst(next);
      void runQuery(next);
    },
    [runQuery],
  );

  const handleSubmitNl = useCallback(
    async (query: string) => {
      setLoading(true);
      setError(null);
      setNlText(query);
      try {
        const compiled = await compileNlQuery(query, 'nba');
        setTelemetry((prev) => ({
          ...prev,
          mode: compiled.mode,
          confidence: compiled.confidence,
          compileTimeMs: compiled.compileTimeMs,
        }));
        setAst(compiled.ast);
        await runQuery(compiled.ast);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'NL compilation failed');
        setLoading(false);
      }
    },
    [runQuery],
  );

  const handleSelectPreset = useCallback(
    (preset: PresetQuery) => {
      setNlText(preset.nlQuery);
      setTelemetry((prev) => ({
        ...prev,
        mode: 'preset',
        confidence: 1,
        compileTimeMs: 0,
      }));
      setAst(preset.ast);
      void runQuery(preset.ast);
    },
    [runQuery],
  );

  const handleCopyShareUrl = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      setCopiedUrl(false);
    }
  }, []);

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand-group">
          <div className="brand-mark">
            <span className="brand-logo" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <polygon points="8,2 14,13 2,13" stroke="#2ec4b6" strokeWidth="1.6" />
                <circle cx="8" cy="10" r="1.5" fill="#e2a857" />
              </svg>
            </span>
            <h1 className="brand-title">Fulcrum</h1>
          </div>
          <span className="brand-subtitle">
            Sport-Agnostic OLAP Analytics • {meta?.sport.shortName ?? 'NBA'} Plugin
          </span>
        </div>

        <div className="header-actions">
          <div className="segmented" role="group" aria-label="Layout mode">
            <button
              id="mode-workbench"
              type="button"
              className={layoutMode === 'workbench' ? 'active' : ''}
              onClick={() => setLayoutMode('workbench')}
            >
              Workbench
            </button>
            <button
              id="mode-card"
              type="button"
              className={layoutMode === 'card' ? 'active' : ''}
              onClick={() => setLayoutMode('card')}
            >
              Card Mode
            </button>
          </div>
          {result && (
            <>
              <button
                id="export-svg-btn"
                type="button"
                className="btn"
                onClick={() => exportBroadcastSvg(result)}
              >
                Export SVG
              </button>
              <button
                id="export-png-btn"
                type="button"
                className="btn"
                onClick={() => void exportBroadcastPng(result)}
              >
                Export PNG
              </button>
            </>
          )}
        </div>
      </header>

      <section className="query-panel" aria-label="Query engine">
        {meta && (
          <QueryBar
            initialQuery={nlText}
            presets={meta.presets}
            onSubmitNl={(q) => void handleSubmitNl(q)}
            onSelectPreset={handleSelectPreset}
            loading={loading}
            telemetry={telemetry}
          />
        )}
        {meta && ast && (
          <FilterChipBar
            ast={ast}
            meta={meta}
            onChangeAst={handleAstChange}
            onCopyShareUrl={() => void handleCopyShareUrl()}
            copiedUrl={copiedUrl}
          />
        )}
      </section>

      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      <main className={`workspace-grid ${layoutMode === 'card' ? 'layout-card' : ''} ${loading ? 'loading-shimmer' : ''}`}>
        {result ? (
          <>
            <WowyDeltaCourt result={result} />
            <LuckSplitCard result={result} />
          </>
        ) : !error ? (
          <div className="panel" style={{ gridColumn: '1 / -1', color: 'var(--text-secondary)' }}>
            Loading DuckDB/Parquet analytics engine…
          </div>
        ) : null}
      </main>
    </div>
  );
};
