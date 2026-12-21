import { addPlayerToWowy, removePlayerFromWowy, type QueryAST } from '@fulcrum/core';

/**
 * Chemistry-graph teammate click cycle: neutral -> WITH -> WITHOUT -> neutral.
 */
export function cycleChemistryTeammate(ast: QueryAST, playerId: string): QueryAST {
  if (ast.wowy.withIds.includes(playerId)) {
    return addPlayerToWowy(ast, playerId, 'without');
  }
  if (ast.wowy.withoutIds.includes(playerId)) {
    return removePlayerFromWowy(ast, playerId);
  }
  return addPlayerToWowy(ast, playerId, 'with');
}
