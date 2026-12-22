import { describe, expect, it } from 'vitest';
import {
  compileNaturalLanguageToAst,
  NBAPlugin,
  NL_AMBIGUITY_FIXTURE_PLAYERS,
  type PlayerMeta,
} from '@fulcrum/core';
import { makeAst } from '../test/fixtures';
import { buildParsedChips, buildSuggestionActions, needsInputPrompt, PARSE_STATE_COPY } from './nl-view';

const mk = (id: string, name: string, shortName: string): PlayerMeta => ({
  id, sport: 'nba', name, shortName, teamId: 'den', position: 'G', jersey: 1, aliases: [], archetype: 'x',
});
const PLAYERS = [
  mk('nikola_jokic', 'Nikola Jokic', 'Jokic'),
  mk('jamal_murray', 'Jamal Murray', 'Murray'),
  mk('aaron_gordon', 'Aaron Gordon', 'Gordon'),
];

describe('nl-view', () => {
  it('has categorical states and no percentage anywhere', () => {
    expect(Object.keys(PARSE_STATE_COPY)).toEqual(['clear', 'check_parse', 'needs_input']);
    for (const v of Object.values(PARSE_STATE_COPY)) {
      expect(v.label).not.toMatch(/%/);
    }
  });

  it('marks the min-possessions default and assumed WITH chips in the Parsed-as line', () => {
    const res = compileNaturalLanguageToAst('Jokic vs Murray', PLAYERS, NBAPlugin);
    const chips = buildParsedChips(res.ast!, res, PLAYERS);
    expect(chips.map((c) => c.kind)).toEqual(['subject', 'with', 'min_possessions']);
    expect(chips.find((c) => c.kind === 'with')).toMatchObject({ label: 'Murray', assumed: true });
    expect(chips.find((c) => c.kind === 'min_possessions')).toMatchObject({ label: '100 poss', isDefault: true });

    const explicit = compileNaturalLanguageToAst('Jokic w/ Murray min 150 poss', PLAYERS, NBAPlugin);
    const chips2 = buildParsedChips(explicit.ast!, explicit, PLAYERS);
    expect(chips2.find((c) => c.kind === 'with')?.assumed).toBe(false);
    expect(chips2.find((c) => c.kind === 'min_possessions')).toMatchObject({ label: '150 poss', isDefault: false });
  });

  it('renders filters and "any" min possessions', () => {
    const ast = makeAst({ wowy: { withIds: [], withoutIds: [] }, minPossessions: 0, filter: { type: 'context', flag: 'clutch', value: true } });
    const chips = buildParsedChips(ast, { assumptions: [], defaultsUsed: [] }, PLAYERS);
    expect(chips.map((c) => c.kind)).toEqual(['subject', 'filter', 'min_possessions']);
    expect(chips[2]?.label).toBe('Any possessions');
  });

  it('builds one-click did-you-mean actions with the rewritten query', () => {
    const roster = [...PLAYERS, ...NL_AMBIGUITY_FIXTURE_PLAYERS];
    const res = compileNaturalLanguageToAst('Jokic with Murray', roster, NBAPlugin);
    const actions = buildSuggestionActions('Jokic with Murray', res.suggestions);
    expect(actions.map((a) => a.rewrittenQuery).sort()).toEqual([
      'Jokic with Jamal Murray',
      'Jokic with Keegan Murray',
    ]);
    expect(needsInputPrompt(res.needs)).toBe('Which player did you mean?');
    expect(needsInputPrompt('needs_subject')).toContain('Start with a name');
  });
});
