/**
 * Hook-free request sequencing + abort guard.
 *
 * Every `begin()` bumps a monotonic sequence number, aborts the previous in-flight request and
 * hands back a fresh `AbortSignal`. After every `await`, callers must check `isStale()` before
 * touching React state so late responses from superseded requests are ignored.
 */

export function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' &&
      err instanceof DOMException &&
      err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

export interface GuardedRequest {
  readonly id: number;
  readonly signal: AbortSignal;
  /** True while this request is still the newest one (sequence-only check). */
  isCurrent(): boolean;
  /** True when a newer request superseded this one OR its signal was aborted. Check before every setState. */
  isStale(): boolean;
  /** Errors are surfaced only for the newest request and never for AbortError. */
  shouldReportError(err: unknown): boolean;
}

export interface RequestGuard {
  begin(): GuardedRequest;
  /** Aborts the in-flight request without starting a new one (e.g. on unmount). */
  abort(): void;
}

export function createRequestGuard(): RequestGuard {
  let seq = 0;
  let controller: AbortController | null = null;

  return {
    begin() {
      const id = ++seq;
      controller?.abort();
      const own = new AbortController();
      controller = own;
      const isCurrent = () => seq === id;
      return {
        id,
        signal: own.signal,
        isCurrent,
        isStale: () => !isCurrent() || own.signal.aborted,
        shouldReportError: (err) => isCurrent() && !isAbortError(err),
      };
    },
    abort() {
      controller?.abort();
    },
  };
}
