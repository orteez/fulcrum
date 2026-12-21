import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeAstToUrlParam } from '@fulcrum/core';
import { makeAst } from '../test/fixtures';
import {
  ApiError,
  compileNlQuery,
  executeQueryAst,
  fetchChemistryGraph,
  fetchMeta,
  fetchStintRibbons,
} from './client';

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function lastCall(): { url: string; init: RequestInit | undefined } {
  const call = fetchMock.mock.calls.at(-1) as [string, RequestInit | undefined];
  return { url: call[0], init: call[1] };
}

describe('fetchMeta', () => {
  it('requests /api/meta with the encoded sport and forwards the signal', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ sport: { id: 'nba' } }));
    const ctrl = new AbortController();
    const out = await fetchMeta('n b/a', ctrl.signal);
    expect(out).toEqual({ sport: { id: 'nba' } });
    const { url, init } = lastCall();
    expect(url).toBe('/api/meta?sport=n%20b%2Fa');
    expect(init?.signal).toBe(ctrl.signal);
  });

  it('defaults to nba and throws with the status on non-2xx', async () => {
    fetchMock.mockResolvedValue(new Response('nope', { status: 503 }));
    await expect(fetchMeta()).rejects.toThrow('Failed to load metadata (503)');
    expect(lastCall().url).toBe('/api/meta?sport=nba');
  });
});

describe('compileNlQuery', () => {
  it('URL-encodes hostile query text and forwards the signal', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ast: {}, mode: 'rules' }));
    const ctrl = new AbortController();
    await compileNlQuery('w/o Murray & Gordon, w/ #1?', 'nba', ctrl.signal);
    const { url, init } = lastCall();
    expect(url).toBe(
      `/api/nl-to-ast?q=${encodeURIComponent('w/o Murray & Gordon, w/ #1?')}&sport=nba`,
    );
    expect(new URL(url, 'http://x.test').searchParams.get('q')).toBe('w/o Murray & Gordon, w/ #1?');
    expect(init?.signal).toBe(ctrl.signal);
  });

  it('surfaces the server-provided error message on non-2xx', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Could not resolve player' }, 400));
    await expect(compileNlQuery('???')).rejects.toThrow('Could not resolve player');
  });

  it('falls back to a status message when the error body is not JSON or lacks `error`', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>502</html>', { status: 502 }));
    await expect(compileNlQuery('x')).rejects.toThrow('NL compile failed (502)');
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'x' }, 500));
    await expect(compileNlQuery('x')).rejects.toThrow('NL compile failed (500)');
  });
});

describe('AST-backed endpoints', () => {
  const ast = makeAst();
  const encoded = encodeURIComponent(encodeAstToUrlParam(ast));

  it.each([
    ['executeQueryAst', () => executeQueryAst(ast, new AbortController().signal), '/api/query', 'Query execution failed'],
    ['fetchChemistryGraph', () => fetchChemistryGraph(ast, new AbortController().signal), '/api/chemistry', 'Chemistry query failed'],
    ['fetchStintRibbons', () => fetchStintRibbons(ast, undefined, new AbortController().signal), '/api/ribbons', 'Ribbons query failed'],
  ])('%s hits its endpoint with the encoded AST, passes the signal, and surfaces errors', async (_name, call, path, failPrefix) => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
    await expect(call()).resolves.toEqual({ ok: true });
    const { url, init } = lastCall();
    expect(url).toBe(`${path}?ast=${encoded}`);
    expect(init?.signal).toBeInstanceOf(AbortSignal);

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'bad ast' }, 400));
    await expect(call()).rejects.toThrow('bad ast');

    fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }));
    await expect(call()).rejects.toThrow(`${failPrefix} (500)`);
  });

  it('fetchStintRibbons appends an encoded gameId only when provided', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({}));
    await fetchStintRibbons(ast, 'g 1&x=2');
    expect(lastCall().url).toBe(`/api/ribbons?ast=${encoded}&gameId=${encodeURIComponent('g 1&x=2')}`);
    await fetchStintRibbons(ast, '');
    expect(lastCall().url).toBe(`/api/ribbons?ast=${encoded}`);
  });

  it('propagates AbortError from fetch untouched so callers can swallow it', async () => {
    const abort = new DOMException('aborted', 'AbortError');
    fetchMock.mockRejectedValue(abort);
    await expect(executeQueryAst(ast)).rejects.toBe(abort);
    await expect(fetchMeta()).rejects.toBe(abort);
  });
});

describe('ApiError', () => {
  it('carries status, parsed body and the x-request-id header', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Query deadline exceeded', code: 'timeout' }), {
        status: 504,
        headers: { 'content-type': 'application/json', 'x-request-id': 'req-abc' },
      }),
    );
    const err = await executeQueryAst(makeAst()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toBeInstanceOf(Error);
    const api = err as ApiError;
    expect(api.message).toBe('Query deadline exceeded');
    expect(api.status).toBe(504);
    expect(api.body).toEqual({ error: 'Query deadline exceeded', code: 'timeout' });
    expect(api.requestId).toBe('req-abc');
  });

  it('keeps a non-JSON body as text, a missing id as null, and an empty body as null', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>502</html>', { status: 502 }));
    const text = (await fetchChemistryGraph(makeAst()).catch((e: unknown) => e)) as ApiError;
    expect(text.body).toBe('<html>502</html>');
    expect(text.requestId).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }));
    const empty = (await fetchChemistryGraph(makeAst()).catch((e: unknown) => e)) as ApiError;
    expect(empty.body).toBeNull();
    expect(empty.message).toBe('Chemistry query failed (500)');
  });

  it('fetchMeta ignores the server message and keeps its fixed status-only text', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Server busy' }, 503));
    const err = (await fetchMeta().catch((e: unknown) => e)) as ApiError;
    expect(err.message).toBe('Failed to load metadata (503)');
    expect(err.status).toBe(503);
    expect(err.body).toEqual({ error: 'Server busy' });
  });

  it('ignores a non-string or empty `error` field', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { nested: true } }, 400));
    await expect(compileNlQuery('x')).rejects.toThrow('NL compile failed (400)');
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: '' }, 400));
    await expect(compileNlQuery('x')).rejects.toThrow('NL compile failed (400)');
  });
});

describe('request(): unreadable 200 bodies', () => {
  it('surfaces a clean ApiError (never a SyntaxError) for an HTML 200 and keeps the request id', async () => {
    fetchMock.mockResolvedValue(
      new Response('<html>proxy error</html>', { status: 200, headers: { 'x-request-id': 'req-9' } }),
    );
    const err = await executeQueryAst(makeAst()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).not.toBeInstanceOf(SyntaxError);
    expect((err as ApiError).message).toBe('Query execution failed: the server sent an unreadable response (200)');
    expect((err as ApiError).requestId).toBe('req-9');
    expect((err as ApiError).status).toBe(200);
  });

  it('treats an empty 200 body the same way', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 200 }));
    await expect(fetchMeta()).rejects.toBeInstanceOf(ApiError);
  });
});
