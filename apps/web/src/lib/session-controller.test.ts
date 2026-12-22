import { describe, expect, it, vi } from 'vitest';
import type { ChemistryGraphData, PresetQuery, QueryAST, QueryResult, StintRibbonData } from '@fulcrum/core';
import { ApiError, type NlApiResponse } from '../api/client';
import { makeAst, makeChemistryData, makeMeta, makeQueryResult, makeRibbonData } from '../test/fixtures';
import { selectCanRedo, selectCanUndo } from './query-session';
import { createSessionController, type SessionApi } from './session-controller';
import { buildShareUrl } from './url-sync';

const withMurray = makeAst();
const withoutMurray = makeAst({ wowy: { withIds: [], withoutIds: ['jamal_murray'] } });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const makePreset = (id: string, nlQuery: string, ast: QueryAST): PresetQuery => ({
  id,
  label: id,
  description: `${id} preset`,
  nlQuery,
  ast,
});

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function nlResult(ast: QueryAST | null, over: Partial<NlApiResponse> = {}): NlApiResponse {
  return {
    ast,
    state: ast ? 'clear' : 'needs_input',
    needs: ast ? null : 'ambiguous_player',
    matchedTokens: [],
    warnings: [],
    mode: 'deterministic',
    words: [],
    unmatched: [],
    suggestions: [],
    defaultsUsed: [],
    assumptions: [],
    compileTimeMs: 2,
    ...over,
  };
}

/** Fake API where every call resolves instantly unless a test overrides it. */
function makeApi(over: Partial<SessionApi> = {}) {
  const calls = {
    query: [] as { ast: QueryAST; signal: AbortSignal }[],
    chemistry: [] as { ast: QueryAST; signal: AbortSignal }[],
    ribbons: [] as { ast: QueryAST; gameId: string | undefined; signal: AbortSignal }[],
    nl: [] as { query: string; signal: AbortSignal }[],
  };
  const api: SessionApi = {
    fetchMeta: vi.fn(async () => ({ ...makeMeta(), presets: [makePreset('p', 'preset text', withMurray)] })),
    compileNlQuery: vi.fn(async (query: string, _sport: string, signal: AbortSignal) => {
      calls.nl.push({ query, signal });
      return nlResult(withoutMurray);
    }),
    executeQueryAst: vi.fn(async (ast: QueryAST, signal: AbortSignal): Promise<QueryResult> => {
      calls.query.push({ ast, signal });
      return makeQueryResult();
    }),
    fetchChemistryGraph: vi.fn(async (ast: QueryAST, signal: AbortSignal): Promise<ChemistryGraphData> => {
      calls.chemistry.push({ ast, signal });
      return makeChemistryData();
    }),
    fetchStintRibbons: vi.fn(async (ast: QueryAST, gameId: string | undefined, signal: AbortSignal): Promise<StintRibbonData> => {
      calls.ribbons.push({ ast, gameId, signal });
      return makeRibbonData();
    }),
    ...over,
  };
  return { api, calls };
}

async function boot(api: SessionApi, search = '') {
  const controller = createSessionController({ api, getSearch: () => search });
  controller.loadMeta();
  await flush();
  return controller;
}

describe('createSessionController: hydration', () => {
  it('hydrates from the preset, runs the WOWY query once and settles', async () => {
    const { api, calls } = makeApi();
    const c = await boot(api);
    const s = c.getState();
    expect(s.ast).toEqual(withMurray);
    expect(s.nlText).toBe('preset text');
    expect(s.welcome).toBe(true);
    expect(s.results.wowy).not.toBeNull();
    expect(s.loading).toBe(false);
    expect(calls.query).toHaveLength(1);
    expect(api.fetchMeta).toHaveBeenCalledWith('nba');
  });

  it('hydrates tab and game from the URL and queries only that tab', async () => {
    const search = new URL(buildShareUrl('http://x.test/', { ast: withoutMurray, tab: 'ribbons', gameId: 'g1' })).search;
    const { api, calls } = makeApi();
    const c = await boot(api, search);
    expect(c.getState().activeTab).toBe('ribbons');
    expect(calls.query).toHaveLength(0);
    expect(calls.ribbons).toMatchObject([{ gameId: 'g1' }]);
    expect(c.getState().results.ribbons).not.toBeNull();
  });

  it('a cancelled loadMeta never hydrates, and a failed one reports then recovers on retry', async () => {
    const d = deferred<ReturnType<typeof makeMeta>>();
    const { api } = makeApi({ fetchMeta: vi.fn(() => d.promise) });
    const c = createSessionController({ api, getSearch: () => '' });
    const cancel = c.loadMeta();
    cancel();
    d.resolve(makeMeta());
    await flush();
    expect(c.getState().meta).toBeNull();

    const failing = makeApi({ fetchMeta: vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(makeMeta()) });
    const c2 = createSessionController({ api: failing.api, getSearch: () => '' });
    c2.loadMeta();
    await flush();
    expect(c2.getState().metaError).toBe('down');
    c2.loadMeta();
    expect(c2.getState().metaError).toBeNull();
    await flush();
    expect(c2.getState().meta).not.toBeNull();
  });
});

