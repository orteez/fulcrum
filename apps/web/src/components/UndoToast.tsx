import React, { useCallback, useEffect, useRef, useState } from 'react';
import { isPausedFor, restoreFocusTarget } from '../lib/toast-focus';

export interface ToastState {
  id: number;
  message: string;
}

interface UndoToastProps {
  toast: ToastState | null;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onDismiss: () => void;
  /** Auto-dismiss delay; paused while the toast has hover or focus. */
  durationMs?: number;
}

/**
 * Polite live-region toast describing an automatic query rewrite ("Query changed: +WITH Murray"),
 * with a keyboard-focusable Undo. The auto-dismiss timer is cleared on change/unmount.
 */
export const UndoToast: React.FC<UndoToastProps> = ({
  toast,
  canRedo,
  onUndo,
  onRedo,
  onDismiss,
  durationMs = 9000,
}) => {
  // Pause is keyed to the toast it was set for: a dismissed or replaced toast never fires mouseleave/blur,
  // so a bare boolean stayed true and froze the next toast's auto-dismiss.
  const [pausedFor, setPausedFor] = useState<number | null>(null);
  const toastId = toast?.id ?? null;
  const paused = isPausedFor(pausedFor, toastId);
  const setPaused = useCallback(
    (v: boolean) => setPausedFor(v ? toastId : null),
    [toastId],
  );
  const cameFrom = useRef<HTMLElement | null>(null);
  const hadFocus = useRef(false);

  useEffect(() => {
    if (!toast || paused) return;
    const t = setTimeout(onDismiss, durationMs);
    return () => clearTimeout(t);
  }, [toast, paused, durationMs, onDismiss]);

  // When the toast unmounts while it held focus, hand focus back instead of dropping it on <body>.
  useEffect(() => {
    if (toastId !== null || !hadFocus.current) return;
    hadFocus.current = false;
    restoreFocusTarget(cameFrom.current, document.getElementById('main-content'))?.focus();
    cameFrom.current = null;
  }, [toastId]);

  const handleFocus = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    setPaused(true);
    if (!hadFocus.current) {
      hadFocus.current = true;
      const from = e.relatedTarget;
      cameFrom.current = from instanceof HTMLElement && !e.currentTarget.contains(from) ? from : null;
    }
  }, [setPaused]);
  const handleBlur = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setPaused(false);
    const node = e.currentTarget;
    // Focus leaving for good clears the flag; a node removed by dismiss/Undo keeps it so focus is handed back.
    setTimeout(() => {
      if (node.isConnected) hadFocus.current = false;
    }, 0);
  }, [setPaused]);

  return (
    <div className="toast-region" aria-live="polite" aria-atomic="true">
      {toast && (
        <div
          className="toast"
          role="status"
          onMouseEnter={() => setPaused(true)}
          onMouseLeave={() => setPaused(false)}
          onFocus={handleFocus}
          onBlur={handleBlur}
        >
          <span className="toast-msg">{toast.message}</span>
          <button type="button" className="btn toast-btn" onClick={onUndo}>
            Undo
          </button>
          {canRedo && (
            <button type="button" className="btn toast-btn" onClick={onRedo}>
              Redo
            </button>
          )}
          <button type="button" className="btn btn-ghost toast-btn" onClick={onDismiss} aria-label="Dismiss notification">
            ×
          </button>
        </div>
      )}
    </div>
  );
};
