import type {
  ChemistryGraphData,
  MetaResponse,
  PlayerMeta,
  QueryAST,
  QueryResult,
  StintRibbonData,
} from '@fulcrum/core';
import type { NlApiResponse } from '../api/client';
import type { ToastState } from '../components/UndoToast';
import { astToNlText, cohortLabelsFromAst, describeAstChange, type CohortLabels } from './ast-text';
import {
  canRedo,
  canUndo,
  createHistory,
  pushHistory,
  redoHistory,
  undoHistory,
  type AstHistory,
} from './ast-history';
import { resultMatchesAst } from './result-freshness';
import type { UrlViewState, ViewTab } from './url-sync';

/**
 * Hook-free query/session state for the whole app: one immutable state object, a closed set of
 * actions and a pure reducer (ADR-0023). Every transition that used to live in `App.tsx` `setState`
 * calls is a single action here, so it can be unit-tested in node without a DOM. Async orchestration
 * (race guard, abort, fetches) lives in `session-controller.ts`; React binding in `useQuerySession`.
 */

export type ChangeSource = 'chip' | 'chemistry' | 'nl' | 'preset' | 'history';

export interface QueryTelemetry {
  mode?: string;
  compileTimeMs?: number;
  queryTimeMs?: number;
  stintsCount?: number;
}

/** Last NL compile outcome, kept so the "Parsed as" panel and ambiguity choices stay visible. */
export interface NlParse {
  result: NlApiResponse;
  query: string;
}

/** Per-tab results; only the active tab's slot is populated (the others are cleared on AST change). */
export interface TabResults {
  wowy: QueryResult | null;
  chemistry: ChemistryGraphData | null;
  ribbons: StintRibbonData | null;
}

export interface SessionState {
  meta: MetaResponse | null;
  metaError: string | null;
  ast: QueryAST | null;
  nlText: string;
  parse: NlParse | null;
  results: TabResults;
  activeTab: ViewTab;
  selectedGameId: string | undefined;
  /** A tab query (WOWY / chemistry / ribbons) is in flight. */
  loading: boolean;
  /** An NL compile is in flight; tracked apart from `loading` because it has its own request guard. */
  nlPending: boolean;
  error: string | null;
  /** `x-request-id` of the failed API call (ADR-0015), shown in the banner for correlating with server logs. */
  errorRequestId: string | null;
  urlNotice: string | null;
  welcome: boolean;
  toast: ToastState | null;
  toastSeq: number;
  history: AstHistory;
  telemetry: QueryTelemetry;
}

export function createInitialSessionState(): SessionState {
  return {
    meta: null,
    metaError: null,
    ast: null,
    nlText: '',
    parse: null,
    results: { wowy: null, chemistry: null, ribbons: null },
    activeTab: 'wowy',
    selectedGameId: undefined,
    loading: false,
    nlPending: false,
    error: null,
    errorRequestId: null,
    urlNotice: null,
    welcome: false,
    toast: null,
    toastSeq: 0,
    history: createHistory(),
    telemetry: {},
  };
}

export const MALFORMED_URL_NOTICE =
  'The query in this link could not be read, so the example below was loaded instead. Ask the sender to share the link again.';
/** Same failure on a dataset with no usable example: nothing was loaded, so do not claim otherwise. */
export const MALFORMED_URL_NO_EXAMPLE_NOTICE =
  'The query in this link could not be read. Ask the sender to share it again, or choose a player below.';

/** What the first page load should do once metadata arrives (pure; derived from the URL + presets). */
export interface HydrationPlan {
  urlNotice: string | null;
  /** Tab named by `?tab=`; null keeps the current one. */
  urlTab: ViewTab | null;
  /** Tab the first query runs against (`?tab=` or WOWY). */
  queryTab: ViewTab;
  gameId: string | null;
  /** The query to load: `?ast=` first, else the flagship preset; null when neither exists. */
  initial: { ast: QueryAST; nlText: string } | null;
  welcome: boolean;
}

export function planHydration(meta: MetaResponse, fromUrl: UrlViewState): HydrationPlan {
  const preset = meta.presets[0];
  const initialAst = fromUrl.ast ?? preset?.ast;
  const nlText = fromUrl.ast?.meta?.nlQuery ??
    (fromUrl.ast ? astToNlText(fromUrl.ast, meta.players).text : (preset?.nlQuery ?? ''));
  return {
    urlNotice:
      fromUrl.astStatus === 'malformed' ? (initialAst ? MALFORMED_URL_NOTICE : MALFORMED_URL_NO_EXAMPLE_NOTICE) : null,
    urlTab: fromUrl.tab,
    queryTab: fromUrl.tab ?? 'wowy',
    gameId: fromUrl.gameId,
    initial: initialAst ? { ast: initialAst, nlText } : null,
    welcome: initialAst ? fromUrl.astStatus === 'absent' : false,
  };
}

export type TabResultPayload =
  | { tab: 'wowy'; data: QueryResult }
  | { tab: 'chemistry'; data: ChemistryGraphData }
  | { tab: 'ribbons'; data: StintRibbonData };

