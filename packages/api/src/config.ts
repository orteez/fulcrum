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
  const parts = (typeof raw === 'string' ? raw.split(',') : [...(raw ?? [])])
    .map((o) => o.trim())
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

export interface EdgeEnvOptions {
  logLevel?: string;
  corsOrigins?: string;
  rateLimitPerMin?: number;
  bodyLimitBytes?: number;
}

/** Reads the edge-hardening env vars (ADR-0015), normalizing blanks to unset. */
export function readEdgeEnv(env: Env = process.env): EdgeEnvOptions {
  return {
    logLevel: norm(env['LOG_LEVEL']),
    corsOrigins: norm(env['CORS_ORIGINS']),
    rateLimitPerMin: parseNonNegativeInt('RATE_LIMIT_PER_MIN', env['RATE_LIMIT_PER_MIN']),
    bodyLimitBytes: parseNonNegativeInt('BODY_LIMIT_BYTES', env['BODY_LIMIT_BYTES']),
  };
}
