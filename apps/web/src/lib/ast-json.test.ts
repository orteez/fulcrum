import { describe, expect, it } from 'vitest';
import { makeAst } from '../test/fixtures';
import { parseAstJson } from './ast-json';

describe('parseAstJson', () => {
  it('accepts a valid AST', () => {
    const ast = makeAst();
    expect(parseAstJson(JSON.stringify(ast))).toEqual({ ok: true, ast });
  });

  it('summarises schema failures to at most three issues and never dumps a ZodError', () => {
    const bad = { ...makeAst(), version: 9, sport: 5, subjectPlayerId: 3, minPossessions: 'x', customMetrics: 4 };
    const res = parseAstJson(JSON.stringify(bad));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.startsWith('This is not a valid query.')).toBe(true);
    expect(res.error.split(';').length).toBeLessThanOrEqual(4);
    expect(res.error).toContain('more problem');
    expect(res.error).not.toContain('"code"');
    expect(res.error).not.toContain('invalid_type');
    expect(res.error.length).toBeLessThan(600);
  });

  it('gives a plain message for malformed JSON', () => {
    const res = parseAstJson('{ nope');
    expect(res).toEqual({ ok: false, error: expect.stringContaining('not valid JSON') });
  });
});
