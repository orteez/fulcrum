import { decodeAstFromUrlParam, encodeAstToUrlParam, type QueryAST } from '@fulcrum/core';

export const AST_URL_PARAM = 'ast';
export const TAB_URL_PARAM = 'tab';
export const GAME_URL_PARAM = 'game';

export const VIEW_TABS = ['wowy', 'chemistry', 'ribbons'] as const;
export type ViewTab = (typeof VIEW_TABS)[number];

const GAME_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

export function isViewTab(value: unknown): value is ViewTab {
  return typeof value === 'string' && (VIEW_TABS as readonly string[]).includes(value);
}

/** Returns `href` with the `?ast=` param set to the base64url-encoded AST. */
export function buildAstShareUrl(href: string, ast: QueryAST): string {
  const url = new URL(href);
  url.searchParams.set(AST_URL_PARAM, encodeAstToUrlParam(ast));
  return url.toString();
}

/** Hydrates an AST from a `location.search` string; null when absent or malformed. */
export function readAstFromSearch(search: string): QueryAST | null {
  return decodeAstFromUrlParam(new URLSearchParams(search).get(AST_URL_PARAM));
}

export interface ShareViewState {
  ast: QueryAST;
  tab: ViewTab;
  gameId?: string | undefined;
}

/** Full share URL: `ast=` plus the active `tab=` and (when set) `game=`; stale params are removed. */
export function buildShareUrl(href: string, state: ShareViewState): string {
  const url = new URL(href);
  url.searchParams.set(AST_URL_PARAM, encodeAstToUrlParam(state.ast));
  url.searchParams.set(TAB_URL_PARAM, state.tab);
  if (state.gameId && GAME_ID_PATTERN.test(state.gameId)) {
    url.searchParams.set(GAME_URL_PARAM, state.gameId);
  } else {
    url.searchParams.delete(GAME_URL_PARAM);
  }
  return url.toString();
}

export type AstUrlStatus = 'absent' | 'ok' | 'malformed';

export interface UrlViewState {
  ast: QueryAST | null;
  /** `malformed` means `?ast=` was present but could not be decoded/validated (show a notice). */
  astStatus: AstUrlStatus;
  /** Null when `tab=` is absent or not one of the known views (unknown values are ignored). */
  tab: ViewTab | null;
  /** Null when `game=` is absent or not a plausible game id. */
  gameId: string | null;
}

/** Parses everything the app hydrates from the URL; never throws on hostile input. */
export function readViewStateFromSearch(search: string): UrlViewState {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return { ast: null, astStatus: 'absent', tab: null, gameId: null };
  }
  const rawAst = params.get(AST_URL_PARAM);
  const hasAst = rawAst !== null && rawAst.length > 0;
  const ast = hasAst ? decodeAstFromUrlParam(rawAst) : null;
  const rawTab = params.get(TAB_URL_PARAM);
  const rawGame = params.get(GAME_URL_PARAM);
  return {
    ast,
    astStatus: !hasAst ? (rawAst === null ? 'absent' : 'malformed') : ast ? 'ok' : 'malformed',
    tab: isViewTab(rawTab) ? rawTab : null,
    gameId: rawGame && GAME_ID_PATTERN.test(rawGame) ? rawGame : null,
  };
}
