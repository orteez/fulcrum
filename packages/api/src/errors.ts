import { ZodError } from 'zod';
import { summarizeZodIssues } from '@fulcrum/core';
import { QueryGovernanceError, UnknownEntityError } from '@fulcrum/engine';

/**
 * Typed HTTP error taxonomy (ADR-0015). Routes throw these (or let unexpected
 * errors propagate) and the single Fastify error handler decides the response,
 * so client faults (4xx) are never confused with server faults (5xx) and no
 * decision depends on matching error message strings.
 */
export class ApiError extends Error {
  readonly statusCode: number;
  readonly issues?: unknown;

  constructor(statusCode: number, message: string, issues?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.issues = issues;
  }
}

/** The request is well-formed HTTP but semantically invalid (bad AST, unknown player, bad token). */
export class BadRequestError extends ApiError {
  constructor(message: string, issues?: unknown) {
    super(400, message, issues);
    this.name = 'BadRequestError';
  }
}

export interface HttpErrorPayload {
  statusCode: number;
  body: { error: string; issues?: unknown };
  /** True for faults that must be logged at error level and never detailed to the client. */
  isServerFault: boolean;
  headers?: Record<string, string>;
}

const GENERIC_SERVER_MESSAGE = 'Internal Server Error';

/**
 * Maps any thrown value to an HTTP response shape:
 * - `ApiError` subclasses and Zod validation errors -> their 4xx status and message
 * - `UnknownEntityError` (engine) -> 400 for an unknown player (client input); a dangling team is a
 *   dataset fault and falls through to the generic 500
 * - Fastify-originated client errors (413 body too large, malformed JSON, 415, ...) -> their 4xx status
 * - everything else (engine/DuckDB/IO failures) -> 500 with a generic message
 */
export function classifyError(err: unknown): HttpErrorPayload {
  if (err instanceof ApiError) {
    return {
      statusCode: err.statusCode,
      body: { error: err.message, ...(err.issues !== undefined ? { issues: err.issues } : {}) },
      isServerFault: err.statusCode >= 500,
    };
  }
  if (err instanceof QueryGovernanceError) {
    // Typed engine failures (ADR-0018): deadline -> 504, saturated queue -> 503 + Retry-After,
    // DuckDB parser/depth rejection of client-shaped input -> 400. Never a 500 for these.
    if (err.kind === 'timeout') {
      return { statusCode: 504, body: { error: 'Query timed out' }, isServerFault: false };
    }
    if (err.kind === 'overloaded') {
      return {
        statusCode: 503,
        body: { error: 'Server is busy; retry shortly' },
        isServerFault: false,
        headers: { 'retry-after': String(err.retryAfterSec ?? 1) },
      };
    }
    if (err.kind === 'aborted') {
      // The client is gone (disconnect) or a sibling statement failed first; 499 is nginx's "client closed request".
      return { statusCode: 499, body: { error: 'Request cancelled' }, isServerFault: false };
    }
    return { statusCode: 400, body: { error: 'Query rejected as invalid' }, isServerFault: false };
  }
  if (err instanceof UnknownEntityError && err.kind === 'player') {
    // The message embeds the id; ids are schema-bounded (<= 64 chars, [a-z0-9_-]) before reaching the engine.
    return { statusCode: 400, body: { error: err.message }, isServerFault: false };
  }
  if (err instanceof ZodError) {
    return {
      statusCode: 400,
      body: { error: 'Invalid request payload', issues: summarizeZodIssues(err) },
      isServerFault: false,
    };
  }
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500) {
    const message = err instanceof Error ? err.message : 'Bad request';
    return { statusCode: status, body: { error: message }, isServerFault: false };
  }
  return { statusCode: 500, body: { error: GENERIC_SERVER_MESSAGE }, isServerFault: true };
}
