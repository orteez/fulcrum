import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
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
  type NlApiResponse,
} from './api/client';
import { QueryBar } from './components/QueryBar';
import { FilterChipBar } from './components/FilterChipBar';
import { WowyDeltaCourt } from './components/WowyDeltaCourt';
import { LuckSplitCard } from './components/LuckSplitCard';
import { OutlierFingerprintStrip } from './components/OutlierFingerprintStrip';
import { ChemistryGraph } from './components/ChemistryGraph';
import { StintRibbons } from './components/StintRibbons';
import { ShareButton } from './components/ShareButton';
import { UndoToast, type ToastState } from './components/UndoToast';
import { ViewTabs } from './components/ViewTabs';
import { exportBroadcastPng, exportBroadcastSvg } from './components/BroadcastExport';
import { astToNlText, cohortLabelsFromAst, describeAstChange } from './lib/ast-text';
import {
  canRedo,
  canUndo,
  createHistory,
  historyShortcut,
  isTextEditingTarget,
  pushHistory,
  redoHistory,
  undoHistory,
  type AstHistory,
} from './lib/ast-history';
import type { SuggestionAction } from './lib/nl-view';
import { createRequestGuard, type GuardedRequest } from './lib/request-guard';
import { buildShareUrl, readViewStateFromSearch, type ViewTab } from './lib/url-sync';
import { cycleChemistryTeammate } from './lib/wowy-toggle';

type ActiveTab = ViewTab;
type ChangeSource = 'chip' | 'chemistry' | 'nl' | 'preset' | 'history';

