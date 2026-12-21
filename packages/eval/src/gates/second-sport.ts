import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compileNaturalLanguageToAst,
  decodeAstFromUrlParam,
  encodeAstToUrlParam,
  getSportPlugin,
  HOCKEY_GOLDEN_NL_CASES,
  HOCKEY_PLAYERS,
} from '@fulcrum/core';
import {
  evaluateQueryWithOracle,
  FulcrumQueryRunner,
  generateHockeyDataset,
  generateRandomAsts,
  writeHockeyDatasetToParquet,
} from '@fulcrum/engine';

/**
 * ADR-0025: the sport-agnostic boundary holds only if a second sport runs end to end. Gates hockey NL
 * golden cases and SQL vs oracle raw totals on seeded random ASTs, on a freshly seeded hockey dataset.
 */
export async function runSecondSportGate() {
  const plugin = getSportPlugin('hockey');
  const failed: string[] = [];

  for (const g of HOCKEY_GOLDEN_NL_CASES) {
    const ast = compileNaturalLanguageToAst(g.query, HOCKEY_PLAYERS, plugin).ast;
    const ok =
      ast !== null &&
      ast.sport === 'hockey' &&
      ast.subjectPlayerId === g.expected.subjectPlayerId &&
      ast.wowy.withIds.join() === g.expected.withIds.join() &&
      ast.wowy.withoutIds.join() === g.expected.withoutIds.join() &&
      ast.minPossessions === g.expected.minPossessions &&
      JSON.stringify(ast.filter) === JSON.stringify(g.expected.filter) &&
      JSON.stringify(decodeAstFromUrlParam(encodeAstToUrlParam(ast))) === JSON.stringify(ast);
    if (!ok) failed.push(`nl:${g.id}`);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-eval-hockey-'));
  const asts = generateRandomAsts(20260421, 100, HOCKEY_PLAYERS);
  let nonEmpty = 0;
  try {
    await writeHockeyDatasetToParquet(dir);
    const data = generateHockeyDataset();
    const runner = await FulcrumQueryRunner.create(dir, { cacheSize: 0 });
    try {
      for (const [i, ast] of asts.entries()) {
        const res = await runner.executeQuery(ast);
        const teamId = HOCKEY_PLAYERS.find((p) => p.id === ast.subjectPlayerId)!.teamId;
        const oracle = evaluateQueryWithOracle(ast, teamId, data.stints, data.events);
        const same = (['cohortA', 'cohortB'] as const).every((cohort) =>
          (['off', 'def'] as const).every((side) =>
            Object.entries(oracle[cohort][side]).every(
              ([field, value]) =>
                Math.abs(res.rawTotals[cohort][side][field as keyof typeof oracle.cohortA.off] - value) <= 1e-6,
            ),
          ),
        );
        if (!same) failed.push(`oracle:${i}`);
        if (res.cohortA.possessions > 0) nonEmpty++;
      }
    } finally {
      runner.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (nonEmpty <= 40) failed.push('random ASTs are mostly empty');

  return {
    name: 'Second Sport (hockey) Audit',
    passed: failed.length === 0,
    metric: `${HOCKEY_GOLDEN_NL_CASES.length} NL cases, ${asts.length} random ASTs (${nonEmpty} non-empty), ${failed.length} failures`,
    threshold: '100% NL match and exact oracle parity (ADR-0025)',
    details: { failed },
  };
}
