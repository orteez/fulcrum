/** Minimal structural types so this stays testable in node (no DOM, no real ResizeObserver). */
export interface MeasurableElement {
  getBoundingClientRect(): { width: number };
}
export interface ResizeObserverLike {
  observe(el: MeasurableElement): void;
  disconnect(): void;
}
export type ResizeObserverFactory = new (callback: () => void) => ResizeObserverLike;

/**
 * Reports `el`'s rendered width now and on every resize; returns the cleanup. Called once per element,
 * so a remounted surface (a new element) is observed again instead of keeping a stale width.
 */
export function observeWidth(
  el: MeasurableElement,
  onWidth: (widthPx: number) => void,
  Observer: ResizeObserverFactory | undefined = typeof ResizeObserver === 'undefined'
    ? undefined
    : (ResizeObserver as unknown as ResizeObserverFactory),
): () => void {
  if (!Observer) return () => undefined;
  const update = () => {
    const w = el.getBoundingClientRect().width;
    if (w > 0) onWidth(Math.round(w));
  };
  update();
  const ro = new Observer(update);
  ro.observe(el);
  return () => ro.disconnect();
}
