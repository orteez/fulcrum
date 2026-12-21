import {
  applyNlSuggestion,
  astToFilterChips,
  NBAPlugin,
  type NlCandidate,
  type NlCompileResult,
  type NlParseState,
  type NlSuggestion,
  type PlayerMeta,
  type QueryAST,
} from '@fulcrum/core';

/** Categorical replacement for the old fake "confidence %". */
export const PARSE_STATE_COPY: Record<NlParseState, { label: string; hint: string; tone: 'ok' | 'warn' | 'stop' }> = {
  clear: { label: 'Clear parse', hint: 'Every word was understood.', tone: 'ok' },
  check_parse: { label: 'Check parse', hint: 'Something was ignored, guessed or assumed. Review below.', tone: 'warn' },
  needs_input: { label: 'Needs input', hint: 'Nothing was run. Answer the question below.', tone: 'stop' },
};

export interface ParsedChip {
  id: string;
  kind: 'subject' | 'with' | 'without' | 'filter' | 'min_possessions';
  prefix: string;
  label: string;
  /** The parser guessed this (e.g. a neutral connector became WITH). */
  assumed: boolean;
  /** Value came from the default rather than the query text. */
  isDefault: boolean;
}

type ParseMeta = Pick<NlCompileResult, 'assumptions' | 'defaultsUsed'>;

/** Chips for the "Parsed as" line: subject, WITH/W-O, filters and min possessions (with default marker). */
export function buildParsedChips(
  ast: QueryAST,
  parse: ParseMeta,
  players: readonly PlayerMeta[],
): ParsedChip[] {
  const chips: ParsedChip[] = [];
  for (const c of astToFilterChips(ast, players, NBAPlugin)) {
    if (c.kind === 'min_possessions') continue;
    const assumed =
      (c.kind === 'with_player' || c.kind === 'without_player') &&
      parse.assumptions.includes(`${c.label} treated as ${c.kind === 'with_player' ? 'WITH' : 'W/O'}`);
    chips.push({
      id: c.id,
      kind:
        c.kind === 'subject'
          ? 'subject'
          : c.kind === 'with_player'
            ? 'with'
            : c.kind === 'without_player'
              ? 'without'
              : 'filter',
      prefix: c.prefix,
      label: c.label,
      assumed,
      isDefault: false,
    });
  }
  chips.push({
    id: 'min_poss',
    kind: 'min_possessions',
    prefix: 'MIN',
    label: ast.minPossessions === 0 ? 'Any possessions' : `${ast.minPossessions} poss`,
    assumed: false,
    isDefault: parse.defaultsUsed.includes('minPossessions'),
  });
  return chips;
}

export interface SuggestionAction {
  id: string;
  kind: NlSuggestion['kind'];
  /** Text being questioned, e.g. `murray`. */
  text: string;
  candidate: NlCandidate;
  /** The full query to re-run if the user picks this candidate. */
  rewrittenQuery: string;
}

/** One-click "did you mean" actions; each carries the rewritten query so picking one is a single compile. */
export function buildSuggestionActions(input: string, suggestions: readonly NlSuggestion[]): SuggestionAction[] {
  const actions: SuggestionAction[] = [];
  for (const s of suggestions) {
    for (const c of s.candidates) {
      actions.push({
        id: `${s.kind}:${s.text}:${c.playerId}`,
        kind: s.kind,
        text: s.text,
        candidate: c,
        rewrittenQuery: applyNlSuggestion(input, s, c),
      });
    }
  }
  return actions;
}

/** Prompt shown instead of results when no query could be built. */
export function needsInputPrompt(needs: NlCompileResult['needs']): string {
  if (needs === 'ambiguous_player') return 'Which player did you mean?';
  return 'Which player do you want to analyze? Start with a name, e.g. "Jokic with Murray".';
}
