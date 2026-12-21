/** Minimum effective on-screen text size (CSS px) for chart labels. */
export const MIN_TEXT_PX = 12;

/**
 * SVG text is sized in viewBox units, so it shrinks with the container. Returns the font size (in viewBox
 * units) that keeps text at least `minPx` on screen: `max(base, minPx * viewBoxWidth / containerPx)`.
 */
export function fontUnits(baseUnits: number, containerPx: number, viewBoxWidth: number, minPx = MIN_TEXT_PX): number {
  if (!Number.isFinite(containerPx) || containerPx <= 0) return baseUnits;
  return Math.max(baseUnits, (minPx * viewBoxWidth) / containerPx);
}

/** Effective on-screen size in CSS px for a font size given in viewBox units. */
export function effectivePx(fontSizeUnits: number, containerPx: number, viewBoxWidth: number): number {
  return (fontSizeUnits * containerPx) / viewBoxWidth;
}

/** Narrow containers get fewer numeric labels so enlarged text never collides. */
export function labelBudget(containerPx: number, wide = 6, narrow = 4): number {
  return containerPx < 480 ? narrow : wide;
}

export const NARROW_BREAKPOINT_PX = 720;
export const DEFAULT_CONTAINER_PX = 640;
