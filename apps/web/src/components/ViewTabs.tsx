import React, { useRef } from 'react';
import { nextTabIndex, tabIndexFor } from '../lib/tabs-nav';
import type { ViewTab } from '../lib/url-sync';

export const VIEW_TAB_DEFS: ReadonlyArray<{ id: ViewTab; label: string }> = [
  { id: 'wowy', label: 'Shot court & splits' },
  { id: 'chemistry', label: 'Teammate chemistry' },
  { id: 'ribbons', label: 'Game timeline' },
];

interface ViewTabsProps {
  active: ViewTab;
  onSelect: (tab: ViewTab) => void;
}

/** WAI-ARIA tablist with roving tabindex and arrow/Home/End navigation. */
export const ViewTabs: React.FC<ViewTabsProps> = ({ active, onSelect }) => {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  const onKeyDown = (e: React.KeyboardEvent, index: number) => {
    const next = nextTabIndex(e.key, index, VIEW_TAB_DEFS.length);
    if (next === null) return;
    e.preventDefault();
    const def = VIEW_TAB_DEFS[next];
    if (!def) return;
    refs.current[next]?.focus();
    onSelect(def.id);
  };

  return (
    <div className="view-tabs" role="tablist" aria-label="Analytics views">
      {VIEW_TAB_DEFS.map((def, i) => {
        const selected = def.id === active;
        return (
          <button
            key={def.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            id={`tab-${def.id}`}
            type="button"
            role="tab"
            className={`view-tab ${selected ? 'active' : ''}`}
            aria-selected={selected}
            aria-controls={`panel-${def.id}`}
            tabIndex={tabIndexFor(selected)}
            onClick={() => onSelect(def.id)}
            onKeyDown={(e) => onKeyDown(e, i)}
          >
            {def.label}
          </button>
        );
      })}
    </div>
  );
};
