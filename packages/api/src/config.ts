import { parseBooleanEnv } from '@fulcrum/engine';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const DEFAULT_BODY_LIMIT_BYTES = 256 * 1024;

type Env = Record<string, string | undefined>;

function norm(raw: string | undefined): string | undefined {
  return raw?.trim() || undefined;
}

/** `LOG_LEVEL` when valid; otherwise `silent` under test runners and `info` everywhere else. */
export function resolveLogLevel(raw: string | undefined, env: Env = process.env): LogLevel {
  const value = norm(raw)?.toLowerCase();
  if (value) {
    if ((LOG_LEVELS as readonly string[]).includes(value)) return value as LogLevel;
    throw new Error(`Invalid LOG_LEVEL "${value}"; expected one of ${LOG_LEVELS.join(', ')}`);
  }
  return env['NODE_ENV'] === 'test' || env['VITEST'] ? 'silent' : 'info';
}

/**
 * Parses a comma-separated CORS allowlist. Returns `undefined` (permissive,
 * reflect any origin) when unset/blank or when it contains `*`.
 */
export function parseCorsOrigins(raw: string | readonly string[] | undefined): string[] | undefined {
  // Browsers send `Origin` without a trailing slash, so `https://app.example.com/` must match it.
  const parts = (typeof raw === 'string' ? raw.split(',') : [...(raw ?? [])])
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (parts.length === 0 || parts.includes('*')) return undefined;
  return parts;
}

/** Parses a non-negative integer env var; unset/blank -> undefined, malformed -> startup error. */
export function parseNonNegativeInt(name: string, raw: string | undefined): number | undefined {
  const value = norm(raw);
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new Error(`Invalid ${name} "${value}"; expected a non-negative integer`);
  }
  return Number(value);
}

/**
 * Parses `PORT`. Unset/blank -> `fallback`; anything that is not an integer in 1..65535 is a startup
 * error (a blank `PORT=` from Docker Compose must never silently become 0 = random port).
 */
export function parsePort(raw: string | undefined, fallback = 3001): number {
  const value = norm(raw);
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error(`Invalid PORT "${value}"; expected an integer between 1 and 65535`);
  }
  return Number(value);
}

export type TrustProxySetting = boolean | number | string[];

const TRUST_KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal']);
const IP_OR_CIDR_RE = /^(?:[0-9a-f:.]+)(?:\/\d{1,3})?$/i;

/**
 * Parses `TRUST_PROXY` for Fastify's `trustProxy`: `true|false`, a hop count (`1`), or a
 * comma-separated list of IPs/CIDRs/keywords (`10.0.0.0/8,loopback`). Unset/blank -> `false`
 * (never trust `X-Forwarded-For`, so clients cannot spoof their rate-limit key).
 */
export function parseTrustProxy(raw: string | undefined): TrustProxySetting {
  const value = norm(raw)?.toLowerCase();
  if (value === undefined || value === 'false' || value === '0') return false;
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) return Number(value);
  const parts = value.split(',').map((p) => p.trim()).filter(Boolean);
  for (const p of parts) {
    if (!TRUST_KEYWORDS.has(p) && !IP_OR_CIDR_RE.test(p)) {
      throw new Error(`Invalid TRUST_PROXY entry "${p}"; expected true/false, a hop count, or IPs/CIDRs`);
    }
  }
  return parts;
}

/**
 * Validates `LLM_BASE_URL`: https only (API keys must not cross the network in clear text), with
 * `http://localhost`, `127.0.0.1` and `[::1]` allowed for local gateways. Returns the normalized URL.
 */
export function validateLlmBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid LLM_BASE_URL "${raw}"; expected an absolute https:// URL`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('Invalid LLM_BASE_URL; only https:// is allowed (http:// only for localhost)');
  }
  if (url.username || url.password) {
    throw new Error('Invalid LLM_BASE_URL; credentials in the URL are not allowed');
  }
  return raw.trim();
}

export interface EdgeEnvOptions {
  logLevel?: string;
  corsOrigins?: string;
  rateLimitPerMin?: number;
  nlRateLimitPerMin?: number;
  bodyLimitBytes?: number;
  trustProxy?: TrustProxySetting;
  exposeSqlPreview?: boolean;
}

/** Reads the edge-hardening env vars (ADR-0015/0018), normalizing blanks to unset. */
export function readEdgeEnv(env: Env = process.env): EdgeEnvOptions {
  return {
    logLevel: norm(env['LOG_LEVEL']),
    corsOrigins: norm(env['CORS_ORIGINS']),
    rateLimitPerMin: parseNonNegativeInt('RATE_LIMIT_PER_MIN', env['RATE_LIMIT_PER_MIN']),
    nlRateLimitPerMin: parseNonNegativeInt('NL_RATE_LIMIT_PER_MIN', env['NL_RATE_LIMIT_PER_MIN']),
    bodyLimitBytes: parseNonNegativeInt('BODY_LIMIT_BYTES', env['BODY_LIMIT_BYTES']),
    trustProxy: parseTrustProxy(env['TRUST_PROXY']),
    exposeSqlPreview: parseBooleanEnv('EXPOSE_SQL_PREVIEW', env['EXPOSE_SQL_PREVIEW']),
  };
}
