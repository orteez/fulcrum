import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QueryASTSchema } from '@fulcrum/core';
import { evaluateQueryWithOracle, FulcrumQueryRunner, TRADE, writeTradedDataset } from '@fulcrum/engine';

/**
 * ADR-0028: a midseason trade must not mix teams or dates. The expectations come from raw fixture rows (the
 * new team's games from the mover's first appearance for it), not from the SQL or oracle cohort convention.
 */
export async function runTradedPlayerGate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-eval-trade-'));
  const failed: string[] = [];
  let games = 0;
  try {
    const data = await writeTradedDataset(dir);
    const newTeam = data.stints.filter((s) => s.offense_team_id === TRADE.to);
    const debut = newTeam.filter((s) => s.offense_ids.includes(TRADE.playerId)).map((s) => s.game_date).sort()[0]!;
    const tenure = newTeam.filter((s) => s.game_date >= debut);
    games = new Set(tenure.map((s) => s.game_id)).size;
    const teamPossessions = tenure.reduce((a, s) => a + s.possessions, 0);

    const runner = await FulcrumQueryRunner.create(dir, { cacheSize: 0 });
    try {
      const ast = QueryASTSchema.parse({
        version: 1,
        subjectPlayerId: TRADE.playerId,
        wowy: { withIds: [], withoutIds: [] },
      });
      const res = await runner.executeQuery(ast);
      const { cohortA, cohortB } = res.rawTotals;
      const court = (k: 'withAttempts' | 'withoutAttempts') => res.deltaCourt.zones.reduce((a, z) => a + z[k], 0);
      if (Math.abs(cohortA.off.possessions + cohortB.off.possessions - teamPossessions) > 1e-6) failed.push('possessions');
      if (court('withAttempts') !== cohortA.off.fga || court('withoutAttempts') !== cohortB.off.fga) failed.push('fga');
      const ribbons = await runner.executeRibbonQuery(ast);
      const tenureIds = new Set(tenure.map((s) => s.game_id));
      if (!ribbons.availableGames.every((g) => tenureIds.has(g.gameId))) failed.push('ribbon-games');
      const oracle = evaluateQueryWithOracle(ast, TRADE.to, data.stints, data.events);
      if (Math.abs(oracle.cohortA.off.possessions - cohortA.off.possessions) > 1e-6) failed.push('oracle:a');
      if (Math.abs(oracle.cohortB.off.possessions - cohortB.off.possessions) > 1e-6) failed.push('oracle:b');
    } finally {
      runner.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return {
    name: 'Traded Player Identity Audit',
    passed: failed.length === 0,
    metric: `${games} tenure games, ${failed.length} failures`,
    threshold: 'ON + OFF = tenure team possessions, card FGA = court shots, oracle parity (ADR-0028)',
    details: { failed },
  };
}
