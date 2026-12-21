import { describe, expect, it } from 'vitest';
import {
  collectFilterPlayerIds,
  compileNaturalLanguageToAst,
  exceedsJsonDepth,
  findAstContradiction,
  measureFilterTree,
  NBAPlugin,
  normalizeQueryAst,
  QueryASTSchema,
  summarizeZodIssues,
  type PlayerMeta,
} from '../index.js';

describe('AST resource limits (ADR-0018)', () => {
  const base = { version: 1, sport: 'nba', subjectPlayerId: 'nikola_jokic' };
  const nestNot = (depth: number): unknown => {
    let node: unknown = { type: 'context', flag: 'clutch', value: true };
    for (let i = 1; i < depth; i++) node = { type: 'not', child: node };
    return node;
  };

  it('accepts depth 8 and rejects depth 9', () => {
    expect(QueryASTSchema.safeParse({ ...base, filter: nestNot(8) }).success).toBe(true);
    expect(QueryASTSchema.safeParse({ ...base, filter: nestNot(9) }).success).toBe(false);
  });

  it('rejects a 200k-deep filter without overflowing the stack', () => {
    const deep = nestNot(200_000);
    const t0 = performance.now();
    const res = QueryASTSchema.safeParse({ ...base, filter: deep });
    expect(res.success).toBe(false);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(measureFilterTree(deep).truncated).toBe(true);
    expect(exceedsJsonDepth(deep, 32)).toBe(true);
  });

  it('caps total filter nodes at 100 and ids per list at 30', () => {
    const leaf = { type: 'context', flag: 'clutch', value: true };
    const wide = (n: number) => ({ type: 'group', op: 'AND', children: Array.from({ length: n }, () => leaf) });
    expect(QueryASTSchema.safeParse({ ...base, filter: wide(99) }).success).toBe(true);
    expect(QueryASTSchema.safeParse({ ...base, filter: wide(100) }).success).toBe(false);
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
    expect(QueryASTSchema.safeParse({ ...base, wowy: { withIds: ids(30), withoutIds: [] } }).success).toBe(true);
    expect(QueryASTSchema.safeParse({ ...base, wowy: { withIds: ids(31), withoutIds: [] } }).success).toBe(false);
    expect(
      QueryASTSchema.safeParse({ ...base, filter: { type: 'lineup', side: 'team', op: 'has_any', playerIds: ids(31) } }).success,
    ).toBe(false);
  });

  it('flattens Zod errors to at most 10 {path,message} issues with no nested unionErrors', () => {
    const junk = { type: 'group', op: 'AND', children: Array.from({ length: 90 }, () => ({ type: 'bogus' })) };
    const res = QueryASTSchema.safeParse({ ...base, filter: junk });
    expect(res.success).toBe(false);
    if (res.success) return;
    const flat = summarizeZodIssues(res.error);
    expect(flat.length).toBeLessThanOrEqual(10);
    expect(JSON.stringify(flat)).not.toContain('unionErrors');
    expect(JSON.stringify(flat).length).toBeLessThan(4000);
    expect(Object.keys(flat[0]!).sort()).toEqual(['message', 'path']);
  });

  it('normalizes id sets (sorted, de-duplicated, subject dropped) and detects contradictions', () => {
    const ast = QueryASTSchema.parse({
      ...base,
      wowy: { withIds: ['b', 'a', 'a', 'nikola_jokic'], withoutIds: ['z', 'y'] },
      filter: { type: 'lineup', side: 'team', op: 'has_all', playerIds: ['q', 'p', 'q'] },
    });
    const norm = normalizeQueryAst(ast);
    expect(norm.wowy).toEqual({ withIds: ['a', 'b'], withoutIds: ['y', 'z'] });
    expect(collectFilterPlayerIds(norm.filter)).toEqual(['p', 'q']);
    expect(findAstContradiction(ast)).toBeNull();
    expect(findAstContradiction({ ...ast, wowy: { withIds: ['a'], withoutIds: ['a'] } })).toMatch(/overlap/);
    expect(findAstContradiction({ ...ast, wowy: { withIds: [], withoutIds: ['nikola_jokic'] } })).toMatch(/subjectPlayerId/);
  });
});

describe('NL min-possession operators (AGENTS rule 8: no \\b around punctuation)', () => {
  const players: PlayerMeta[] = [
    { id: 'nikola_jokic', sport: 'nba', name: 'Nikola Jokic', shortName: 'Jokic', teamId: 'den', position: 'C', jersey: 15, aliases: ['joker', 'nikola'], archetype: 'Hub' },
  ];
  const compile = (q: string) => compileNaturalLanguageToAst(q, players, NBAPlugin).ast?.minPossessions;

  it.each([
    ['jokic >= 200 poss', 200],
    ['jokic >=200', 200],
    ['jokic >200 poss', 200],
    ['jokic at least 150 possessions', 150],
    ['jokic min 80', 80],
    ['jokic 300 poss', 300],
  ])('%s -> minPossessions %i', (q, expected) => {
    expect(compile(q)).toBe(expected);
  });
});
