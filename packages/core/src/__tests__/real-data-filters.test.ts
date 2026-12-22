import { describe, expect, it } from 'vitest';
import { astToFilterChips, removeChipById } from '../ast/chips.js';
import { QueryASTSchema, type FilterNode } from '../ast/query-ast.js';
import { decodeAstFromUrlParam, encodeAstToUrlParam } from '../ast/url-codec.js';
import { classifyNbaShotZone, NBAPlugin } from '../nba/plugin.js';
import { compileNaturalLanguageToAst } from '../nl/compiler.js';
import type { PlayerMeta } from '../schema/player.js';

const player = (id: string, name: string): PlayerMeta => ({
  id,
  sport: 'nba',
  name,
  shortName: name.split(' ')[1]!,
  teamId: 'den',
  position: 'G',
  jersey: 1,
  aliases: [],
  archetype: 'x',
});
const PLAYERS = [player('nikola_jokic', 'Nikola Jokic'), player('jamal_murray', 'Jamal Murray')];
const filterOf = (query: string) => compileNaturalLanguageToAst(query, PLAYERS, NBAPlugin).ast?.filter;

describe('recorded shot value settles the zone (ADR-0029)', () => {
  it('moves only shots whose coordinates contradict it', () => {
    // 23.7 ft from the rim, straight on: coordinates alone say mid-range.
    expect(classifyNbaShotZone(0, 4.75 + 23.7)).toMatch(/^mid_/);
    expect(classifyNbaShotZone(0, 4.75 + 23.7, true)).toBe('atb_3');
    expect(classifyNbaShotZone(-21.8, 6, true)).toBe('corner_3_left');
    expect(classifyNbaShotZone(21.8, 6, true)).toBe('corner_3_right');
    expect(classifyNbaShotZone(0, 4.75 + 23.9, false)).toBe('mid_right');
    expect(classifyNbaShotZone(-22.1, 5, false)).toBe('mid_left');
    expect(classifyNbaShotZone(0, 6, false)).toBe('rim');
    expect(classifyNbaShotZone(0, 30, true)).toBe('atb_3');
  });
});

describe('season filter in the AST (ADR-0029)', () => {
  const season: FilterNode = { type: 'season', seasons: ['2025-26'] };
  const ast = QueryASTSchema.parse({ version: 1, subjectPlayerId: 'nikola_jokic', filter: season });

  it('survives the URL codec and projects to a removable chip', () => {
    expect(decodeAstFromUrlParam(encodeAstToUrlParam(ast))).toEqual(ast);
    const chip = astToFilterChips(ast, PLAYERS, NBAPlugin).find((c) => c.kind === 'season')!;
    expect(chip).toMatchObject({ prefix: 'SEASON', label: '2025-26' });
    expect(removeChipById(ast, chip.id).filter).toBeUndefined();
  });

  it('rejects season labels that could carry SQL, and empty lists', () => {
    for (const seasons of [["2025-26' OR 1=1 --"], [], ['x'.repeat(17)]]) {
      expect(QueryASTSchema.safeParse({ ...ast, filter: { type: 'season', seasons } }).success).toBe(false);
    }
  });

  it('parses seasons without mistaking dates or bare numbers for them', () => {
    expect(filterOf('Jokic season 2025-26')).toEqual(season);
    expect(filterOf('Jokic excluding 2023-24 and 2024-25 seasons')).toEqual({
      type: 'not',
      child: { type: 'season', seasons: ['2023-24', '2024-25'] },
    });
    expect(filterOf('Jokic since 2026-02-01')).toEqual({ type: 'date_range', start: '2026-02-01' });
    expect(filterOf('Jokic 2025-28')).toBeUndefined();
    const vague = compileNaturalLanguageToAst('Jokic last season', PLAYERS, NBAPlugin);
    expect(vague.ast?.filter).toBeUndefined();
    expect(vague.state).toBe('check_parse');
  });
});
