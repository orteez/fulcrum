import { QueryASTSchema, type QueryAST } from '@fulcrum/core';

/**
 * The deterministic query mix used by the scale benchmark (ADR-0026): the same 10 subject/WOWY pairs x 5
 * context-filter variants as the `OLAP Latency` gate in `run-eval.ts` (50 diverse ASTs), so 1x numbers are
 * directly comparable with the default eval gate.
 */
const BASE_PAIRS: ReadonlyArray<readonly [string, readonly string[], readonly string[]]> = [
  ['nikola_jokic', ['jamal_murray'], ['aaron_gordon']],
  ['nikola_jokic', ['jamal_murray'], []],
  ['nikola_jokic', [], ['jamal_murray']],
  ['nikola_jokic', [], []],
  ['stephen_curry', ['draymond_green'], []],
  ['stephen_curry', [], ['draymond_green']],
  ['jayson_tatum', ['derrick_white', 'jrue_holiday'], []],
  ['jayson_tatum', [], ['jaylen_brown']],
  ['shai_gilgeous_alexander', ['chet_holmgren'], []],
  ['shai_gilgeous_alexander', ['jalen_williams'], ['luguentz_dort']],
];

const FILTER_VARIANTS: ReadonlyArray<QueryAST['filter']> = [
  undefined,
  { type: 'context', flag: 'garbage_time', value: false },
  { type: 'context', flag: 'clutch', value: true },
  { type: 'context', flag: 'playoffs', value: true },
  {
    type: 'group',
    op: 'AND',
    children: [
      { type: 'context', flag: 'garbage_time', value: false },
      { type: 'range', field: 'score_diff', min: -8, max: 8 },
    ],
  },
];

export interface ScaleWorkloads {
  /** 50 ASTs for `/api/query`. */
  query: QueryAST[];
  /** Every third query AST (17): chemistry cost depends on team + filter, not on the WOWY lists. */
  chemistry: QueryAST[];
  /** Same subset as chemistry, default ribbon game (latest game of the subject's team). */
  ribbons: QueryAST[];
}

export function buildScaleWorkloads(): ScaleWorkloads {
  const query: QueryAST[] = [];
  for (const [subject, withIds, withoutIds] of BASE_PAIRS) {
    for (const filter of FILTER_VARIANTS) {
      query.push(
        QueryASTSchema.parse({
          version: 1,
          sport: 'nba',
          subjectPlayerId: subject,
          wowy: { withIds: [...withIds], withoutIds: [...withoutIds] },
          filter,
          minPossessions: 100,
          customMetrics: [],
        }),
      );
    }
  }
  const subset = query.filter((_, i) => i % 3 === 0);
  return { query, chemistry: subset, ribbons: subset };
}

export type MixedTaskKind = 'query' | 'chemistry' | 'ribbons';

export interface MixedTask {
  kind: MixedTaskKind;
  ast: QueryAST;
}

/**
 * One round of the concurrent workload: 12 mixed calls (6 query, 3 chemistry, 3 ribbons), distinct cache
 * keys, issued together like the UI firing all three endpoints for several tabs/users at once. `round`
 * rotates through the ASTs so successive rounds touch different data.
 */
export function buildMixedRound(workloads: ScaleWorkloads, round: number): MixedTask[] {
  const pick = (list: QueryAST[], i: number): QueryAST => list[(round * 7 + i) % list.length]!;
  const tasks: MixedTask[] = [];
  for (let i = 0; i < 6; i++) tasks.push({ kind: 'query', ast: pick(workloads.query, i) });
  for (let i = 0; i < 3; i++) tasks.push({ kind: 'chemistry', ast: pick(workloads.chemistry, i) });
  for (let i = 0; i < 3; i++) tasks.push({ kind: 'ribbons', ast: pick(workloads.ribbons, i) });
  return tasks;
}
