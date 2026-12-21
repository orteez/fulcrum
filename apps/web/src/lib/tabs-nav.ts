/** WAI-ARIA tablist keyboard model: arrows wrap, Home/End jump. Returns the next index or null if unhandled. */
export function nextTabIndex(key: string, current: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (current + 1) % count;
    case 'ArrowLeft':
    case 'ArrowUp':
      return (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/** Roving tabindex: only the selected tab is in the page tab sequence. */
export function tabIndexFor(selected: boolean): 0 | -1 {
  return selected ? 0 : -1;
}
