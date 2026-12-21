import { describe, expect, it } from 'vitest';
import type { PresetQuery } from '@fulcrum/core';
import { makeAst, makeChemistryData, makeMeta, makeQueryResult, makeRibbonData } from '../test/fixtures';
import { readViewStateFromSearch, buildShareUrl } from './url-sync';
import {
  MALFORMED_URL_NOTICE,
  createInitialSessionState,
  planHydration,
  selectActiveResultStale,
  selectActiveTabQuery,
  selectBusy,
  selectExportableResult,
  selectCanRedo,
  selectCanUndo,
  selectCohortLabels,
  selectHasAdvancedFilters,
  selectPlayerNameMap,
  selectShareView,
  selectTabPlaceholder,
  sessionReducer,
  type SessionAction,
  type SessionState,
} from './query-session';
import type { NlApiResponse } from '../api/client';
import { resultMatchesAst } from './result-freshness';

const withMurray = makeAst();
const withoutMurray = makeAst({ wowy: { withIds: [], withoutIds: ['jamal_murray'] } });
const murraySubject = makeAst({ subjectPlayerId: 'jamal_murray', wowy: { withIds: [], withoutIds: [] } });

const preset: PresetQuery = {
  id: 'p1',
  label: 'Jokic without Murray',
  description: 'Flagship example',
  nlQuery: 'Denver without Murray',
  ast: withoutMurray,
};

function metaWithPreset() {
  return { ...makeMeta(), presets: [preset] };
}

function run(state: SessionState, ...actions: SessionAction[]): SessionState {
  return actions.reduce(sessionReducer, state);
}

function hydrated(search = ''): SessionState {
  const meta = metaWithPreset();
  const plan = planHydration(meta, readViewStateFromSearch(search));
  return sessionReducer(createInitialSessionState(), { type: 'meta/loaded', meta, plan });
}

function shareSearch(ast = withMurray, tab: 'wowy' | 'chemistry' | 'ribbons' = 'wowy', gameId?: string) {
  return new URL(buildShareUrl('http://x.test/', { ast, tab, gameId })).search;
}

function nlResult(over: Partial<NlApiResponse> = {}): NlApiResponse {
  return {
    ast: withMurray,
    state: 'clear',
    needs: null,
    matchedTokens: [],
    warnings: [],
    mode: 'deterministic',
    words: [],
    unmatched: [],
    suggestions: [],
    defaultsUsed: [],
    assumptions: [],
    compileTimeMs: 1.5,
    ...over,
  };
}

describe('planHydration', () => {
  it('loads the flagship preset with the welcome note when the URL has no query', () => {
    const plan = planHydration(metaWithPreset(), readViewStateFromSearch(''));
    expect(plan.initial?.ast).toBe(preset.ast);
    expect(plan.initial?.nlText).toBe('Denver without Murray');
    expect(plan.welcome).toBe(true);
    expect(plan.urlNotice).toBeNull();
    expect(plan.queryTab).toBe('wowy');
    expect(plan.urlTab).toBeNull();
  });

  it('prefers a valid ?ast= and honours tab and game, without the welcome note', () => {
    const plan = planHydration(metaWithPreset(), readViewStateFromSearch(shareSearch(withMurray, 'ribbons', 'g1')));
    expect(plan.initial?.ast).toEqual(withMurray);
    expect(plan.initial?.nlText).toMatch(/murray/i);
    expect(plan.welcome).toBe(false);
    expect(plan.urlTab).toBe('ribbons');
    expect(plan.queryTab).toBe('ribbons');
    expect(plan.gameId).toBe('g1');
  });

  it('falls back to the preset with an explanatory notice when ?ast= is malformed', () => {
    const plan = planHydration(metaWithPreset(), readViewStateFromSearch('?ast=%%%not-an-ast'));
    expect(plan.urlNotice).toBe(MALFORMED_URL_NOTICE);
    expect(plan.initial?.ast).toBe(preset.ast);
    expect(plan.welcome).toBe(false);
  });

  it('plans no initial query when there is neither a URL query nor a preset', () => {
    const plan = planHydration(makeMeta(), readViewStateFromSearch(''));
    expect(plan.initial).toBeNull();
    expect(plan.welcome).toBe(false);
  });
});