export type SessionAction =
  | { type: 'meta/loading' }
  | { type: 'meta/failed'; message: string }
  | { type: 'meta/loaded'; meta: MetaResponse; plan: HydrationPlan }
  | { type: 'urlNotice/dismissed' }
  /** A tab query started. `clearInactiveFor` drops results of every other tab (AST just changed). */
  | { type: 'query/started'; clearInactiveFor?: ViewTab }
  | ({ type: 'query/succeeded' } & TabResultPayload)
  /** `tab` names the failed request's tab: its slot is cleared so stale results never sit under new chips. */
  | { type: 'query/failed'; message: string; tab?: ViewTab; requestId?: string | null }
  | { type: 'query/settled' }
  | { type: 'nl/started'; query: string }
  | { type: 'nl/parsed'; result: NlApiResponse; query: string }
  | { type: 'nl/failed'; message: string; requestId?: string | null }
  | { type: 'nl/settled' }
  /** The single entry point for every AST change (chips, chemistry, NL, presets). Records undo history. */
  | { type: 'ast/committed'; ast: QueryAST; source: ChangeSource; nlText?: string }
  | { type: 'history/step'; direction: 'undo' | 'redo' }
  | { type: 'tab/switched'; tab: ViewTab }
  | { type: 'game/selected'; gameId: string }
  | { type: 'toast/dismissed' };

function withToast(state: SessionState, message: string): SessionState {
  const id = state.toastSeq + 1;
  return { ...state, toastSeq: id, toast: { id, message } };
}

function playersOf(state: SessionState): readonly PlayerMeta[] {
  return state.meta?.players ?? [];
}

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case 'meta/loading':
      return { ...state, metaError: null };

    case 'meta/failed':
      return { ...state, metaError: action.message };

    case 'meta/loaded': {
      const { meta, plan } = action;
      let next: SessionState = {
        ...state,
        meta,
        telemetry: { ...state.telemetry, stintsCount: meta.dataset.stints },
      };
      if (plan.urlNotice) next = { ...next, urlNotice: plan.urlNotice };
      if (plan.urlTab) next = { ...next, activeTab: plan.urlTab };
      if (plan.gameId) next = { ...next, selectedGameId: plan.gameId };
      if (plan.initial) {
        next = {
          ...next,
          ast: plan.initial.ast,
          nlText: plan.initial.nlText,
          history: createHistory({
            ast: plan.initial.ast,
            nlText: plan.initial.nlText,
            label: 'Query loaded',
          }),
          welcome: plan.welcome,
        };
      }
      return next;
    }

    case 'urlNotice/dismissed':
      return state.urlNotice === null ? state : { ...state, urlNotice: null };

    case 'query/started': {
      const tab = action.clearInactiveFor;
      const results: TabResults = tab
        ? {
            wowy: tab === 'wowy' ? state.results.wowy : null,
            chemistry: tab === 'chemistry' ? state.results.chemistry : null,
            ribbons: tab === 'ribbons' ? state.results.ribbons : null,
          }
        : state.results;
      return { ...state, results, loading: true, error: null, errorRequestId: null };
    }

    case 'query/succeeded': {
      const results = { ...state.results, [action.tab]: action.data } as TabResults;
      const telemetry = { ...state.telemetry, queryTimeMs: action.data.queryTimeMs };
      if (action.tab === 'ribbons') {
        return {
          ...state,
          results,
          telemetry,
          selectedGameId: action.data.selectedGameId ?? undefined,
        };
      }
      return { ...state, results, telemetry };
    }

    case 'query/failed': {
      const results: TabResults = action.tab
        ? { ...state.results, [action.tab]: null }
        : state.results;
      return { ...state, results, error: action.message, errorRequestId: action.requestId ?? null };
    }

    case 'nl/failed':
      return { ...state, error: action.message, errorRequestId: action.requestId ?? null };

    case 'query/settled':
      return state.loading ? { ...state, loading: false } : state;

    case 'nl/settled':
      return state.nlPending ? { ...state, nlPending: false } : state;

    case 'nl/started':
      return { ...state, nlPending: true, error: null, errorRequestId: null, nlText: action.query, welcome: false };

    case 'nl/parsed':
      return {
        ...state,
        parse: { result: action.result, query: action.query },
        telemetry: {
          ...state.telemetry,
          mode: action.result.mode,
          compileTimeMs: action.result.compileTimeMs,
        },
      };

    case 'ast/committed': {
      const players = playersOf(state);
      const prev = state.ast;
      const next = action.ast;
      const label = describeAstChange(prev, next, players);
      const text = action.nlText ?? astToNlText(next, players).text;
      const subjectChanged = next.subjectPlayerId !== prev?.subjectPlayerId;

      let out: SessionState = {
        ...state,
        ast: next,
        nlText: text,
        history: pushHistory(state.history, { ast: next, nlText: text, label }),
        selectedGameId: subjectChanged ? undefined : state.selectedGameId,
      };
      // Chips / chemistry / presets supersede whatever the last NL parse said; NL keeps its parse visible.
      if (action.source !== 'nl') out = { ...out, parse: null };
      if (action.source === 'chip' || action.source === 'preset') out = { ...out, welcome: false };
      if (action.source === 'preset') {
        out = { ...out, telemetry: { ...out.telemetry, mode: 'preset', compileTimeMs: 0 } };
      }
      if (action.source === 'chemistry' || action.source === 'chip') out = withToast(out, label);
      return out;
    }

    case 'history/step': {
      const step =
        action.direction === 'undo' ? undoHistory(state.history) : redoHistory(state.history);
      if (!step) return state; // same reference: nothing to do (callers use this to skip the re-query)
      const leaving = state.history.present;
      const entry = step.entry;
      const subjectChanged = state.ast !== null && entry.ast.subjectPlayerId !== state.ast.subjectPlayerId;
      const out: SessionState = {
        ...state,
        history: step.history,
        ast: entry.ast,
        nlText: entry.nlText,
        parse: null,
        selectedGameId: subjectChanged ? undefined : state.selectedGameId,
      };
      return withToast(
        out,
        action.direction === 'undo'
          ? `Undid: ${leaving?.label ?? 'last change'}`
          : `Redid: ${entry.label}`,
      );
    }

    case 'tab/switched':
      return { ...state, activeTab: action.tab };

    case 'game/selected':
      return { ...state, selectedGameId: action.gameId };

    case 'toast/dismissed':
      return state.toast === null ? state : { ...state, toast: null };
  }
}

