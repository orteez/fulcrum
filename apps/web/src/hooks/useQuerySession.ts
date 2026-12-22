import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  compileNlQuery,
  executeQueryAst,
  fetchChemistryGraph,
  fetchMeta,
  fetchStintRibbons,
} from '../api/client';
import { historyShortcut, isTextEditingTarget } from '../lib/ast-history';
import type { SessionState } from '../lib/query-session';
import { selectShareView } from '../lib/query-session';
import { createSessionController, type SessionController } from '../lib/session-controller';
import { buildShareUrl } from '../lib/url-sync';

export interface QuerySession {
  state: SessionState;
  actions: SessionController;
}

/**
 * Thin React binding for the query session (ADR-0023). All state transitions live in
 * `lib/query-session.ts` (pure reducer) and all async/race logic in `lib/session-controller.ts`
 * (built on `createRequestGuard`); this hook only wires lifecycle and browser side effects:
 * initial metadata hydration, abort on unmount, address-bar sync and the undo/redo shortcut.
 */
export function useQuerySession(): QuerySession {
  const [controller] = useState(() =>
    createSessionController({
      api: {
        fetchMeta: (sport) => fetchMeta(sport),
        compileNlQuery,
        executeQueryAst,
        fetchChemistryGraph,
        fetchStintRibbons,
      },
      getSearch: () => window.location.search,
    }),
  );
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);

  useEffect(() => () => controller.dispose(), [controller]);
  useEffect(() => controller.loadMeta(), [controller]);

  // Keep the address bar shareable: ast + tab + game always travel together.
  const { ast, activeTab, selectedGameId } = state;
  useEffect(() => {
    const view = selectShareView({ ast, activeTab, selectedGameId });
    if (!view) return;
    try {
      window.history.replaceState({}, '', buildShareUrl(window.location.href, view));
    } catch {
      // Ignore URL update errors in constrained environments
    }
  }, [ast, activeTab, selectedGameId]);

  // Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z redo, only when focus is not in a text field.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const action = historyShortcut(e);
      if (!action) return;
      if (isTextEditingTarget(e.target as HTMLElement | null)) return;
      e.preventDefault();
      controller.stepHistory(action);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [controller]);

  return { state, actions: controller };
}