describe('meta actions', () => {
  it('hydrates ast, nl text, history, telemetry and URL tab/game from one action', () => {
    const s = hydrated(shareSearch(withMurray, 'chemistry', 'g9'));
    expect(s.meta?.players.length).toBeGreaterThan(0);
    expect(s.ast).toEqual(withMurray);
    expect(s.activeTab).toBe('chemistry');
    expect(s.selectedGameId).toBe('g9');
    expect(s.history.present?.label).toBe('Query loaded');
    expect(selectCanUndo(s)).toBe(false);
    expect(s.telemetry.stintsCount).toBe(1);
    expect(s.welcome).toBe(false);
  });

  it('keeps the default tab when the URL names none, and records a malformed notice', () => {
    const s = hydrated('?ast=garbage');
    expect(s.activeTab).toBe('wowy');
    expect(s.urlNotice).toBe(MALFORMED_URL_NOTICE);
    expect(sessionReducer(s, { type: 'urlNotice/dismissed' }).urlNotice).toBeNull();
  });

  it('tracks metadata errors and clears them on retry', () => {
    const failed = sessionReducer(createInitialSessionState(), { type: 'meta/failed', message: 'down' });
    expect(failed.metaError).toBe('down');
    expect(sessionReducer(failed, { type: 'meta/loading' }).metaError).toBeNull();
  });
});

describe('query lifecycle', () => {
  it('stores per-tab results and clears every other tab when asked', () => {
    let s = hydrated();
    s = run(
      s,
      { type: 'query/succeeded', tab: 'wowy', data: makeQueryResult() },
      { type: 'query/succeeded', tab: 'chemistry', data: makeChemistryData() },
    );
    expect(s.results.wowy).not.toBeNull();
    expect(s.results.chemistry).not.toBeNull();

    const plain = sessionReducer(s, { type: 'query/started' });
    expect(plain.results).toBe(s.results);
    expect(plain.loading).toBe(true);

    const cleared = sessionReducer(s, { type: 'query/started', clearInactiveFor: 'chemistry' });
    expect(cleared.results.wowy).toBeNull();
    expect(cleared.results.chemistry).not.toBeNull();
    expect(cleared.results.ribbons).toBeNull();
  });

  it('mirrors queryTimeMs into telemetry and adopts the server-chosen ribbons game', () => {
    let s = hydrated();
    s = sessionReducer(s, { type: 'query/succeeded', tab: 'wowy', data: makeQueryResult() });
    expect(s.telemetry.queryTimeMs).toBe(makeQueryResult().queryTimeMs);
    const rib = makeRibbonData();
    s = sessionReducer(s, { type: 'query/succeeded', tab: 'ribbons', data: { ...rib, selectedGameId: 'g7', queryTimeMs: 9 } });
    expect(s.selectedGameId).toBe('g7');
    expect(s.telemetry.queryTimeMs).toBe(9);
    s = sessionReducer(s, { type: 'query/succeeded', tab: 'ribbons', data: { ...rib, selectedGameId: null } });
    expect(s.selectedGameId).toBeUndefined();
  });

  it('failed + settled are independent: error text stays, loading drops', () => {
    let s = sessionReducer(hydrated(), { type: 'query/started' });
    s = run(s, { type: 'query/failed', message: 'boom' }, { type: 'query/settled' });
    expect(s.error).toBe('boom');
    expect(s.loading).toBe(false);
    expect(sessionReducer(s, { type: 'query/started' }).error).toBeNull();
  });
});

