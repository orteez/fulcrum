import {
  QueryASTSchema,
  type ChemistryGraphData,
  type MetaResponse,
  type PresetQuery,
  type QueryAST,
  type QueryResult,
  type StintRibbonData,
} from '@fulcrum/core';
import { ApiError, type NlApiResponse } from '../api/client';
import {
  createInitialSessionState,
  planHydration,
  selectActiveTabQuery,
  sessionReducer,
  type ChangeSource,
  type SessionAction,
  type SessionState,
} from './query-session';
import { createRequestGuard, type GuardedRequest, type RequestGuard } from './request-guard';
import { readViewStateFromSearch, type ViewTab } from './url-sync';
import { cycleChemistryTeammate } from './wowy-toggle';

const requestIdOf = (err: unknown): string | null => (err instanceof ApiError ? err.requestId : null);

/** The network surface the session needs; injected so the whole async flow is testable in node. */
export interface SessionApi {
  fetchMeta(sport: string): Promise<MetaResponse>;
  compileNlQuery(query: string, sport: string, signal: AbortSignal): Promise<NlApiResponse>;
  executeQueryAst(ast: QueryAST, signal: AbortSignal): Promise<QueryResult>;
  fetchChemistryGraph(ast: QueryAST, signal: AbortSignal): Promise<ChemistryGraphData>;
  fetchStintRibbons(
    ast: QueryAST,
    gameId: string | undefined,
    signal: AbortSignal,
  ): Promise<StintRibbonData>;
}

export interface SessionControllerDeps {
  api: SessionApi;
  /** Read lazily when metadata resolves (same moment the original `window.location.search` was read). */
  getSearch: () => string;
  sport?: string;
  /** Guards tab queries (WOWY / chemistry / ribbons). */
  guard?: RequestGuard;
  /** Guards NL compiles. Separate so a parse never aborts a tab query and a tab switch never aborts a parse. */
  nlGuard?: RequestGuard;
}

export interface SessionController {
  getState(): SessionState;
  subscribe(listener: () => void): () => void;
  /** Fetches metadata and hydrates from the URL/preset; returns a canceller (effect cleanup). */
  loadMeta(): () => void;
  submitNl(query: string): Promise<void>;
  /** Filter-chip edit. */
  changeAst(next: QueryAST): void;
  selectPreset(preset: PresetQuery): void;
  /** The user picked a subject on the start panel (never chosen for them): ON/OFF split. */
  startWithPlayer(playerId: string): void;
  toggleChemistryTeammate(playerId: string): void;
  /** Undo/redo have exactly one entry point (ADR-0020): buttons, toast and keyboard all call this. */
  stepHistory(direction: 'undo' | 'redo'): void;
  switchTab(tab: ViewTab): void;
  selectGame(gameId: string): void;
  dismissToast(): void;
  dismissUrlNotice(): void;
  /** Aborts the in-flight request (unmount). */
  dispose(): void;
}

/**
 * Hook-free owner of the session state machine: applies `sessionReducer` synchronously (so effects always
 * read the newest state), notifies subscribers, and runs every fetch through one `createRequestGuard`
 * (monotonic id + AbortController). Superseded or aborted requests never touch state.
 */
