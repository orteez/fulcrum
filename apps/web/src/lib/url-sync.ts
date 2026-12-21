import { decodeAstFromUrlParam, encodeAstToUrlParam, type QueryAST } from '@fulcrum/core';

export const AST_URL_PARAM = 'ast';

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
