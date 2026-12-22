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

/** Builds the typed `ApiError` for a non-2xx response (shared by `request` and `downloadExport`). */
async function apiErrorFromResponse(res: Response, opts: RequestOptions): Promise<ApiError> {
  const body = await readErrorBody(res);
  const message =
    (opts.useServerMessage === false ? undefined : serverMessage(body)) ?? `${opts.fallback} (${res.status})`;
  return new ApiError(message, res.status, body, res.headers.get('x-request-id'));
}

/**
 * The one HTTP entry point for the SPA: JSON in/out, typed `ApiError` (status, body, x-request-id) on non-2xx.
 * Transport failures and `AbortError` propagate untouched so `createRequestGuard` can classify them.
 */
async function request<T>(url: string, opts: RequestOptions): Promise<T> {
  const res = await fetch(url, { signal: opts.signal });
  if (!res.ok) throw await apiErrorFromResponse(res, opts);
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

export type ExportKind = 'query' | 'chemistry' | 'ribbons';
export type ExportFormat = 'csv' | 'json' | 'parquet';

export function exportUrl(kind: ExportKind, format: ExportFormat, ast: QueryAST, gameId?: string): string {
  const game = kind === 'ribbons' && gameId ? `&gameId=${encodeURIComponent(gameId)}` : '';
  return `/api/export?kind=${kind}&format=${format}&ast=${encodeURIComponent(encodeAstToUrlParam(ast))}${game}`;
}

/** `filename="..."` from a Content-Disposition header, restricted to a safe character set. */
export function filenameFromDisposition(header: string | null, fallback: string): string {
  const m = /filename="([A-Za-z0-9._-]{1,128})"/.exec(header ?? '');
  return m?.[1] ?? fallback;
}

/**
 * Downloads an export as a Blob. The one deliberate exception to `request<T>()` (a binary body cannot be
 * JSON-parsed); non-2xx responses still become the same typed `ApiError` (status, body, x-request-id) and
 * `AbortError` propagates untouched.
 */
export async function downloadExport(
  kind: ExportKind,
  format: ExportFormat,
  ast: QueryAST,
  opts: { gameId?: string; signal?: AbortSignal } = {},
): Promise<{ blob: Blob; filename: string }> {
  const res = await fetch(exportUrl(kind, format, ast, opts.gameId), { signal: opts.signal });
  if (!res.ok) throw await apiErrorFromResponse(res, { fallback: 'Export failed' });
  const blob = await res.blob();
  return { blob, filename: filenameFromDisposition(res.headers.get('content-disposition'), `fulcrum-${kind}.${format}`) };
}
