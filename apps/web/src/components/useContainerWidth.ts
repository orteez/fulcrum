import { useEffect, useState } from 'react';
import { observeWidth } from '../lib/observe-width';
import { DEFAULT_CONTAINER_PX } from '../lib/viewbox-text';

/**
 * Tracks an element's rendered width so SVG text can be sized in screen pixels.
 * Falls back to a desktop default during SSR/tests where ResizeObserver does not exist.
 *
 * `ref` is a callback ref held in state, so every (re)mounted element is observed: a surface that is
 * unmounted and mounted again (StintRibbons game <-> season view) no longer keeps a stale width.
 */
export function useContainerWidth<T extends HTMLElement>(initial = DEFAULT_CONTAINER_PX) {
  const [el, setEl] = useState<T | null>(null);
  const [width, setWidth] = useState(initial);

  useEffect(() => {
    if (!el) return;
    return observeWidth(el, setWidth);
  }, [el]);

  return { ref: setEl, width };
}