describe('NL compile flow', () => {
  it('echoes the text, hides the welcome note and surfaces the parse for "Parsed as" + choices', () => {
    let s = hydrated();
    expect(s.welcome).toBe(true);
    s = sessionReducer(s, { type: 'nl/started', query: 'denver w/o murray' });
    expect(s).toMatchObject({ nlPending: true, loading: false, error: null, nlText: 'denver w/o murray', welcome: false });
    const ambiguous = nlResult({ ast: null, state: 'needs_input', needs: 'ambiguous_player', compileTimeMs: 2.5 });
    s = sessionReducer(s, { type: 'nl/parsed', result: ambiguous, query: 'denver w/o murray' });
    expect(s.parse).toEqual({ result: ambiguous, query: 'denver w/o murray' });
    expect(s.telemetry).toMatchObject({ mode: 'deterministic', compileTimeMs: 2.5 });
    // No AST was committed: nothing runs on a guessed query.
    expect(s.ast).toBe(hydrated().ast);
    expect(s.history).toEqual(hydrated().history);
  });

  it('keeps the parse visible when the NL result itself is committed, but not for other sources', () => {
    let s = sessionReducer(hydrated(), { type: 'nl/parsed', result: nlResult(), query: 'q' });
    const viaNl = sessionReducer(s, { type: 'ast/committed', ast: withMurray, source: 'nl', nlText: 'q' });
    expect(viaNl.parse).not.toBeNull();
    expect(viaNl.nlText).toBe('q');
    expect(viaNl.toast).toBeNull();
    s = sessionReducer(s, { type: 'ast/committed', ast: withoutMurray, source: 'chip' });
    expect(s.parse).toBeNull();
  });

  it('nl/failed reports and nl/settled stops loading', () => {
    const s = run(hydrated(), { type: 'nl/started', query: 'x' }, { type: 'nl/failed', message: 'nope' }, { type: 'nl/settled' });
    expect(s.error).toBe('nope');
    expect(s.nlPending).toBe(false);
  });
});

describe('ast/committed (single entry point for AST changes)', () => {
  it('records history, syncs nl text and toasts the change for chip edits', () => {
    const base = hydrated(shareSearch(withMurray));
    const s = sessionReducer(base, { type: 'ast/committed', ast: withoutMurray, source: 'chip' });
    expect(s.ast).toEqual(withoutMurray);
    expect(s.history.past).toHaveLength(1);
    expect(selectCanUndo(s)).toBe(true);
    expect(s.nlText).toBe(s.history.present?.nlText);
    expect(s.toast).toEqual({ id: 1, message: s.history.present?.label });
    expect(s.toast?.message).toMatch(/murray/i);
    expect(s.welcome).toBe(false);
  });

  it('toasts chemistry clicks but leaves the welcome note alone; presets clear it silently', () => {
    const base = hydrated();
    expect(base.welcome).toBe(true);
    const chem = sessionReducer(base, { type: 'ast/committed', ast: withMurray, source: 'chemistry' });
    expect(chem.toast).not.toBeNull();
    expect(chem.welcome).toBe(true);
    const pre = sessionReducer(base, { type: 'ast/committed', ast: withMurray, source: 'preset', nlText: 'p' });
    expect(pre.toast).toBeNull();
    expect(pre.welcome).toBe(false);
    expect(pre.telemetry).toMatchObject({ mode: 'preset', compileTimeMs: 0 });
    expect(pre.nlText).toBe('p');
  });

  it('does not create an undo step for an identical AST, and increments toast ids', () => {
    const base = hydrated();
    const same = sessionReducer(base, { type: 'ast/committed', ast: preset.ast, source: 'chip' });
    expect(same.history.past).toHaveLength(0);
    const again = sessionReducer(same, { type: 'ast/committed', ast: withMurray, source: 'chip' });
    expect(again.toast?.id).toBe(2);
  });

  it('resets the selected game only when the subject changes', () => {
    let s = hydrated(shareSearch(withMurray, 'ribbons', 'g1'));
    s = sessionReducer(s, { type: 'ast/committed', ast: withoutMurray, source: 'chip' });
    expect(s.selectedGameId).toBe('g1');
    s = sessionReducer(s, { type: 'ast/committed', ast: murraySubject, source: 'chip' });
    expect(s.selectedGameId).toBeUndefined();
  });
});