// ---------------------------------------------------------------------------------------------
// Selectors (pure, derived from state only)
// ---------------------------------------------------------------------------------------------

/** Anything in flight (tab query or NL compile): drives the progress bar, `aria-busy` and disabled inputs. */
export const selectBusy = (state: Pick<SessionState, 'loading' | 'nlPending'>): boolean =>
  state.loading || state.nlPending;

export const selectCanUndo = (state: SessionState): boolean => canUndo(state.history);
export const selectCanRedo = (state: SessionState): boolean => canRedo(state.history);

export function selectPlayerNameMap(meta: MetaResponse | null): Map<string, string> {
  const m = new Map<string, string>();
  for (const p of meta?.players ?? []) m.set(p.id, p.shortName);
  return m;
}

export function selectCohortLabels(state: Pick<SessionState, 'ast' | 'meta'>): CohortLabels | null {
  return state.ast && state.meta ? cohortLabelsFromAst(state.ast, state.meta.players) : null;
}

export function selectHasAdvancedFilters(state: Pick<SessionState, 'ast' | 'meta'>): boolean {
  return state.ast && state.meta ? !astToNlText(state.ast, state.meta.players).lossless : false;
}

/** The state that must travel in the address bar / share link, or null before a query exists. */
export function selectShareView(
  state: Pick<SessionState, 'ast' | 'activeTab' | 'selectedGameId'>,
): { ast: QueryAST; tab: ViewTab; gameId: string | undefined } | null {
  return state.ast
    ? { ast: state.ast, tab: state.activeTab, gameId: state.selectedGameId }
    : null;
}

export interface TabQuery {
  ast: QueryAST;
  tab: ViewTab;
  /** Only the ribbons endpoint takes a game id. */
  gameId: string | undefined;
}

/** What to (re)query for the current ast + active tab, or null before the first query exists. */
export function selectActiveTabQuery(state: SessionState): TabQuery | null {
  if (!state.ast) return null;
  return {
    ast: state.ast,
    tab: state.activeTab,
    gameId: state.activeTab === 'ribbons' ? state.selectedGameId : undefined,
  };
}

/** The placeholder text a tab shows while its result is absent, or null when it should render nothing. */
export function selectTabPlaceholder(state: SessionState, tab: ViewTab): string | null {
  const hasData =
    tab === 'wowy'
      ? state.results.wowy !== null
      : tab === 'chemistry'
        ? state.results.chemistry !== null && state.ast !== null
        : state.results.ribbons !== null;
  // With metadata but no query (no preset fits the roster) nothing is loading: the start panel speaks.
  if (hasData || state.error || state.metaError || (state.meta && !state.ast)) return null;
  return tab === 'wowy'
    ? 'Loading results…'
    : tab === 'chemistry'
      ? 'Loading teammate chemistry…'
      : 'Loading game timeline…';
}

/**
 * Whether the active tab's visible result is out of date: a request is in flight, or (WOWY, the only
 * result that echoes its AST) the result was computed for a different query than the one on screen.
 */
export function selectActiveResultStale(state: SessionState): boolean {
  if (state.loading) return true;
  if (state.activeTab === 'wowy' && state.results.wowy && state.ast) {
    return !resultMatchesAst(state.results.wowy.ast, state.ast);
  }
  return false;
}

/** Exports are only offered for a WOWY result that was computed for exactly the query on screen. */
export function selectExportableResult(state: SessionState): QueryResult | null {
  const r = state.results.wowy;
  if (!r || !state.ast || state.loading) return null;
  return resultMatchesAst(r.ast, state.ast) ? r : null;
}