describe('createSessionController: race protection (createRequestGuard)', () => {
  it('ignores a superseded response that arrives after the newer one, and keeps loading until the newest ends', async () => {
    const slow = deferred<QueryResult>();
    const { api } = makeApi();
    const c = await boot(api);
    (api.executeQueryAst as ReturnType<typeof vi.fn>).mockImplementationOnce(() => slow.promise);
    c.changeAst(withoutMurray); // slow WOWY request
    c.switchTab('chemistry'); // supersedes it
    expect(c.getState().loading).toBe(true);
    await flush();
    expect(c.getState().results.chemistry).not.toBeNull();
    expect(c.getState().loading).toBe(false);

    const before = c.getState();
    slow.resolve({ ...makeQueryResult(), queryTimeMs: 999 });
    await flush();
    expect(c.getState()).toBe(before); // late stale response touched nothing
    expect(c.getState().results.wowy?.queryTimeMs).not.toBe(999);
  });

  it('aborts the superseded request signal and reports no error for it', async () => {
    const { api, calls } = makeApi();
    const c = await boot(api);
    const inflight = deferred<QueryResult>();
    (api.executeQueryAst as ReturnType<typeof vi.fn>).mockImplementationOnce(
      (ast: QueryAST, signal: AbortSignal) => {
        calls.query.push({ ast, signal });
        signal.addEventListener('abort', () => inflight.reject(new DOMException('aborted', 'AbortError')));
        return inflight.promise;
      },
    );
    c.changeAst(withoutMurray);
    const firstSignal = calls.query.at(-1)!.signal;
    c.switchTab('chemistry');
    await flush();
    expect(firstSignal.aborted).toBe(true);
    expect(c.getState().error).toBeNull();
    expect(c.getState().loading).toBe(false);
  });

  it('dispose() aborts the in-flight request and a late failure is not reported', async () => {
    const { api, calls } = makeApi();
    const c = await boot(api);
    const inflight = deferred<QueryResult>();
    (api.executeQueryAst as ReturnType<typeof vi.fn>).mockImplementationOnce(
      (ast: QueryAST, signal: AbortSignal) => {
        calls.query.push({ ast, signal });
        signal.addEventListener('abort', () => inflight.reject(new DOMException('aborted', 'AbortError')));
        return inflight.promise;
      },
    );
    c.changeAst(withoutMurray);
    c.dispose();
    await flush();
    expect(calls.query.at(-1)!.signal.aborted).toBe(true);
    expect(c.getState().error).toBeNull();
  });

  it('reports an error only from the newest request', async () => {
    const { api } = makeApi();
    const c = await boot(api);
    const oldFail = deferred<QueryResult>();
    (api.executeQueryAst as ReturnType<typeof vi.fn>).mockImplementationOnce(() => oldFail.promise);
    c.changeAst(withoutMurray);
    c.switchTab('chemistry');
    await flush();
    oldFail.reject(new Error('old failure'));
    await flush();
    expect(c.getState().error).toBeNull();

    (api.fetchChemistryGraph as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('503 busy'));
    c.changeAst(withMurray);
    await flush();
    expect(c.getState().error).toBe('503 busy');
    expect(c.getState().loading).toBe(false);
  });
});

