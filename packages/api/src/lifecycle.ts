/**
 * Process lifecycle helper (ADR-0017): idempotent shutdown with a forced-exit watchdog, usable
 * BEFORE the server (and its potentially long dataset seed) exists.
 */
export interface ShutdownControllerOptions {
  /** Closes the app; may be undefined while the server is still booting/seeding. */
  close: () => Promise<void> | void;
  exit: (code: number) => void;
  log?: (message: string) => void;
  /** Hard deadline after which the process exits non-zero even if `close` hangs. Default 10s. */
  forceExitMs?: number;
}

export interface ShutdownController {
  /** Aborts in-flight boot work (seeding) when shutdown starts. */
  readonly signal: AbortSignal;
  readonly isShuttingDown: boolean;
  shutdown(reason: string): Promise<void>;
}

export function createShutdownController(options: ShutdownControllerOptions): ShutdownController {
  const { close, exit, log = () => undefined, forceExitMs = 10_000 } = options;
  const abort = new AbortController();
  let started = false;

  return {
    signal: abort.signal,
    get isShuttingDown() {
      return started;
    },
    async shutdown(reason: string) {
      if (started) return; // re-entrancy guard: repeated SIGTERM/SIGINT must not double-close
      started = true;
      log(`Received ${reason}, shutting down Fulcrum API...`);
      abort.abort();
      const timer = setTimeout(() => {
        log(`Graceful shutdown exceeded ${forceExitMs}ms; forcing exit.`);
        exit(1);
      }, forceExitMs);
      timer.unref();
      try {
        await close();
        clearTimeout(timer);
        exit(0);
      } catch (err) {
        clearTimeout(timer);
        log(`Shutdown error: ${err instanceof Error ? err.message : String(err)}`);
        exit(1);
      }
    },
  };
}
