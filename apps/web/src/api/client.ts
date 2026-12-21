import {
  encodeAstToUrlParam,
  type MetaResponse,
  type NlCompileResult,
  type QueryAST,
  type QueryResult,
} from '@fulcrum/core';

export interface NlApiResponse extends NlCompileResult {
  compileTimeMs: number;
}

export async function fetchMeta(sport = 'nba'): Promise<MetaResponse> {
  const res = await fetch(`/api/meta?sport=${encodeURIComponent(sport)}`);
  if (!res.ok) {
    throw new Error(`Failed to load metadata (${res.status})`);
  }
  return (await res.json()) as MetaResponse;
}

export async function compileNlQuery(query: string, sport = 'nba'): Promise<NlApiResponse> {
  const res = await fetch(
    `/api/nl-to-ast?q=${encodeURIComponent(query)}&sport=${encodeURIComponent(sport)}`,
  );
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `NL compile failed (${res.status})`);
  }
  return (await res.json()) as NlApiResponse;
}

export async function executeQueryAst(ast: QueryAST): Promise<QueryResult> {
  const encoded = encodeAstToUrlParam(ast);
  const res = await fetch(`/api/query?ast=${encodeURIComponent(encoded)}`);
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `Query execution failed (${res.status})`);
  }
  return (await res.json()) as QueryResult;
}
