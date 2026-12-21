import { useEffect, useRef, useState } from 'react';
import { DEFAULT_CONTAINER_PX } from '../lib/viewbox-text';

/**
 * Tracks an element's rendered width so SVG text can be sized in screen pixels.
 * Falls back to a desktop default during SSR/tests where ResizeObserver does not exist.
 */
export function useContainerWidth<T extends HTMLElement>(initial = DEFAULT_CONTAINER_PX) {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(initial);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setWidth(Math.round(w));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return { ref, width };
}