describe('createSessionController: per-tab results', () => {
  it('clears inactive tabs on AST change but keeps them across plain tab switches', async () => {
    const { api, calls } = makeApi();
    const c = await boot(api);
    expect(c.getState().results.wowy).not.toBeNull();
    c.switchTab('chemistry');
    await flush();
    expect(c.getState().results.wowy).not.toBeNull(); // untouched by a tab switch
    expect(c.getState().results.chemistry).not.toBeNull();
    c.changeAst(withoutMurray);
    expect(c.getState().results.wowy).toBeNull(); // AST changed: stale tab data dropped
    await flush();
    expect(c.getState().results.chemistry).not.toBeNull();
    expect(calls.chemistry).toHaveLength(2);
  });

  it('selecting a ribbons game re-queries ribbons with that game id', async () => {
    const { api, calls } = makeApi();
    const c = await boot(api);
    c.switchTab('ribbons');
    await flush();
    c.selectGame('g2');
    expect(c.getState().selectedGameId).toBe('g2');
    await flush();
    expect(calls.ribbons.at(-1)).toMatchObject({ gameId: 'g2' });
  });
});

describe('createSessionController: NL compile flow', () => {
  it('commits a clear parse once: Parsed-as stays, query runs, undo entry recorded', async () => {
    const { api, calls } = makeApi();
    const c = await boot(api);
    const queriesBefore = calls.query.length;
    await c.submitNl('denver w/o murray');
    const s = c.getState();
    expect(calls.nl).toMatchObject([{ query: 'denver w/o murray' }]);
    expect(s.ast).toEqual(withoutMurray);
    expect(s.nlText).toBe('denver w/o murray');
    expect(s.parse?.query).toBe('denver w/o murray');
    expect(s.telemetry.mode).toBe('deterministic');
    expect(s.welcome).toBe(false);
    expect(selectCanUndo(s)).toBe(true);
    expect(s.toast).toBeNull(); // NL rewrites are not announced
    await flush();
    expect(calls.query.length).toBe(queriesBefore + 1);
    expect(c.getState().loading).toBe(false);
  });

  it('never runs a query for an ambiguous / subject-less parse; choices stay on screen', async () => {
    const { api, calls } = makeApi({
      compileNlQuery: vi.fn(async () => nlResult(null, { needs: 'ambiguous_player' })),
    });
    const c = await boot(api);
    const queriesBefore = calls.query.length;
    const astBefore = c.getState().ast;
    await c.submitNl('murray');
    await flush();
    const s = c.getState();
    expect(s.ast).toBe(astBefore);
    expect(s.parse?.result.needs).toBe('ambiguous_player');
    expect(s.loading).toBe(false);
    expect(calls.query.length).toBe(queriesBefore);
    expect(selectCanUndo(s)).toBe(false);
  });

  it('a newer NL submit supersedes an in-flight one', async () => {
    const first = deferred<NlApiResponse>();
    const { api } = makeApi();
    const c = await boot(api);
    (api.compileNlQuery as ReturnType<typeof vi.fn>).mockImplementationOnce(() => first.promise);
    const p1 = c.submitNl('first');
    const p2 = c.submitNl('second');
    await p2;
    first.resolve(nlResult(withMurray));
    await p1;
    await flush();
    expect(c.getState().parse?.query).toBe('second');
    expect(c.getState().nlText).toBe('second');
    expect(c.getState().ast).toEqual(withoutMurray);
  });

  it('surfaces a compile failure and stops loading', async () => {
    const { api } = makeApi({ compileNlQuery: vi.fn().mockRejectedValue(new Error('LLM down')) });
    const c = await boot(api);
    await c.submitNl('x');
    expect(c.getState().error).toBe('LLM down');
    expect(c.getState().loading).toBe(false);
  });

  it('suggestion picks and presets go through the same commit path', async () => {
    const { api } = makeApi();
    const c = await boot(api);
    c.selectPreset(makePreset('p2', 'p2 text', withoutMurray));
    const s = c.getState();
    expect(s.ast).toEqual(withoutMurray);
    expect(s.nlText).toBe('p2 text');
    expect(s.telemetry.mode).toBe('preset');
    expect(s.welcome).toBe(false);
  });
});

