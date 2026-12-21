import React, { useEffect, useState } from 'react';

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
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (!toast || paused) return;
    const t = setTimeout(onDismiss, durationMs);
    return () => clearTimeout(t);
  }, [toast, paused, durationMs, onDismiss]);

  return (
    <div className="toast-region" aria-live="polite" aria-atomic="true">
      {toast && (
        <div
          className="toast"
          role="status"
          onMouseEnter={() => setPaused(true)}
          onMouseLeave={() => setPaused(false)}
          onFocus={() => setPaused(true)}
          onBlur={() => setPaused(false)}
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
