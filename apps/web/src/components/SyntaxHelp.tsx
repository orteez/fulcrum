import React, { useId } from 'react';
import { usePopover } from './usePopover';

export const SYNTAX_EXAMPLES: ReadonlyArray<{ query: string; meaning: string }> = [
  { query: 'Jokic w/ Murray', meaning: 'Jokic with Murray on the floor, compared with Jokic without Murray' },
  { query: 'Jokic w/o Gordon', meaning: 'Jokic with Gordon off the floor' },
  { query: 'Jokic w/ Murray w/o Gordon', meaning: 'Both at once: Murray on, Gordon off' },
  { query: 'Jokic w/o Murray, w/ Gordon', meaning: 'Commas and "and" keep the last w/ or w/o' },
  { query: 'Jokic w/ Murray min 150 poss', meaning: 'Warn on cohorts under 150 possessions (default 100)' },
  { query: 'Jokic clutch non-garbage', meaning: 'Flags: clutch, non-garbage, playoffs, regular season, b2b, rest advantage' },
  { query: 'Curry down 5+ in Q4', meaning: 'Score margin, quarter or half: down 5+, within 5, Q4, second half' },
  { query: 'Tatum vs top 10 defense since Jan 2026', meaning: 'Opponent strength and date filters' },
];

interface SyntaxHelpProps {
  onUseExample: (query: string) => void;
}

/** "?" popover with copy-ready examples of the natural-language syntax. Closes on Escape/outside click. */
export const SyntaxHelp: React.FC<SyntaxHelpProps> = ({ onUseExample }) => {
  const { open, setOpen, close, wrapRef, triggerRef } = usePopover();
  const panelId = useId();

  return (
    <div className="syntax-help" ref={wrapRef}>
      <button
        ref={triggerRef}
        id="nl-syntax-help-btn"
        type="button"
        className="btn syntax-help-btn"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label="Query syntax help"
        onClick={() => setOpen((v) => !v)}
      >
        ?
      </button>
      {open && (
        <div id={panelId} data-popover-panel className="popover-menu syntax-popover" role="dialog" aria-label="Query syntax examples">
          <p className="syntax-intro">
            Name a player first, then add <strong>w/</strong> (with) or <strong>w/o</strong> (without) teammates and
            optional filters. Click an example to use it.
          </p>
          <ul className="syntax-list">
            {SYNTAX_EXAMPLES.map((ex) => (
              <li key={ex.query}>
                <button
                  type="button"
                  className="syntax-example"
                  onClick={() => {
                    onUseExample(ex.query);
                    close(true);
                  }}
                >
                  <code>{ex.query}</code>
                  <span>{ex.meaning}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
};
