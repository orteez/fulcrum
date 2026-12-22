/**
 * Where keyboard focus should go when the toast unmounts (dismiss, Undo, Redo, auto-dismiss while focused).
 * Returns the element focus came from when it is still in the document; otherwise the supplied fallback
 * (the `main` landmark), so a keyboard user is never dropped back to the top of the page.
 */
export interface FocusLike {
  isConnected: boolean;
  focus(): void;
}

export function restoreFocusTarget<T extends FocusLike>(previous: T | null, fallback: T | null): T | null {
  if (previous?.isConnected) return previous;
  return fallback?.isConnected ? fallback : null;
}

/** Auto-dismiss is paused only for the toast the pause was set on; a different or absent toast is never paused. */
export function isPausedFor(pausedFor: number | null, toastId: number | null): boolean {
  return pausedFor !== null && pausedFor === toastId;
}
