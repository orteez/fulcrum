import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addPlayerToWowy,
  decodeAstFromUrlParam,
  encodeAstToUrlParam,
  removePlayerFromWowy,
  type ChemistryGraphData,
  type MetaResponse,
  type PresetQuery,
  type QueryAST,
  type QueryResult,
  type StintRibbonData,
} from '@fulcrum/core';
import {
  compileNlQuery,
  executeQueryAst,
  fetchChemistryGraph,
  fetchMeta,
  fetchStintRibbons,
} from './api/client';
import { QueryBar } from './components/QueryBar';
import { FilterChipBar } from './components/FilterChipBar';
import { WowyDeltaCourt } from './components/WowyDeltaCourt';
import { LuckSplitCard } from './components/LuckSplitCard';
import { OutlierFingerprintStrip } from './components/OutlierFingerprintStrip';
import { ChemistryGraph } from './components/ChemistryGraph';
import { StintRibbons } from './components/StintRibbons';
import { exportBroadcastPng, exportBroadcastSvg } from './components/BroadcastExport';

type ActiveTab = 'wowy' | 'chemistry' | 'ribbons';

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

export const App: React.FC = () => {
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [ast, setAst] = useState<QueryAST | null>(null);
  const [nlText, setNlText] = useState('');
  const [result, setResult] = useState<QueryResult | null>(null);
  const [chemistry, setChemistry] = useState<ChemistryGraphData | null>(null);
  const [ribbons, setRibbons] = useState<StintRibbonData | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>('wowy');
  const [selectedGameId, setSelectedGameId] = useState<string | undefined>(undefined);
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

  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeTabRef = useRef<ActiveTab>(activeTab);
  activeTabRef.current = activeTab;

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const playerNameMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of meta?.players ?? []) m.set(p.id, p.shortName);
    return m;
  }, [meta?.players]);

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

  const clearInactiveTabData = useCallback((tab: ActiveTab) => {
    if (tab !== 'wowy') setResult(null);
    if (tab !== 'chemistry') setChemistry(null);
    if (tab !== 'ribbons') setRibbons(null);
  }, []);

  const executeTabRequest = useCallback(
    async (
      nextAst: QueryAST,
      tab: ActiveTab,
      gameId: string | undefined,
      reqId: number,
      signal: AbortSignal,
    ) => {
      syncAstToUrl(nextAst);
      if (tab === 'wowy') {
        const res = await executeQueryAst(nextAst, signal);
        if (requestSeqRef.current !== reqId || signal.aborted) return;
        setResult(res);
        setTelemetry((prev) => ({ ...prev, queryTimeMs: res.queryTimeMs }));
      } else if (tab === 'chemistry') {
        const chem = await fetchChemistryGraph(nextAst, signal);
        if (requestSeqRef.current !== reqId || signal.aborted) return;
        setChemistry(chem);
        setTelemetry((prev) => ({ ...prev, queryTimeMs: chem.queryTimeMs }));
      } else {
        const rib = await fetchStintRibbons(nextAst, gameId, signal);
        if (requestSeqRef.current !== reqId || signal.aborted) return;
        setRibbons(rib);
        setSelectedGameId(rib.selectedGameId ?? undefined);
        setTelemetry((prev) => ({ ...prev, queryTimeMs: rib.queryTimeMs }));
      }
    },
    [syncAstToUrl],
  );

  const runTabQueries = useCallback(
    async (nextAst: QueryAST, tab: ActiveTab, gameId?: string, clearInactiveTabs = false) => {
      const reqId = ++requestSeqRef.current;
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      if (clearInactiveTabs) {
        clearInactiveTabData(tab);
      }

      setLoading(true);
      setError(null);
      try {
        await executeTabRequest(nextAst, tab, gameId, reqId, controller.signal);
      } catch (err) {
        if (requestSeqRef.current === reqId && !isAbortError(err)) {
          setError(err instanceof Error ? err.message : 'Query failed');
        }
      } finally {
        if (requestSeqRef.current === reqId) {
          setLoading(false);
        }
      }
    },
    [clearInactiveTabData, executeTabRequest],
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
          void runTabQueries(initialAst, 'wowy');
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to initialize');
      });
    return () => {
      cancelled = true;
    };
  }, [runTabQueries]);

  const handleAstChange = useCallback(
    (next: QueryAST) => {
      const subjectChanged = next.subjectPlayerId !== ast?.subjectPlayerId;
      const nextGameId = subjectChanged ? undefined : selectedGameId;
      if (subjectChanged) {
        setSelectedGameId(undefined);
      }
      setAst(next);
      void runTabQueries(
        next,
        activeTab,
        activeTab === 'ribbons' ? nextGameId : undefined,
        true,
      );
    },
    [activeTab, ast?.subjectPlayerId, runTabQueries, selectedGameId],
  );

  const handleSwitchTab = useCallback(
    (tab: ActiveTab) => {
      setActiveTab(tab);
      if (ast) {
        void runTabQueries(ast, tab, tab === 'ribbons' ? selectedGameId : undefined);
      }
    },
    [ast, runTabQueries, selectedGameId],
  );

  const handleSelectGame = useCallback(
    (gameId: string) => {
      setSelectedGameId(gameId);
      if (ast) {
        void runTabQueries(ast, 'ribbons', gameId);
      }
    },
    [ast, runTabQueries],
  );

  const handleToggleChemistryTeammate = useCallback(
    (playerId: string) => {
      if (!ast) return;
      let next: QueryAST;
      if (ast.wowy.withIds.includes(playerId)) {
        next = addPlayerToWowy(ast, playerId, 'without');
      } else if (ast.wowy.withoutIds.includes(playerId)) {
        next = removePlayerFromWowy(ast, playerId);
      } else {
        next = addPlayerToWowy(ast, playerId, 'with');
      }
      handleAstChange(next);
    },
    [ast, handleAstChange],
  );

  const handleSubmitNl = useCallback(
    async (query: string) => {
      const reqId = ++requestSeqRef.current;
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      setLoading(true);
      setError(null);
      setNlText(query);
      try {
        const compiled = await compileNlQuery(query, 'nba', controller.signal);
        if (requestSeqRef.current !== reqId || controller.signal.aborted) return;

        const currentTab = activeTabRef.current;
        const subjectChanged = compiled.ast.subjectPlayerId !== ast?.subjectPlayerId;
        if (subjectChanged) {
          setSelectedGameId(undefined);
        }
        clearInactiveTabData(currentTab);
        setTelemetry((prev) => ({
          ...prev,
          mode: compiled.mode,
          confidence: compiled.confidence,
          compileTimeMs: compiled.compileTimeMs,
        }));
        setAst(compiled.ast);
        await executeTabRequest(
          compiled.ast,
          currentTab,
          undefined,
          reqId,
          controller.signal,
        );
      } catch (err) {
        if (requestSeqRef.current === reqId && !isAbortError(err)) {
          setError(err instanceof Error ? err.message : 'NL compilation failed');
        }
      } finally {
        if (requestSeqRef.current === reqId) {
          setLoading(false);
        }
      }
    },
    [ast?.subjectPlayerId, clearInactiveTabData, executeTabRequest],
  );

  const handleSelectPreset = useCallback(
    (preset: PresetQuery) => {
      setNlText(preset.nlQuery);
      setSelectedGameId(undefined);
      setTelemetry((prev) => ({
        ...prev,
        mode: 'preset',
        confidence: 1,
        compileTimeMs: 0,
      }));
      setAst(preset.ast);
      void runTabQueries(preset.ast, activeTab, undefined, true);
    },
    [activeTab, runTabQueries],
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

      {/* Analytical View Switcher */}
      <nav className="view-tabs" aria-label="Analytics views">
        <button
          id="tab-wowy"
          type="button"
          className={`view-tab ${activeTab === 'wowy' ? 'active' : ''}`}
          onClick={() => handleSwitchTab('wowy')}
        >
          WOWY Court &amp; Halos
        </button>
        <button
          id="tab-chemistry"
          type="button"
          className={`view-tab ${activeTab === 'chemistry' ? 'active' : ''}`}
          onClick={() => handleSwitchTab('chemistry')}
        >
          Chemistry Network
        </button>
        <button
          id="tab-ribbons"
          type="button"
          className={`view-tab ${activeTab === 'ribbons' ? 'active' : ''}`}
          onClick={() => handleSwitchTab('ribbons')}
        >
          Stint Ribbons
        </button>
      </nav>

      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {activeTab === 'wowy' && (
        <main
          className={`workspace-grid ${layoutMode === 'card' ? 'layout-card' : ''} ${loading ? 'loading-shimmer' : ''}`}
        >
          {result ? (
            <>
              <WowyDeltaCourt result={result} />
              <LuckSplitCard result={result} />
              {result.fingerprint && (
                <OutlierFingerprintStrip
                  data={result.fingerprint}
                  cohortALabel={result.cohortA.label}
                  cohortBLabel={result.cohortB.label}
                  subjectName={result.subject.shortName}
                />
              )}
            </>
          ) : !error ? (
            <div className="panel" style={{ gridColumn: '1 / -1', color: 'var(--text-secondary)' }}>
              Loading DuckDB/Parquet analytics engine…
            </div>
          ) : null}
        </main>
      )}

      {activeTab === 'chemistry' && (
        <main className={loading ? 'loading-shimmer' : ''}>
          {chemistry && ast ? (
            <ChemistryGraph
              data={chemistry}
              ast={ast}
              onToggleTeammate={handleToggleChemistryTeammate}
            />
          ) : !error ? (
            <div className="panel" style={{ color: 'var(--text-secondary)' }}>
              Computing roster chemistry graph…
            </div>
          ) : null}
        </main>
      )}

      {activeTab === 'ribbons' && (
        <main className={loading ? 'loading-shimmer' : ''}>
          {ribbons ? (
            <StintRibbons
              data={ribbons}
              onSelectGame={handleSelectGame}
              playerNameMap={playerNameMap}
            />
          ) : !error ? (
            <div className="panel" style={{ color: 'var(--text-secondary)' }}>
              Loading game stint ribbons and continuity bands…
            </div>
          ) : null}
        </main>
      )}
    </div>
  );
};
