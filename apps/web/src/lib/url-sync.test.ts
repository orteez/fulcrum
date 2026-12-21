import { describe, expect, it } from 'vitest';
import { encodeAstToUrlParam } from '@fulcrum/core';
import { makeAst } from '../test/fixtures';
import { AST_URL_PARAM, buildAstShareUrl, readAstFromSearch } from './url-sync';

describe('url-sync', () => {
  it('round-trips an AST through the share URL', () => {
    const ast = makeAst({
      wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] },
      filter: { type: 'range', field: 'score_diff', min: -10, max: 10 },
    });
    const href = buildAstShareUrl('http://localhost:5173/?foo=bar#hash', ast);
    const url = new URL(href);
    expect(url.searchParams.get('foo')).toBe('bar');
    expect(url.hash).toBe('#hash');
    expect(url.searchParams.get(AST_URL_PARAM)).toBe(encodeAstToUrlParam(ast));
    expect(readAstFromSearch(url.search)).toEqual(ast);
  });

  it('replaces (not appends) an existing ast param', () => {
    const first = buildAstShareUrl('http://x.test/', makeAst());
    const second = buildAstShareUrl(first, makeAst({ subjectPlayerId: 'jamal_murray' }));
    expect(new URL(second).searchParams.getAll(AST_URL_PARAM)).toHaveLength(1);
    expect(readAstFromSearch(new URL(second).search)?.subjectPlayerId).toBe('jamal_murray');
  });

  it('returns null for missing, empty, or malformed ast params', () => {
    expect(readAstFromSearch('')).toBeNull();
    expect(readAstFromSearch('?ast=')).toBeNull();
    expect(readAstFromSearch('?ast=%%%not-base64')).toBeNull();
    expect(readAstFromSearch(`?ast=${btoa('{"subjectPlayerId":"bad id!"}')}`)).toBeNull();
  });
});
