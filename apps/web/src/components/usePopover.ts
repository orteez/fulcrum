import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Shared popover behaviour (SyntaxHelp, "+ Teammate"): Escape closes and returns focus to the trigger,
 * a mousedown outside closes, and opening moves focus to the first control inside the panel so a keyboard
 * user lands in it. `close(true)` (after choosing an item) also returns focus to the trigger.
 */
export function usePopover() {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    wrapRef.current?.querySelector<HTMLElement>('[data-popover-panel] button, [data-popover-panel] [tabindex]')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(true);
    };
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open, close]);

  return { open, setOpen, close, wrapRef, triggerRef };
}
