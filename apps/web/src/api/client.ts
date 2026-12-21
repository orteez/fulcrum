import {
  encodeAstToUrlParam,
  type ChemistryGraphData,
  type MetaResponse,
  type NlCompileResult,
  type QueryAST,
  type QueryResult,
  type StintRibbonData,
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

export async function fetchChemistryGraph(ast: QueryAST): Promise<ChemistryGraphData> {
  const encoded = encodeAstToUrlParam(ast);
  const res = await fetch(`/api/chemistry?ast=${encodeURIComponent(encoded)}`);
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `Chemistry query failed (${res.status})`);
  }
  return (await res.json()) as ChemistryGraphData;
}

export async function fetchStintRibbons(ast: QueryAST, gameId?: string): Promise<StintRibbonData> {
  const encoded = encodeAstToUrlParam(ast);
  const suffix = gameId ? `&gameId=${encodeURIComponent(gameId)}` : '';
  const res = await fetch(`/api/ribbons?ast=${encodeURIComponent(encoded)}${suffix}`);
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `Ribbons query failed (${res.status})`);
  }
  return (await res.json()) as StintRibbonData;
}
