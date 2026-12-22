import { QueryASTSchema, type QueryAST } from './query-ast.js';

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  const base64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(encoded: string): Uint8Array {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const base64 = padded + '='.repeat(padLen);
  if (typeof atob === 'function') {
    const binary = atob(base64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

/**
 * Losslessly encodes a typed QueryAST into a compact, URL-safe base64url token.
 * Safe in both browsers and Node.js.
 */
export function encodeAstToUrlParam(ast: QueryAST): string {
  const validated = QueryASTSchema.parse(ast);
  const json = JSON.stringify(validated);
  const bytes = new TextEncoder().encode(json);
  return bytesToBase64Url(bytes);
}

/**
 * Decodes and Zod-validates a URL-encoded QueryAST parameter.
 * Returns null if the token is malformed or fails schema validation.
 */
export function decodeAstFromUrlParam(encoded: unknown): QueryAST | null {
  // Callers may forward a raw query-string value: `?ast=a&ast=b` parses to an array, `?ast[x]=1` to an object.
  if (typeof encoded !== 'string' || encoded.trim().length === 0) return null;
  try {
    const bytes = base64UrlToBytes(encoded.trim());
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(json);
    const result = QueryASTSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