describe('history/step', () => {
  it('undo and redo restore ast + nl text, drop the parse and announce the step', () => {
    let s = hydrated(shareSearch(withMurray));
    s = sessionReducer(s, { type: 'nl/parsed', result: nlResult(), query: 'q' });
    s = sessionReducer(s, { type: 'ast/committed', ast: withoutMurray, source: 'chip' });
    const changeLabel = s.history.present?.label;

    const undone = sessionReducer(s, { type: 'history/step', direction: 'undo' });
    expect(undone.ast).toEqual(withMurray);
    expect(undone.nlText).toBe(undone.history.present?.nlText);
    expect(undone.parse).toBeNull();
    expect(undone.toast?.message).toBe(`Undid: ${changeLabel}`);
    expect(selectCanRedo(undone)).toBe(true);

    const redone = sessionReducer(undone, { type: 'history/step', direction: 'redo' });
    expect(redone.ast).toEqual(withoutMurray);
    expect(redone.toast?.message).toBe(`Redid: ${changeLabel}`);
    expect(selectCanRedo(redone)).toBe(false);
  });

  it('returns the identical state object when there is nothing to undo or redo', () => {
    const s = hydrated();
    expect(sessionReducer(s, { type: 'history/step', direction: 'undo' })).toBe(s);
    expect(sessionReducer(s, { type: 'history/step', direction: 'redo' })).toBe(s);
  });

  it('resets the selected game when undo changes the subject', () => {
    let s = hydrated(shareSearch(withMurray, 'ribbons', 'g1'));
    s = sessionReducer(s, { type: 'ast/committed', ast: murraySubject, source: 'chip' });
    s = sessionReducer(s, { type: 'game/selected', gameId: 'g2' });
    const undone = sessionReducer(s, { type: 'history/step', direction: 'undo' });
    expect(undone.selectedGameId).toBeUndefined();
  });
});

describe('tabs, toast and selectors', () => {
  it('switches tabs, selects games and dismisses the toast', () => {
    let s = hydrated();
    s = run(s, { type: 'tab/switched', tab: 'ribbons' }, { type: 'game/selected', gameId: 'g3' });
    expect(s.activeTab).toBe('ribbons');
    expect(s.selectedGameId).toBe('g3');
    s = run(s, { type: 'ast/committed', ast: withMurray, source: 'chip' }, { type: 'toast/dismissed' });
    expect(s.toast).toBeNull();
  });

  it('selectActiveTabQuery only forwards a game id for the ribbons tab', () => {
    let s = hydrated();
    s = sessionReducer(s, { type: 'game/selected', gameId: 'g3' });
    expect(selectActiveTabQuery(s)).toMatchObject({ tab: 'wowy', gameId: undefined });
    s = sessionReducer(s, { type: 'tab/switched', tab: 'ribbons' });
    expect(selectActiveTabQuery(s)).toMatchObject({ tab: 'ribbons', gameId: 'g3' });
    expect(selectActiveTabQuery(createInitialSessionState())).toBeNull();
  });

  it('selectShareView / labels / advanced-filter flag / name map derive from state', () => {
    const s = hydrated(shareSearch(withMurray, 'chemistry', 'g1'));
    expect(selectShareView(s)).toEqual({ ast: withMurray, tab: 'chemistry', gameId: 'g1' });
    expect(selectShareView(createInitialSessionState())).toBeNull();
    expect(selectCohortLabels(s)).not.toBeNull();
    expect(selectCohortLabels(createInitialSessionState())).toBeNull();
    expect(selectHasAdvancedFilters(s)).toBe(false);
    expect(selectHasAdvancedFilters(createInitialSessionState())).toBe(false);
    expect(selectPlayerNameMap(s.meta).get('jamal_murray')).toBeTruthy();
    expect(selectPlayerNameMap(null).size).toBe(0);
  });

  it('selectTabPlaceholder shows loading text only while a tab has no data and no error', () => {
    let s = hydrated();
    expect(selectTabPlaceholder(s, 'wowy')).toBe('Loading results…');
    expect(selectTabPlaceholder(s, 'chemistry')).toBe('Loading teammate chemistry…');
    expect(selectTabPlaceholder(s, 'ribbons')).toBe('Loading game timeline…');
    s = sessionReducer(s, { type: 'query/succeeded', tab: 'wowy', data: makeQueryResult() });
    expect(selectTabPlaceholder(s, 'wowy')).toBeNull();
    s = sessionReducer(s, { type: 'query/failed', message: 'x' });
    expect(selectTabPlaceholder(s, 'chemistry')).toBeNull();
  });
});

