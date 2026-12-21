import { describe, expect, it } from 'vitest';
import {
  compileNaturalLanguageToAst,
  GOLDEN_NL_CASES,
  NBAPlugin,
  type PlayerMeta,
} from '@fulcrum/core';
import { makeAst } from '../test/fixtures';
import { astToNlText, cohortLabelsFromAst, describeAstChange } from './ast-text';

const player = (id: string, name: string, shortName: string, teamId = 'den'): PlayerMeta => ({
  id,
  sport: 'nba',
  name,
  shortName,
  teamId,
  position: 'G',
  jersey: 1,
  aliases: [],
  archetype: 'x',
});

const PLAYERS: PlayerMeta[] = [
  player('nikola_jokic', 'Nikola Jokic', 'Jokic'),
  player('jamal_murray', 'Jamal Murray', 'Murray'),
  player('aaron_gordon', 'Aaron Gordon', 'Gordon'),
  player('michael_porter_jr', 'Michael Porter Jr.', 'MPJ'),
  player('stephen_curry', 'Stephen Curry', 'Curry', 'gsw'),
  player('draymond_green', 'Draymond Green', 'Draymond', 'gsw'),
  player('jonathan_kuminga', 'Jonathan Kuminga', 'Kuminga', 'gsw'),
  player('wiggins', 'Andrew Wiggins', 'Wiggins', 'gsw'),
  player('jayson_tatum', 'Jayson Tatum', 'Tatum', 'bos'),
  player('jaylen_brown', 'Jaylen Brown', 'Brown', 'bos'),
  player('derrick_white', 'Derrick White', 'White', 'bos'),
  player('jrue_holiday', 'Jrue Holiday', 'Holiday', 'bos'),
  player('kristaps_porzingis', 'Kristaps Porzingis', 'Porzingis', 'bos'),
  player('shai_gilgeous_alexander', 'Shai Gilgeous-Alexander', 'SGA', 'okc'),
  player('chet_holmgren', 'Chet Holmgren', 'Chet', 'okc'),
  player('jalen_williams', 'Jalen Williams', 'JDub', 'okc'),
  player('luguentz_dort', 'Luguentz Dort', 'Dort', 'okc'),
  player('alex_caruso', 'Alex Caruso', 'Caruso', 'okc'),
];

describe('astToNlText', () => {
  it('renders subject, with/without, filters and non-default min possessions', () => {
    const ast = makeAst({
      wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] },
      filter: { type: 'context', flag: 'garbage_time', value: false },
      minPossessions: 150,
    });
    expect(astToNlText(ast, PLAYERS)).toEqual({
      text: 'Jokic w/ Murray w/o Gordon non-garbage min 150 poss',
      lossless: true,
    });
  });

  it('round-trips every golden NL case through compile -> text -> compile', () => {
    const roster = [
      ...PLAYERS,
      player('luka', 'Luka X', 'Luka'),
    ];
    // golden cases reference ids from the real roster; supply compatible fixtures
    const fixtureRoster = roster.map((p) => ({ ...p, aliases: aliasesFor(p.id) }));
    let checked = 0;
    for (const tc of GOLDEN_NL_CASES) {
      const first = compileNaturalLanguageToAst(tc.query, fixtureRoster, NBAPlugin);
      if (!first.ast) continue;
      const { text, lossless } = astToNlText(first.ast, fixtureRoster);
      expect(lossless, tc.id).toBe(true);
      const second = compileNaturalLanguageToAst(text, fixtureRoster, NBAPlugin);
      expect(second.state, `${tc.id}: ${text}`).toBe('clear');
      expect({ ...second.ast, meta: undefined }).toEqual({ ...first.ast, meta: undefined });
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(20);
  });

  it('flags non-expressible filters as lossy instead of inventing text', () => {
    const ast = makeAst({
      wowy: { withIds: [], withoutIds: [] },
      filter: {
        type: 'group',
        op: 'OR',
        children: [
          { type: 'context', flag: 'clutch', value: true },
          { type: 'context', flag: 'playoffs', value: true },
        ],
      },
    });
    const out = astToNlText(ast, PLAYERS);
    expect(out.lossless).toBe(false);
    expect(out.text).toBe('Jokic');
  });
});

function aliasesFor(id: string): string[] {
  const map: Record<string, string[]> = {
    nikola_jokic: ['joker'],
    jamal_murray: ['jamal'],
    aaron_gordon: ['ag'],
    michael_porter_jr: ['mpj', 'porter'],
    stephen_curry: ['steph', 'chef'],
    draymond_green: ['dray'],
    jayson_tatum: ['jt'],
    jaylen_brown: ['jb'],
    derrick_white: ['dwhite'],
    jrue_holiday: ['jrue'],
    kristaps_porzingis: ['kp'],
    shai_gilgeous_alexander: ['sga', 'shai'],
    chet_holmgren: ['holmgren'],
    jalen_williams: ['jdub'],
    luguentz_dort: ['lu dort'],
    alex_caruso: ['ac'],
  };
  return map[id] ?? [];
}

describe('describeAstChange', () => {
  const base = makeAst({ wowy: { withIds: [], withoutIds: [] } });

  it('names added, flipped and removed teammates', () => {
    const added = makeAst({ wowy: { withIds: ['jamal_murray'], withoutIds: [] } });
    expect(describeAstChange(base, added, PLAYERS)).toBe('Query changed: +WITH Murray');
    const flipped = makeAst({ wowy: { withIds: [], withoutIds: ['jamal_murray'] } });
    expect(describeAstChange(added, flipped, PLAYERS)).toBe('Query changed: Murray WITH → W/O');
    expect(describeAstChange(flipped, base, PLAYERS)).toBe('Query changed: −W/O Murray');
  });

  it('reports subject, filter and threshold changes', () => {
    const next = makeAst({
      subjectPlayerId: 'stephen_curry',
      wowy: { withIds: [], withoutIds: [] },
      filter: { type: 'context', flag: 'clutch', value: true },
      minPossessions: 250,
    });
    const msg = describeAstChange(base, next, PLAYERS, NBAPlugin);
    expect(msg).toContain('subject Jokic → Curry');
    expect(msg).toContain('+IS Clutch');
    expect(msg).toContain('min 100 → 250 poss');
  });

  it('handles no previous query and no-op changes', () => {
    expect(describeAstChange(null, base, PLAYERS)).toBe('Query loaded');
    expect(describeAstChange(base, { ...base }, PLAYERS)).toBe('Query updated');
  });
});

describe('cohortLabelsFromAst', () => {
  it('mirrors the engine cohort labels', () => {
    expect(cohortLabelsFromAst(makeAst({ wowy: { withIds: [], withoutIds: [] } }), PLAYERS)).toEqual({ a: 'Jokic ON', b: 'Jokic OFF' });
    expect(cohortLabelsFromAst(makeAst({ wowy: { withIds: ['jamal_murray'], withoutIds: [] } }), PLAYERS)).toEqual({ a: 'w/ Murray', b: 'w/o Murray' });
    expect(cohortLabelsFromAst(makeAst({ wowy: { withIds: [], withoutIds: ['jamal_murray'] } }), PLAYERS)).toEqual({ a: 'w/o Murray', b: 'w/ Murray' });
    expect(
      cohortLabelsFromAst(makeAst({ wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] } }), PLAYERS),
    ).toEqual({ a: 'w/ Murray, w/o Gordon', b: 'Other Jokic min' });
  });
});