export function createSessionController(deps: SessionControllerDeps): SessionController {
  const { api, getSearch, sport = 'nba' } = deps;
  const guard = deps.guard ?? createRequestGuard();
  const nlGuard = deps.nlGuard ?? createRequestGuard();
  let state = createInitialSessionState();
  const listeners = new Set<() => void>();

  const dispatch = (action: SessionAction): SessionState => {
    const next = sessionReducer(state, action);
    if (next !== state) {
      state = next;
      for (const l of [...listeners]) l();
    }
    return state;
  };

  async function executeTabRequest(
    ast: QueryAST,
    tab: ViewTab,
    gameId: string | undefined,
    req: GuardedRequest,
  ): Promise<void> {
    const { signal } = req;
    if (tab === 'wowy') {
      const data = await api.executeQueryAst(ast, signal);
      if (req.isStale()) return;
      dispatch({ type: 'query/succeeded', tab, data });
    } else if (tab === 'chemistry') {
      const data = await api.fetchChemistryGraph(ast, signal);
      if (req.isStale()) return;
      dispatch({ type: 'query/succeeded', tab, data });
    } else {
      const data = await api.fetchStintRibbons(ast, gameId, signal);
      if (req.isStale()) return;
      dispatch({ type: 'query/succeeded', tab, data });
    }
  }

  async function runTabQueries(
    ast: QueryAST,
    tab: ViewTab,
    gameId?: string,
    clearInactiveTabs = false,
  ): Promise<void> {
    const req = guard.begin();
    dispatch(
      clearInactiveTabs
        ? { type: 'query/started', clearInactiveFor: tab }
        : { type: 'query/started' },
    );
    try {
      await executeTabRequest(ast, tab, gameId, req);
    } catch (err) {
      if (req.shouldReportError(err)) {
        dispatch({
          type: 'query/failed',
          message: err instanceof Error ? err.message : 'Query failed',
          tab,
          requestId: requestIdOf(err),
        });
      }
    } finally {
      if (req.isCurrent()) dispatch({ type: 'query/settled' });
    }
  }

  /** Re-queries the (new) current ast on the current tab after the reducer applied a change. */
  function requeryActive(): void {
    const q = selectActiveTabQuery(state);
    if (q) void runTabQueries(q.ast, q.tab, q.gameId, true);
  }

  function commitAst(next: QueryAST, source: ChangeSource, nlText?: string): void {
    // A later chip/preset/undo edit wins over an NL compile still in flight (it would overwrite the edit).
    if (source !== 'nl') nlGuard.abort();
    dispatch(nlText === undefined
      ? { type: 'ast/committed', ast: next, source }
      : { type: 'ast/committed', ast: next, source, nlText });
    requeryActive();
  }

  async function submitNl(query: string): Promise<void> {
    const req = nlGuard.begin();
    dispatch({ type: 'nl/started', query });
    try {
      const compiled = await api.compileNlQuery(query, sport, req.signal);
      if (req.isStale()) return;
      dispatch({ type: 'nl/parsed', result: compiled, query });
      // Never run a guessed query: with no/ambiguous subject the user must answer first.
      if (!compiled.ast) return;
      commitAst(compiled.ast, 'nl', query);
    } catch (err) {
      if (req.shouldReportError(err)) {
        dispatch({
          type: 'nl/failed',
          message: err instanceof Error ? err.message : 'NL compilation failed',
          requestId: requestIdOf(err),
        });
      }
    } finally {
      if (req.isCurrent()) dispatch({ type: 'nl/settled' });
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    loadMeta() {
      dispatch({ type: 'meta/loading' });
      let cancelled = false;
      api
        .fetchMeta(sport)
        .then((meta) => {
          if (cancelled) return;
          const plan = planHydration(meta, readViewStateFromSearch(getSearch()));
          dispatch({ type: 'meta/loaded', meta, plan });
          if (plan.initial) {
            void runTabQueries(plan.initial.ast, plan.queryTab, plan.gameId ?? undefined);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            dispatch({
              type: 'meta/failed',
              message: err instanceof Error ? err.message : 'Failed to initialize',
            });
          }
        });
      return () => {
        cancelled = true;
      };
    },

    submitNl,
    changeAst: (next) => commitAst(next, 'chip'),
    selectPreset: (preset) => commitAst(preset.ast, 'preset', preset.nlQuery),
    startWithPlayer: (subjectPlayerId) =>
      commitAst(QueryASTSchema.parse({ version: 1, sport, subjectPlayerId, wowy: { withIds: [], withoutIds: [] } }), 'chip'),

    toggleChemistryTeammate(playerId) {
      const current = state.ast;
      if (!current) return;
      commitAst(cycleChemistryTeammate(current, playerId), 'chemistry');
    },

    stepHistory(direction) {
      const before = state;
      if (dispatch({ type: 'history/step', direction }) === before) return;
      nlGuard.abort();
      requeryActive();
    },

    switchTab(tab) {
      dispatch({ type: 'tab/switched', tab });
      const q = selectActiveTabQuery(state);
      if (q) void runTabQueries(q.ast, q.tab, q.gameId);
    },

    selectGame(gameId) {
      dispatch({ type: 'game/selected', gameId });
      if (state.ast) void runTabQueries(state.ast, 'ribbons', gameId);
    },

    dismissToast: () => void dispatch({ type: 'toast/dismissed' }),
    dismissUrlNotice: () => void dispatch({ type: 'urlNotice/dismissed' }),
    dispose: () => {
      guard.abort();
      nlGuard.abort();
    },
  };
}