describe('stale results (finding 7)', () => {
  it('query/failed with a tab clears that tab slot so old results never sit under new chips', () => {
    let s = hydrated();
    s = run(
      s,
      { type: 'query/succeeded', tab: 'wowy', data: makeQueryResult() },
      { type: 'query/succeeded', tab: 'chemistry', data: makeChemistryData() },
      { type: 'query/failed', message: 'boom', tab: 'wowy' },
    );
    expect(s.results.wowy).toBeNull();
    expect(s.results.chemistry).not.toBeNull();
    expect(s.error).toBe('boom');
  });

  it('selectExportableResult only offers a result computed for the AST on screen and never while loading', () => {
    const result = makeQueryResult();
    let s = hydrated();
    s = { ...s, ast: result.ast };
    s = sessionReducer(s, { type: 'query/succeeded', tab: 'wowy', data: result });
    expect(selectExportableResult(s)).toBe(result);
    expect(selectActiveResultStale(s)).toBe(false);

    // A chip edit commits a new AST; the old result stays visible until the response arrives, but is stale.
    const edited = sessionReducer(s, { type: 'ast/committed', ast: withoutMurray, source: 'chip' });
    expect(edited.results.wowy).toBe(result);
    expect(selectExportableResult(edited)).toBeNull();
    expect(selectActiveResultStale(edited)).toBe(true);

    // Undo back to the matching AST while a request is loading: still stale and not exportable.
    const loading = sessionReducer(s, { type: 'query/started' });
    expect(selectExportableResult(loading)).toBeNull();
    expect(selectActiveResultStale(loading)).toBe(true);
  });

  it('resultMatchesAst ignores key order, display meta and wowy id order', () => {
    const a = makeAst({ wowy: { withIds: ['a_b', 'c_d'], withoutIds: [] } });
    const reordered = JSON.parse(JSON.stringify({ ...a, meta: { nlQuery: 'x' } })) as typeof a;
    reordered.wowy = { withIds: ['c_d', 'a_b'], withoutIds: [] };
    expect(resultMatchesAst(a, reordered)).toBe(true);
    expect(resultMatchesAst(a, makeAst({ wowy: { withIds: ['a_b'], withoutIds: [] } }))).toBe(false);
  });

  it('NL pending is tracked apart from tab loading; selectBusy covers both', () => {
    let s = sessionReducer(hydrated(), { type: 'nl/started', query: 'q' });
    expect(selectBusy(s)).toBe(true);
    s = sessionReducer(s, { type: 'query/started' });
    s = sessionReducer(s, { type: 'nl/settled' });
    expect(s.loading).toBe(true);
    expect(selectBusy(s)).toBe(true);
    s = sessionReducer(s, { type: 'query/settled' });
    expect(selectBusy(s)).toBe(false);
  });
});