export const App: React.FC = () => {
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [ast, setAst] = useState<QueryAST | null>(null);
  const [nlText, setNlText] = useState('');
  const [parse, setParse] = useState<{ result: NlApiResponse; query: string } | null>(null);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [chemistry, setChemistry] = useState<ChemistryGraphData | null>(null);
  const [ribbons, setRibbons] = useState<StintRibbonData | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>('wowy');
  const [selectedGameId, setSelectedGameId] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [layoutMode, setLayoutMode] = useState<'workbench' | 'card'>('workbench');
  const [urlNotice, setUrlNotice] = useState<string | null>(null);
  const [welcome, setWelcome] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [history, setHistory] = useState<AstHistory>(() => createHistory());
  const [telemetry, setTelemetry] = useState<{
    mode?: string;
    compileTimeMs?: number;
    queryTimeMs?: number;
    stintsCount?: number;
  }>({});

  // Monotonic request sequencing + AbortController (see lib/request-guard.ts).
  const requestGuardRef = useRef(createRequestGuard());
  const activeTabRef = useRef<ActiveTab>(activeTab);
  activeTabRef.current = activeTab;
  const astRef = useRef<QueryAST | null>(ast);
  astRef.current = ast;
  const selectedGameRef = useRef<string | undefined>(selectedGameId);
  selectedGameRef.current = selectedGameId;
  const metaRef = useRef<MetaResponse | null>(meta);
  metaRef.current = meta;
  const historyRef = useRef<AstHistory>(history);
  historyRef.current = history;
  const toastIdRef = useRef(0);

  useEffect(() => {
    return () => {
      requestGuardRef.current.abort();
    };
  }, []);

  const playerNameMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of meta?.players ?? []) m.set(p.id, p.shortName);
    return m;
  }, [meta?.players]);

  // Keep the address bar shareable: ast + tab + game always travel together.
  useEffect(() => {
    if (!ast) return;
    try {
      window.history.replaceState(
        {},
        '',
        buildShareUrl(window.location.href, { ast, tab: activeTab, gameId: selectedGameId }),
      );
    } catch {
      // Ignore URL update errors in constrained environments
    }
  }, [ast, activeTab, selectedGameId]);

  const clearInactiveTabData = useCallback((tab: ActiveTab) => {
    if (tab !== 'wowy') setResult(null);
    if (tab !== 'chemistry') setChemistry(null);
    if (tab !== 'ribbons') setRibbons(null);
  }, []);

  const executeTabRequest = useCallback(
    async (nextAst: QueryAST, tab: ActiveTab, gameId: string | undefined, req: GuardedRequest) => {
      const { signal } = req;
      if (tab === 'wowy') {
        const res = await executeQueryAst(nextAst, signal);
        if (req.isStale()) return;
        setResult(res);
        setTelemetry((prev) => ({ ...prev, queryTimeMs: res.queryTimeMs }));
      } else if (tab === 'chemistry') {
        const chem = await fetchChemistryGraph(nextAst, signal);
        if (req.isStale()) return;
        setChemistry(chem);
        setTelemetry((prev) => ({ ...prev, queryTimeMs: chem.queryTimeMs }));
      } else {
        const rib = await fetchStintRibbons(nextAst, gameId, signal);
        if (req.isStale()) return;
        setRibbons(rib);
        setSelectedGameId(rib.selectedGameId ?? undefined);
        setTelemetry((prev) => ({ ...prev, queryTimeMs: rib.queryTimeMs }));
      }
    },
    [],
  );

  const runTabQueries = useCallback(
    async (nextAst: QueryAST, tab: ActiveTab, gameId?: string, clearInactiveTabs = false) => {
      const req = requestGuardRef.current.begin();

      if (clearInactiveTabs) {
        clearInactiveTabData(tab);
      }

      setLoading(true);
      setError(null);
      try {
        await executeTabRequest(nextAst, tab, gameId, req);
      } catch (err) {
        if (req.shouldReportError(err)) {
          setError(err instanceof Error ? err.message : 'Query failed');
        }
      } finally {
        if (req.isCurrent()) {
          setLoading(false);
        }
      }
    },
    [clearInactiveTabData, executeTabRequest],
  );

  const showToast = useCallback((message: string) => {
    toastIdRef.current += 1;
    setToast({ id: toastIdRef.current, message });
  }, []);

  const dismissToast = useCallback(() => setToast(null), []);

  /**
   * Single entry point for every query change (chips, chemistry clicks, NL, presets). Records it in the
   * undo history, keeps the NL input in sync with the AST and (for implicit rewrites) announces it.
   */
  const commitAst = useCallback(
    (next: QueryAST, opts: { source: ChangeSource; nlText?: string }) => {
      const players = metaRef.current?.players ?? [];
      const prev = astRef.current;
      const label = describeAstChange(prev, next, players);
      const text = opts.nlText ?? astToNlText(next, players).text;

      const subjectChanged = next.subjectPlayerId !== prev?.subjectPlayerId;
      const nextGameId = subjectChanged ? undefined : selectedGameRef.current;
      if (subjectChanged) setSelectedGameId(undefined);

      const nextHistory = pushHistory(historyRef.current, { ast: next, nlText: text, label });
      historyRef.current = nextHistory;
      setHistory(nextHistory);

      setAst(next);
      setNlText(text);
      if (opts.source === 'chemistry' || opts.source === 'chip') showToast(label);

      const tab = activeTabRef.current;
      void runTabQueries(next, tab, tab === 'ribbons' ? nextGameId : undefined, true);
    },
    [runTabQueries, showToast],
  );

  const applyHistoryStep = useCallback(
    (direction: 'undo' | 'redo') => {
      const step =
        direction === 'undo' ? undoHistory(historyRef.current) : redoHistory(historyRef.current);
      if (!step) return;
      const leaving = historyRef.current.present;
      historyRef.current = step.history;
      setHistory(step.history);
      const entry = step.entry;
      const prev = astRef.current;
      if (prev && entry.ast.subjectPlayerId !== prev.subjectPlayerId) setSelectedGameId(undefined);
      setAst(entry.ast);
      setNlText(entry.nlText);
      setParse(null);
      showToast(
        direction === 'undo'
          ? `Undid: ${leaving?.label ?? 'last change'}`
          : `Redid: ${entry.label}`,
      );
      const tab = activeTabRef.current;
      void runTabQueries(entry.ast, tab, tab === 'ribbons' ? selectedGameRef.current : undefined, true);
    },
    [runTabQueries, showToast],
  );

  const handleUndo = useCallback(() => applyHistoryStep('undo'), [applyHistoryStep]);
  const handleRedo = useCallback(() => applyHistoryStep('redo'), [applyHistoryStep]);

  // Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z redo, only when focus is not in a text field.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const action = historyShortcut(e);
      if (!action) return;
      if (isTextEditingTarget(e.target as HTMLElement | null)) return;
      e.preventDefault();
      applyHistoryStep(action);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [applyHistoryStep]);

  // Initial load: fetch metadata, hydrate from URL (?ast=&tab=&game=) or the flagship preset.
  const loadMeta = useCallback(() => {
    setMetaError(null);
    let cancelled = false;
    fetchMeta('nba')
      .then((m) => {
        if (cancelled) return;
        setMeta(m);
        setTelemetry((prev) => ({ ...prev, stintsCount: m.dataset.stints }));

        const fromUrl = readViewStateFromSearch(window.location.search);
        if (fromUrl.astStatus === 'malformed') {
          setUrlNotice(
            'The query in this link could not be read, so the example below was loaded instead. Ask the sender to share the link again.',
          );
        }
        const preset = m.presets[0];
        const initialAst = fromUrl.ast ?? preset?.ast;
        const tab: ActiveTab = fromUrl.tab ?? 'wowy';
        if (fromUrl.tab) setActiveTab(tab);
        if (fromUrl.gameId) setSelectedGameId(fromUrl.gameId);
        if (initialAst) {
          const text =
            fromUrl.ast?.meta?.nlQuery ??
            (fromUrl.ast ? astToNlText(fromUrl.ast, m.players).text : (preset?.nlQuery ?? ''));
          setAst(initialAst);
          setNlText(text);
          const h = createHistory({ ast: initialAst, nlText: text, label: 'Query loaded' });
          historyRef.current = h;
          setHistory(h);
          setWelcome(fromUrl.astStatus === 'absent');
          void runTabQueries(initialAst, tab, fromUrl.gameId ?? undefined);
        }
      })
      .catch((err) => {
        if (!cancelled) setMetaError(err instanceof Error ? err.message : 'Failed to initialize');
      });
    return () => {
      cancelled = true;
    };
  }, [runTabQueries]);

  useEffect(() => loadMeta(), [loadMeta]);

  const handleAstChange = useCallback(
    (next: QueryAST) => {
      setWelcome(false);
      setParse(null);
      commitAst(next, { source: 'chip' });
    },
    [commitAst],
  );

  const handleSwitchTab = useCallback(
    (tab: ActiveTab) => {
      setActiveTab(tab);
      activeTabRef.current = tab;
      const current = astRef.current;
      if (current) {
        void runTabQueries(current, tab, tab === 'ribbons' ? selectedGameRef.current : undefined);
      }
    },
    [runTabQueries],
  );

  const handleSelectGame = useCallback(
    (gameId: string) => {
      setSelectedGameId(gameId);
      const current = astRef.current;
      if (current) {
        void runTabQueries(current, 'ribbons', gameId);
      }
    },
    [runTabQueries],
  );

  const handleToggleChemistryTeammate = useCallback(
    (playerId: string) => {
      const current = astRef.current;
      if (!current) return;
      setParse(null);
      commitAst(cycleChemistryTeammate(current, playerId), { source: 'chemistry' });
    },
    [commitAst],
  );

  const handleSubmitNl = useCallback(
    async (query: string) => {
      const req = requestGuardRef.current.begin();

      setLoading(true);
      setError(null);
      setNlText(query);
      setWelcome(false);
      try {
        const compiled = await compileNlQuery(query, 'nba', req.signal);
        if (req.isStale()) return;

        setParse({ result: compiled, query });
        setTelemetry((prev) => ({
          ...prev,
          mode: compiled.mode,
          compileTimeMs: compiled.compileTimeMs,
        }));
        // Never run a guessed query: with no/ambiguous subject the user must answer first.
        if (!compiled.ast) return;
        commitAst(compiled.ast, { source: 'nl', nlText: query });
      } catch (err) {
        if (req.shouldReportError(err)) {
          setError(err instanceof Error ? err.message : 'NL compilation failed');
        }
      } finally {
        if (req.isCurrent()) {
          setLoading(false);
        }
      }
    },
    [commitAst],
  );

  const handlePickSuggestion = useCallback(
    (action: SuggestionAction) => {
      void handleSubmitNl(action.rewrittenQuery);
    },
    [handleSubmitNl],
  );

  const handleSelectPreset = useCallback(
    (preset: PresetQuery) => {
      setWelcome(false);
      setParse(null);
      setTelemetry((prev) => ({ ...prev, mode: 'preset', compileTimeMs: 0 }));
      commitAst(preset.ast, { source: 'preset', nlText: preset.nlQuery });
    },
    [commitAst],
  );

  const getShareUrl = useCallback(
    () =>
      ast
        ? buildShareUrl(window.location.href, { ast, tab: activeTab, gameId: selectedGameId })
        : window.location.href,
    [ast, activeTab, selectedGameId],
  );

  const cohortLabels = useMemo(
    () => (ast && meta ? cohortLabelsFromAst(ast, meta.players) : null),
    [ast, meta],
  );
  const hasAdvancedFilters = useMemo(
    () => (ast && meta ? !astToNlText(ast, meta.players).lossless : false),
    [ast, meta],
  );

  const panelBusy = loading;

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to results
      </a>
      <header className="app-header">
        <div className="brand-group">
          <div className="brand-mark">
            <span className="brand-logo" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <polygon points="8,2 14,13 2,13" stroke="currentColor" strokeWidth="1.6" />
                <circle cx="8" cy="10" r="1.5" fill="currentColor" />
              </svg>
            </span>
            <h1 className="brand-title">Fulcrum</h1>
          </div>
          <span className="brand-subtitle">
            See how a {meta?.sport.shortName ?? 'NBA'} team plays with and without a player
          </span>
        </div>

        <div className="header-actions">
          <div className="segmented layout-toggle" role="group" aria-label="Layout mode">
            <button
              id="mode-workbench"
              type="button"
              aria-pressed={layoutMode === 'workbench'}
              className={layoutMode === 'workbench' ? 'active' : ''}
              onClick={() => setLayoutMode('workbench')}
            >
              Workbench
            </button>
            <button
              id="mode-card"
              type="button"
              aria-pressed={layoutMode === 'card'}
              className={layoutMode === 'card' ? 'active' : ''}
              onClick={() => setLayoutMode('card')}
            >
              Card Mode
            </button>
          </div>
          <div className="segmented" role="group" aria-label="Undo and redo">
            <button
              id="undo-btn"
              type="button"
              onClick={handleUndo}
              disabled={!canUndo(history)}
              aria-keyshortcuts="Control+Z Meta+Z"
              title="Undo last query change (Ctrl/Cmd+Z)"
            >
              Undo
            </button>
            <button
              id="redo-btn"
              type="button"
              onClick={handleRedo}
              disabled={!canRedo(history)}
              aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z"
              title="Redo (Ctrl/Cmd+Shift+Z)"
            >
              Redo
            </button>
          </div>
          <ShareButton getUrl={getShareUrl} disabled={!ast} />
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

      {urlNotice && (
        <div className="notice-banner" role="status">
          <span className="banner-text">{urlNotice}</span>
          <button type="button" className="btn btn-ghost" onClick={() => setUrlNotice(null)} aria-label="Dismiss notice">
            Dismiss
          </button>
        </div>
      )}

      <section className="query-panel" aria-label="Ask a question">
        {welcome && (
          <p className="welcome-note">
            New here? Pick an example to see how a team’s shot mix and results change with and without a teammate, or
            type your own question.
          </p>
        )}
        <QueryBar
          initialQuery={nlText}
          presets={meta?.presets ?? []}
          onSubmitNl={(q) => void handleSubmitNl(q)}
          onSelectPreset={handleSelectPreset}
          loading={loading}
          disabled={!meta}
          telemetry={telemetry}
          parse={parse}
          players={meta?.players ?? []}
          onPickSuggestion={handlePickSuggestion}
          hasAdvancedFilters={hasAdvancedFilters}
          prominentPresets={welcome || !meta}
        />
        {meta && ast && <FilterChipBar ast={ast} meta={meta} onChangeAst={handleAstChange} />}
      </section>

      {metaError && (
        <div className="error-banner" role="alert">
          <span className="banner-text">Could not load player data ({metaError}). Check that the API is running.</span>
          <button id="meta-retry-btn" type="button" className="btn" onClick={() => loadMeta()}>
            Retry
          </button>
        </div>
      )}

      <ViewTabs active={activeTab} onSelect={handleSwitchTab} />

      {error && (
        <div className="error-banner" role="alert">
          <span className="banner-text">{error}</span>
        </div>
      )}

      <div className="progress-track" aria-hidden={!loading}>
        {loading && <div className="progress-bar" />}
      </div>
      {loading && (
        <span className="loading-status" role="status">
          Updating results…
        </span>
      )}

      <main id="main-content" tabIndex={-1} aria-busy={panelBusy}>
        <div
          role="tabpanel"
          id="panel-wowy"
          aria-labelledby="tab-wowy"
          hidden={activeTab !== 'wowy'}
          className={`workspace-grid ${layoutMode === 'card' ? 'layout-card' : ''}`}
        >
          {activeTab === 'wowy' &&
            (result ? (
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
            ) : !error && !metaError ? (
              <div className="panel placeholder-panel">Loading results…</div>
            ) : null)}
        </div>

        <div role="tabpanel" id="panel-chemistry" aria-labelledby="tab-chemistry" hidden={activeTab !== 'chemistry'}>
          {activeTab === 'chemistry' &&
            (chemistry && ast ? (
              <ChemistryGraph data={chemistry} ast={ast} onToggleTeammate={handleToggleChemistryTeammate} />
            ) : !error && !metaError ? (
              <div className="panel placeholder-panel">Loading teammate chemistry…</div>
            ) : null)}
        </div>

        <div role="tabpanel" id="panel-ribbons" aria-labelledby="tab-ribbons" hidden={activeTab !== 'ribbons'}>
          {activeTab === 'ribbons' &&
            (ribbons ? (
              <StintRibbons
                data={ribbons}
                onSelectGame={handleSelectGame}
                playerNameMap={playerNameMap}
                cohortALabel={cohortLabels?.a}
                minPossessions={ast?.minPossessions}
              />
            ) : !error && !metaError ? (
              <div className="panel placeholder-panel">Loading game timeline…</div>
            ) : null)}
        </div>
      </main>

      <UndoToast
        toast={toast}
        canRedo={canRedo(history)}
        onUndo={() => {
          handleUndo();
        }}
        onRedo={() => {
          handleRedo();
        }}
        onDismiss={dismissToast}
      />
    </div>
  );
};
