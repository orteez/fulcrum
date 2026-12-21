import { describe, expect, it } from 'vitest';
import { makeAst } from '../test/fixtures';
import { cycleChemistryTeammate } from './wowy-toggle';

describe('cycleChemistryTeammate', () => {
  it('cycles neutral -> with -> without -> neutral', () => {
    let ast = makeAst({ wowy: { withIds: [], withoutIds: [] } });
    ast = cycleChemistryTeammate(ast, 'jamal_murray');
    expect(ast.wowy).toEqual({ withIds: ['jamal_murray'], withoutIds: [] });
    ast = cycleChemistryTeammate(ast, 'jamal_murray');
    expect(ast.wowy).toEqual({ withIds: [], withoutIds: ['jamal_murray'] });
    ast = cycleChemistryTeammate(ast, 'jamal_murray');
    expect(ast.wowy).toEqual({ withIds: [], withoutIds: [] });
  });

  it('leaves other teammates untouched and never mutates the input', () => {
    const ast = makeAst({ wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] } });
    const snapshot = JSON.parse(JSON.stringify(ast));
    const next = cycleChemistryTeammate(ast, 'michael_porter_jr');
    expect(next.wowy.withIds).toEqual(['jamal_murray', 'michael_porter_jr']);
    expect(next.wowy.withoutIds).toEqual(['aaron_gordon']);
    expect(ast).toEqual(snapshot);
  });

  it('ignores the subject player', () => {
    const ast = makeAst({ wowy: { withIds: [], withoutIds: [] } });
    expect(cycleChemistryTeammate(ast, ast.subjectPlayerId)).toEqual(ast);
  });
});
