import { describe, expect, it } from 'vitest';
import { createRequestGuard, isAbortError } from './request-guard';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('isAbortError', () => {
  it('recognises DOMException and Error AbortErrors only', () => {
    expect(isAbortError(new DOMException('aborted', 'AbortError'))).toBe(true);
    const e = new Error('x');
    e.name = 'AbortError';
    expect(isAbortError(e)).toBe(true);
    expect(isAbortError(new Error('boom'))).toBe(false);
    expect(isAbortError(new DOMException('nope', 'NetworkError'))).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
    expect(isAbortError(null)).toBe(false);
  });
});

describe('createRequestGuard', () => {
  it('issues monotonic ids and aborts the previous request on begin()', () => {
    const guard = createRequestGuard();
    const a = guard.begin();
    expect(a.signal.aborted).toBe(false);
    expect(a.isStale()).toBe(false);
    const b = guard.begin();
    expect(b.id).toBe(a.id + 1);
    expect(a.signal.aborted).toBe(true);
    expect(a.isCurrent()).toBe(false);
    expect(a.isStale()).toBe(true);
    expect(b.signal.aborted).toBe(false);
    expect(b.isCurrent()).toBe(true);
    expect(b.isStale()).toBe(false);
  });

  it('ignores a stale response that resolves after a newer request began', async () => {
    const guard = createRequestGuard();
    const applied: string[] = [];
    const slow = deferred<string>();
    const fast = deferred<string>();

    const run = async (d: ReturnType<typeof deferred<string>>) => {
      const req = guard.begin();
      const v = await d.promise;
      if (req.isStale()) return;
      applied.push(v);
    };

    const first = run(slow);
    const second = run(fast);
    fast.resolve('fast');
    slow.resolve('slow'); // out-of-order arrival of the superseded response
    await Promise.all([first, second]);
    expect(applied).toEqual(['fast']);
  });

  it('treats an externally aborted signal as stale even while still the newest request', () => {
    const guard = createRequestGuard();
    const req = guard.begin();
    guard.abort(); // e.g. unmount cleanup
    expect(req.signal.aborted).toBe(true);
    expect(req.isCurrent()).toBe(true); // seq unchanged...
    expect(req.isStale()).toBe(true); // ...but must not touch state
  });

  it('abort() with no request in flight is a no-op', () => {
    expect(() => createRequestGuard().abort()).not.toThrow();
  });

  it('swallows AbortError and errors from superseded requests, but reports real errors on the newest', () => {
    const guard = createRequestGuard();
    const first = guard.begin();
    const second = guard.begin();
    const abort = new DOMException('aborted', 'AbortError');
    const boom = new Error('boom');

    expect(first.shouldReportError(boom)).toBe(false); // superseded
    expect(second.shouldReportError(abort)).toBe(false); // AbortError never surfaces
    expect(second.shouldReportError(boom)).toBe(true);
  });

  it('end-to-end: aborting via a newer begin() rejects the old fetch with AbortError which is swallowed', async () => {
    const guard = createRequestGuard();
    const errors: string[] = [];
    const fakeFetch = (signal: AbortSignal) =>
      new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });

    const req1 = guard.begin();
    const p1 = fakeFetch(req1.signal).catch((err) => {
      if (req1.shouldReportError(err)) errors.push(String(err));
    });
    guard.begin();
    await p1;
    expect(errors).toEqual([]);
  });

  it('loading flag pattern: only the newest request clears loading', () => {
    const guard = createRequestGuard();
    const first = guard.begin();
    const second = guard.begin();
    expect(first.isCurrent()).toBe(false);
    expect(second.isCurrent()).toBe(true);
  });
});