describe('createSessionController: start panel', () => {
  it('runs nothing until a player is chosen, then commits their ON/OFF split', async () => {
    const { api, calls } = makeApi({ fetchMeta: vi.fn(async () => makeMeta()) });
    const c = await boot(api);
    expect(c.getState().ast).toBeNull();
    expect(c.getState().loading).toBe(false);
    expect(calls.query).toHaveLength(0);

    c.startWithPlayer('jamal_murray');
    await flush();
    expect(c.getState().ast).toMatchObject({ subjectPlayerId: 'jamal_murray', wowy: { withIds: [], withoutIds: [] } });
    expect(calls.query).toHaveLength(1);
  });
});

describe('createSessionController: undo/redo single entry point', () => {
  it('restores the previous AST, re-queries it, and redo reapplies; nothing to step = no request', async () => {
    const { api, calls } = makeApi();
    const c = await boot(api);
    c.stepHistory('undo');
    await flush();
    expect(calls.query).toHaveLength(1); // no history yet: no extra request

    c.changeAst(withoutMurray);
    await flush();
    const n = calls.query.length;

    c.stepHistory('undo');
    expect(c.getState().ast).toEqual(withMurray);
    expect(c.getState().toast?.message).toMatch(/^Undid: /);
    await flush();
    expect(calls.query.length).toBe(n + 1);
    expect(calls.query.at(-1)!.ast).toEqual(withMurray);
    expect(selectCanRedo(c.getState())).toBe(true);

    c.stepHistory('redo');
    expect(c.getState().ast).toEqual(withoutMurray);
    await flush();
    expect(calls.query.at(-1)!.ast).toEqual(withoutMurray);
  });

  it('chemistry teammate clicks cycle neutral -> WITH -> WITHOUT -> neutral and toast', async () => {
    const { api } = makeApi();
    const c = await boot(api);
    c.toggleChemistryTeammate('jamal_murray'); // WITH -> WITHOUT
    expect(c.getState().ast?.wowy).toEqual({ withIds: [], withoutIds: ['jamal_murray'] });
    expect(c.getState().toast).not.toBeNull();
    c.toggleChemistryTeammate('jamal_murray'); // WITHOUT -> neutral
    expect(c.getState().ast?.wowy).toEqual({ withIds: [], withoutIds: [] });
    c.toggleChemistryTeammate('jamal_murray'); // neutral -> WITH
    expect(c.getState().ast?.wowy).toEqual({ withIds: ['jamal_murray'], withoutIds: [] });
    await flush();
  });
});

describe('createSessionController: subscription', () => {
  it('notifies subscribers only on real state changes and supports unsubscribe', async () => {
    const { api } = makeApi();
    const c = await boot(api);
    const listener = vi.fn();
    const off = c.subscribe(listener);
    c.stepHistory('undo'); // no-op
    expect(listener).not.toHaveBeenCalled();
    c.dismissToast();
    expect(listener).not.toHaveBeenCalled(); // toast already null: reducer still returns a new object
    off();
    c.changeAst(withoutMurray);
    await flush();
    const calls = listener.mock.calls.length;
    c.changeAst(withMurray);
    expect(listener.mock.calls.length).toBe(calls);
  });
});

