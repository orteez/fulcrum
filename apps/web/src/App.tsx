import React, { useCallback, useMemo, useState } from 'react';
import { type PresetQuery } from '@fulcrum/core';
import { useQuerySession } from './hooks/useQuerySession';
import { QueryBar } from './components/QueryBar';
import { FilterChipBar } from './components/FilterChipBar';
import { WowyDeltaCourt } from './components/WowyDeltaCourt';
import { LuckSplitCard } from './components/LuckSplitCard';
import { OutlierFingerprintStrip } from './components/OutlierFingerprintStrip';
import { ChemistryGraph } from './components/ChemistryGraph';
import { StintRibbons } from './components/StintRibbons';
import { ErrorBanner } from './components/ErrorBanner';
import { ShareButton } from './components/ShareButton';
import { ExportMenu } from './components/ExportMenu';
import { UndoToast } from './components/UndoToast';
import { ViewTabs } from './components/ViewTabs';
import { DataSourceBadge } from './components/DataSourceBadge';
import { StartPanel } from './components/StartPanel';
import { exportBroadcastPng, exportBroadcastSvg } from './components/BroadcastExport';
import type { SuggestionAction } from './lib/nl-view';
import {
  selectActiveResultStale,
  selectBusy,
  selectCanRedo,
  selectCanUndo,
  selectCohortLabels,
  selectExportableResult,
  selectHasAdvancedFilters,
  selectPlayerNameMap,
  selectShareView,
  selectTabPlaceholder,
} from './lib/query-session';
import { cohortHasData } from './lib/delta-display';
import { buildShareUrl, type ViewTab } from './lib/url-sync';

/**
 * Composition root. All query/session state, async orchestration and undo history live in
 * `useQuerySession` (reducer in `lib/query-session.ts`, controller in `lib/session-controller.ts`);
 * only presentation-local state (layout mode) is kept here.
 */
export const App: React.FC = () => {
  const { state, actions } = useQuerySession();
  const [layoutMode, setLayoutMode] = useState<'workbench' | 'card'>('workbench');

  const {
    meta,
    metaError,
    ast,
    nlText,
    parse,
    activeTab,
    selectedGameId,
    loading,
    error,
    errorRequestId,
    urlNotice,
    welcome,
    toast,
    telemetry,
  } = state;
  const { wowy: result, chemistry, ribbons } = state.results;
  const canUndo = selectCanUndo(state);
  const canRedo = selectCanRedo(state);

  const placeholder = (tab: ViewTab) => {
    const text = selectTabPlaceholder(state, tab);
    return text ? <div className="panel placeholder-panel">{text}</div> : null;
  };

  const playerNameMap = useMemo(() => selectPlayerNameMap(meta), [meta]);
  const cohortLabels = useMemo(() => selectCohortLabels({ ast, meta }), [ast, meta]);
  const hasAdvancedFilters = useMemo(() => selectHasAdvancedFilters({ ast, meta }), [ast, meta]);

  const {
    changeAst: handleAstChange,
    switchTab: handleSwitchTab,
    selectGame: handleSelectGame,
    toggleChemistryTeammate: handleToggleChemistryTeammate,
    selectPreset,
    submitNl,
    stepHistory,
    dismissToast,
    dismissUrlNotice,
    loadMeta,
    startWithPlayer,
  } = actions;
  const handleUndo = useCallback(() => stepHistory('undo'), [stepHistory]);
  const handleRedo = useCallback(() => stepHistory('redo'), [stepHistory]);
  const handleSelectPreset = useCallback((preset: PresetQuery) => selectPreset(preset), [selectPreset]);
  const handlePickSuggestion = useCallback(
    (action: SuggestionAction) => void submitNl(action.rewrittenQuery),
    [submitNl],
  );

  const getShareUrl = useCallback(() => {
    const view = selectShareView({ ast, activeTab, selectedGameId });
    return view ? buildShareUrl(window.location.href, view) : window.location.href;
  }, [ast, activeTab, selectedGameId]);

  const busy = selectBusy(state);
  const panelBusy = busy;
  const stale = selectActiveResultStale(state);
  // Exports are only offered for a result computed for exactly the query on screen (never stale).
  const exportable = selectExportableResult(state);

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
          {meta && <DataSourceBadge source={meta.dataSource} />}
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
              disabled={!canUndo}
              aria-keyshortcuts="Control+Z Meta+Z"
              title="Undo last query change (Ctrl/Cmd+Z)"
            >
              Undo
            </button>
            <button
              id="redo-btn"
              type="button"
              onClick={handleRedo}
              disabled={!canRedo}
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
                disabled={!exportable}
                title={exportable ? undefined : 'Exports are available once the results match the current query'}
                onClick={() => exportable && meta && exportBroadcastSvg(exportable, meta.dataSource)}
              >
                Export SVG
              </button>
              <button
                id="export-png-btn"
                type="button"
                className="btn"
                disabled={!exportable}
                title={exportable ? undefined : 'Exports are available once the results match the current query'}
                onClick={() => exportable && meta && void exportBroadcastPng(exportable, meta.dataSource)}
              >
                Export PNG
              </button>
              <ExportMenu tab={activeTab} ast={ast} gameId={selectedGameId ?? undefined} disabled={!exportable} />
            </>
          )}
        </div>
      </header>

      {urlNotice && (
        <div className="notice-banner" role="status">
          <span className="banner-text">{urlNotice}</span>
          <button type="button" className="btn btn-ghost" onClick={dismissUrlNotice} aria-label="Dismiss notice">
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
          onSubmitNl={(q) => void submitNl(q)}
          onSelectPreset={handleSelectPreset}
          loading={busy}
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
          <button id="meta-retry-btn" type="button" className="btn" onClick={() => void loadMeta()}>
            Retry
          </button>
        </div>
      )}

      {meta && !ast && <StartPanel players={meta.players} teams={meta.teams} onStart={startWithPlayer} />}

      <ViewTabs active={activeTab} onSelect={handleSwitchTab} />

      {error && (
        <ErrorBanner message={error} requestId={errorRequestId} />
      )}

      <div className="progress-track" aria-hidden={!busy}>
        {busy && <div className="progress-bar" />}
      </div>
      {busy && (
        <span className="loading-status" role="status">
          Updating results…
        </span>
      )}
      {stale && state.results[activeTab] !== null && (
        <span className="stale-badge">
          {loading ? 'Stale: these results are for the previous query until the new one finishes' : 'Stale: these results are for an earlier query'}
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
                    cohortAEmpty={!cohortHasData(result, 'a', 'netRtg')}
                    cohortBEmpty={!cohortHasData(result, 'b', 'netRtg')}
                  />
                )}
              </>
            ) : placeholder('wowy'))}
        </div>

        <div role="tabpanel" id="panel-chemistry" aria-labelledby="tab-chemistry" hidden={activeTab !== 'chemistry'}>
          {activeTab === 'chemistry' &&
            (chemistry && ast ? (
              <ChemistryGraph data={chemistry} ast={ast} onToggleTeammate={handleToggleChemistryTeammate} />
            ) : placeholder('chemistry'))}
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
            ) : placeholder('ribbons'))}
        </div>
      </main>

      <UndoToast
        toast={toast}
        canRedo={canRedo}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onDismiss={dismissToast}
      />
    </div>
  );
};
