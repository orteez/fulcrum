import { describe, expect, it } from 'vitest';
import { encodeAstToUrlParam } from '@fulcrum/core';
import { makeAst } from '../test/fixtures';
import {
  AST_URL_PARAM,
  buildAstShareUrl,
  buildShareUrl,
  GAME_URL_PARAM,
  readAstFromSearch,
  readViewStateFromSearch,
  TAB_URL_PARAM,
} from './url-sync';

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

describe('url-sync view state (tab= / game=)', () => {
  it('writes ast, tab and game together and drops a stale game when none is selected', () => {
    const ast = makeAst();
    const withGame = new URL(buildShareUrl('http://x.test/?foo=1', { ast, tab: 'ribbons', gameId: 'g_2025_001' }));
    expect(withGame.searchParams.get(TAB_URL_PARAM)).toBe('ribbons');
    expect(withGame.searchParams.get(GAME_URL_PARAM)).toBe('g_2025_001');
    expect(withGame.searchParams.get('foo')).toBe('1');

    const without = new URL(buildShareUrl(withGame.toString(), { ast, tab: 'wowy' }));
    expect(without.searchParams.get(TAB_URL_PARAM)).toBe('wowy');
    expect(without.searchParams.has(GAME_URL_PARAM)).toBe(false);
  });

  it('round-trips ast + tab + game through readViewStateFromSearch', () => {
    const ast = makeAst({ wowy: { withIds: ['jamal_murray'], withoutIds: [] } });
    const url = new URL(buildShareUrl('http://x.test/', { ast, tab: 'chemistry', gameId: 'abc-1' }));
    const state = readViewStateFromSearch(url.search);
    expect(state.astStatus).toBe('ok');
    expect(state.ast).toEqual(ast);
    expect(state.tab).toBe('chemistry');
    expect(state.gameId).toBe('abc-1');
  });

  it('ignores unknown tab values and implausible game ids safely', () => {
    const bad = readViewStateFromSearch('?tab=__proto__&game=' + encodeURIComponent('<script>alert(1)</script>'));
    expect(bad.tab).toBeNull();
    expect(bad.gameId).toBeNull();
    expect(readViewStateFromSearch('?tab=WOWY').tab).toBeNull();
    expect(readViewStateFromSearch('?tab=ribbons&tab=wowy').tab).toBe('ribbons');
    expect(readViewStateFromSearch(`?game=${'a'.repeat(200)}`).gameId).toBeNull();
    expect(buildShareUrl('http://x.test/', { ast: makeAst(), tab: 'ribbons', gameId: '"><x' })).not.toContain('game=');
  });

  it('distinguishes absent from malformed ast so a notice can be shown', () => {
    expect(readViewStateFromSearch('').astStatus).toBe('absent');
    expect(readViewStateFromSearch('?tab=wowy').astStatus).toBe('absent');
    expect(readViewStateFromSearch('?ast=').astStatus).toBe('malformed');
    expect(readViewStateFromSearch('?ast=%%%not-base64')).toMatchObject({ ast: null, astStatus: 'malformed' });
    expect(readViewStateFromSearch(`?ast=${btoa('{"subjectPlayerId":"bad id!"}')}`).astStatus).toBe('malformed');
  });
});