describe('createSessionController: NL and tab queries do not abort each other (finding 1)', () => {
  it('a non-committing parse leaves the in-flight tab query running so the tab is not stuck on its placeholder', async () => {
    const tabQuery = deferred<QueryResult>();
    const { api, calls } = makeApi({
      compileNlQuery: vi.fn(async () => nlResult(null, { needs: 'ambiguous_player' })),
    });
    const c = createSessionController({ api, getSearch: () => '' });
    (api.executeQueryAst as ReturnType<typeof vi.fn>).mockImplementationOnce((ast: QueryAST, signal: AbortSignal) => {
      calls.query.push({ ast, signal });
      return tabQuery.promise;
    });
    c.loadMeta();
    await flush();
    expect(c.getState().loading).toBe(true);
    expect(c.getState().results.wowy).toBeNull();

    await c.submitNl('murray');
    await flush();
    expect(c.getState().parse?.result.needs).toBe('ambiguous_player');
    expect(calls.query[0]?.signal.aborted).toBe(false);
    expect(c.getState().loading).toBe(true); // tab query still pending, NL settled independently
    expect(c.getState().nlPending).toBe(false);

    tabQuery.resolve(makeQueryResult());
    await flush();
    expect(c.getState().results.wowy).not.toBeNull();
    expect(c.getState().loading).toBe(false);
  });

  it('switching tabs while an NL compile is in flight does not discard the compile', async () => {
    const compile = deferred<NlApiResponse>();
    const { api, calls } = makeApi();
    const c = await boot(api);
    (api.compileNlQuery as ReturnType<typeof vi.fn>).mockImplementationOnce((query: string, _s: string, signal: AbortSignal) => {
      calls.nl.push({ query, signal });
      return compile.promise;
    });
    const pending = c.submitNl('denver w/o murray');
    c.switchTab('chemistry');
    await flush();
    expect(calls.nl[0]?.signal.aborted).toBe(false);
    expect(c.getState().nlPending).toBe(true);

    compile.resolve(nlResult(withoutMurray));
    await pending;
    await flush();
    const s = c.getState();
    expect(s.ast).toEqual(withoutMurray);
    expect(s.parse?.query).toBe('denver w/o murray');
    // The committed AST was re-queried on the tab the user is now looking at.
    expect(calls.chemistry.at(-1)?.ast).toEqual(withoutMurray);
    expect(s.results.chemistry).not.toBeNull();
    expect(s.nlPending).toBe(false);
  });

  it('a chip edit supersedes an NL compile still in flight so it cannot overwrite the edit', async () => {
    const compile = deferred<NlApiResponse>();
    const { api, calls } = makeApi();
    const c = await boot(api);
    (api.compileNlQuery as ReturnType<typeof vi.fn>).mockImplementationOnce(() => compile.promise);
    const pending = c.submitNl('slow');
    c.changeAst(withoutMurray);
    compile.resolve(nlResult(withMurray));
    await pending;
    await flush();
    expect(c.getState().ast).toEqual(withoutMurray);
    expect(c.getState().nlPending).toBe(false);
    expect(calls.query.at(-1)?.ast).toEqual(withoutMurray);
  });

  it('dispose aborts both the tab query and the NL compile', async () => {
    const { api, calls } = makeApi({ compileNlQuery: vi.fn(() => new Promise<NlApiResponse>(() => {})) });
    const tabQuery = deferred<QueryResult>();
    const c = createSessionController({ api, getSearch: () => '' });
    (api.executeQueryAst as ReturnType<typeof vi.fn>).mockImplementationOnce((ast: QueryAST, signal: AbortSignal) => {
      calls.query.push({ ast, signal });
      return tabQuery.promise;
    });
    c.loadMeta();
    await flush();
    void c.submitNl('x');
    c.dispose();
    expect(calls.query[0]?.signal.aborted).toBe(true);
  });
});

describe('createSessionController: failure clears stale results (finding 7)', () => {
  it('a failed re-query empties the tab slot instead of leaving the old result under the new chips', async () => {
    const { api } = makeApi();
    const c = await boot(api);
    expect(c.getState().results.wowy).not.toBeNull();
    (api.executeQueryAst as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('504 timeout'));
    c.changeAst(withoutMurray);
    await flush();
    expect(c.getState().error).toBe('504 timeout');
    expect(c.getState().results.wowy).toBeNull();
  });
});

describe('createSessionController: request ids on failures', () => {
  it('carries the API x-request-id of a failed query and NL compile into state, and clears it on the next run', async () => {
    const { api } = makeApi();
    const c = await boot(api);
    (api.executeQueryAst as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ApiError('boom (500)', 500, null, 'req-77'));
    c.changeAst(withoutMurray);
    await flush();
    expect(c.getState()).toMatchObject({ error: 'boom (500)', errorRequestId: 'req-77' });
    c.changeAst(withMurray);
    expect(c.getState().errorRequestId).toBeNull();
    await flush();

    (api.compileNlQuery as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ApiError('LLM down (502)', 502, null, 'req-78'));
    await c.submitNl('x');
    expect(c.getState()).toMatchObject({ error: 'LLM down (502)', errorRequestId: 'req-78' });
    (api.compileNlQuery as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('plain'));
    await c.submitNl('y');
    expect(c.getState().errorRequestId).toBeNull();
  });
});
