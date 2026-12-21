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

/** Non-2xx API response. `message` is the server's `error` string when present, else `<fallback> (<status>)`. */
export class ApiError extends Error {
  readonly status: number;
  /** Parsed JSON error body (or raw text / null when it was not JSON). */
  readonly body: unknown;
  /** Value of the `x-request-id` response header (ADR-0015), for correlating with server logs. */
  readonly requestId: string | null;

  constructor(message: string, status: number, body: unknown, requestId: string | null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    this.requestId = requestId;
  }
}

interface RequestOptions {
  signal?: AbortSignal | undefined;
  /** Message prefix when the server supplies no `error` string: `<fallback> (<status>)`. */
  fallback: string;
  /** When false the server's `error` text is ignored (metadata keeps a fixed, status-only message). */
  useServerMessage?: boolean;
}

async function readErrorBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function serverMessage(body: unknown): string | undefined {
  if (body !== null && typeof body === 'object' && 'error' in body) {
    const e = (body as { error: unknown }).error;
    if (typeof e === 'string' && e.length > 0) return e;
  }
  return undefined;
}

/**
 * The one HTTP entry point for the SPA: JSON in/out, typed `ApiError` (status, body, x-request-id) on non-2xx.
 * Transport failures and `AbortError` propagate untouched so `createRequestGuard` can classify them.
 */
async function request<T>(url: string, opts: RequestOptions): Promise<T> {
  const res = await fetch(url, { signal: opts.signal });
  if (!res.ok) {
    const body = await readErrorBody(res);
    const message =
      (opts.useServerMessage === false ? undefined : serverMessage(body)) ??
      `${opts.fallback} (${res.status})`;
    throw new ApiError(message, res.status, body, res.headers.get('x-request-id'));
  }
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    // A 200 with an HTML/empty body (captive portal, proxy error page): a clean, typed error, not a SyntaxError.
    throw new ApiError(
      `${opts.fallback}: the server sent an unreadable response (${res.status})`,
      res.status,
      text.slice(0, 200),
      res.headers.get('x-request-id'),
    );
  }
}

export async function fetchMeta(sport = 'nba', signal?: AbortSignal): Promise<MetaResponse> {
  return request<MetaResponse>(`/api/meta?sport=${encodeURIComponent(sport)}`, {
    signal,
    fallback: 'Failed to load metadata',
    useServerMessage: false,
  });
}

export async function compileNlQuery(
  query: string,
  sport = 'nba',
  signal?: AbortSignal,
): Promise<NlApiResponse> {
  return request<NlApiResponse>(
    `/api/nl-to-ast?q=${encodeURIComponent(query)}&sport=${encodeURIComponent(sport)}`,
    { signal, fallback: 'NL compile failed' },
  );
}

export async function executeQueryAst(ast: QueryAST, signal?: AbortSignal): Promise<QueryResult> {
  return request<QueryResult>(`/api/query?ast=${encodeURIComponent(encodeAstToUrlParam(ast))}`, {
    signal,
    fallback: 'Query execution failed',
  });
}

export async function fetchChemistryGraph(
  ast: QueryAST,
  signal?: AbortSignal,
): Promise<ChemistryGraphData> {
  return request<ChemistryGraphData>(
    `/api/chemistry?ast=${encodeURIComponent(encodeAstToUrlParam(ast))}`,
    { signal, fallback: 'Chemistry query failed' },
  );
}

export async function fetchStintRibbons(
  ast: QueryAST,
  gameId?: string,
  signal?: AbortSignal,
): Promise<StintRibbonData> {
  const suffix = gameId ? `&gameId=${encodeURIComponent(gameId)}` : '';
  return request<StintRibbonData>(
    `/api/ribbons?ast=${encodeURIComponent(encodeAstToUrlParam(ast))}${suffix}`,
    { signal, fallback: 'Ribbons query failed' },
  );
}
