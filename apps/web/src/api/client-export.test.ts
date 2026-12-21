import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeAstToUrlParam } from '@fulcrum/core';
import { makeAst } from '../test/fixtures';
import { ApiError, downloadExport, exportUrl, filenameFromDisposition } from './client';

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('downloadExport', () => {
  const ast = makeAst();

  it('builds the export URL (kind, format, encoded ast; gameId only for ribbons)', () => {
    const p = encodeURIComponent(encodeAstToUrlParam(ast));
    expect(exportUrl('query', 'csv', ast, 'g1')).toBe(`/api/export?kind=query&format=csv&ast=${p}`);
    expect(exportUrl('ribbons', 'parquet', ast, 'a b')).toBe(`/api/export?kind=ribbons&format=parquet&ast=${p}&gameId=a%20b`);
  });

  it('returns the blob and the server filename, forwarding the signal', async () => {
    fetchMock.mockResolvedValue(new Response('a,b\r\n', { status: 200, headers: { 'content-disposition': 'attachment; filename="fulcrum-query-x-1234abcd.csv"' } }));
    const ctrl = new AbortController();
    const out = await downloadExport('query', 'csv', ast, { signal: ctrl.signal });
    expect(out.filename).toBe('fulcrum-query-x-1234abcd.csv');
    expect(await out.blob.text()).toBe('a,b\r\n');
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].signal).toBe(ctrl.signal);
  });

  it('throws the same typed ApiError as request() on non-2xx', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429, headers: { 'x-request-id': 'rid-1', 'content-type': 'application/json' } }));
    const err = await downloadExport('chemistry', 'json', ast).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 429, requestId: 'rid-1', message: 'Too many requests', body: { error: 'Too many requests' } });
  });

  it('lets AbortError propagate untouched and rejects unsafe filenames', async () => {
    const abort = new DOMException('aborted', 'AbortError');
    fetchMock.mockRejectedValue(abort);
    await expect(downloadExport('query', 'csv', ast)).rejects.toBe(abort);
    expect(filenameFromDisposition('attachment; filename="../../etc/passwd"', 'fallback.csv')).toBe('fallback.csv');
    expect(filenameFromDisposition(null, 'fallback.csv')).toBe('fallback.csv');
  });
});
