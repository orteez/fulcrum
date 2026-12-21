import type { FilterNode, QueryAST } from '@fulcrum/core';

const SAFE_ID_RE = /^[a-z0-9_-]+$/i;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function assertSafeId(id: string): string {
  if (!SAFE_ID_RE.test(id)) {
    throw new Error(`Unsafe identifier "${id}" rejected by SQL compiler`);
  }
  return id;
}

function assertSafeDate(dateStr: string): string {
  if (!SAFE_DATE_RE.test(dateStr)) {
    throw new Error(`Invalid date "${dateStr}" rejected by SQL compiler`);
  }
  return dateStr;
}

function sqlIdList(ids: readonly string[]): string {
  return `[${ids.map((id) => `'${assertSafeId(id)}'`).join(', ')}]`;
}

export type QueryPerspective = 'offense' | 'defense' | 'event';

/**
 * Compiles a recursive FilterNode into a safe DuckDB SQL boolean expression.
 * For `defense` stints, team/opponent arrays are swapped and `score_diff` is inverted
 * so filters remain strictly expressed from the subject team's point of view.
 */
export function compileFilterNodeToSql(
  node: FilterNode,
  perspective: QueryPerspective,
): string {
  const teamCol = perspective === 'defense' ? 'defense_ids' : 'offense_ids';
  const oppCol = perspective === 'defense' ? 'offense_ids' : 'defense_ids';
  const scoreExpr = perspective === 'defense' ? '(-score_diff)' : 'score_diff';

  switch (node.type) {
    case 'group': {
      if (node.children.length === 0) return 'TRUE';
      const compiled = node.children.map((c) => compileFilterNodeToSql(c, perspective));
      return `(${compiled.join(` ${node.op} `)})`;
    }
    case 'not':
      return `(NOT (${compileFilterNodeToSql(node.child, perspective)}))`;
    case 'lineup': {
      const col = node.side === 'opponent' ? oppCol : teamCol;
      const list = sqlIdList(node.playerIds);
      if (node.op === 'has_all') return `list_has_all(${col}, ${list})`;
      if (node.op === 'has_any') return `list_has_any(${col}, ${list})`;
      return `(NOT list_has_any(${col}, ${list}))`;
    }
    case 'context': {
      const flag = assertSafeId(node.flag);
      return node.value
        ? `list_has(context_flags, '${flag}')`
        : `(NOT list_has(context_flags, '${flag}'))`;
    }
    case 'range': {
      const col = node.field === 'score_diff' ? scoreExpr : node.field;
      const clauses: string[] = [];
      if (node.min !== undefined) {
        if (!Number.isFinite(node.min)) throw new Error('Non-finite range min');
        clauses.push(`${col} >= ${node.min}`);
      }
      if (node.max !== undefined) {
        if (!Number.isFinite(node.max)) throw new Error('Non-finite range max');
        clauses.push(`${col} <= ${node.max}`);
      }
      return clauses.length > 0 ? `(${clauses.join(' AND ')})` : 'TRUE';
    }
    case 'date_range': {
      const clauses: string[] = [];
      if (node.start) clauses.push(`game_date >= '${assertSafeDate(node.start)}'`);
      if (node.end) clauses.push(`game_date <= '${assertSafeDate(node.end)}'`);
      return clauses.length > 0 ? `(${clauses.join(' AND ')})` : 'TRUE';
    }
  }
}

export interface CompiledWowySql {
  cohortALabel: string;
  cohortBLabel: string;
  offenseAWhere: string;
  offenseBWhere: string;
  defenseAWhere: string;
  defenseBWhere: string;
  eventAWhere: string;
  eventBWhere: string;
  displayAWhere: string;
  displayBWhere: string;
}

/**
 * Compiles a QueryAST into DuckDB SQL WHERE clauses for both WOWY cohorts.
 *
 * Cohort semantics:
 * - with + without: A = subject + all(with) + none(without); B = subject + NOT(all(with) AND none(without))
 * - with only:      A = subject + all(with);                 B = subject + NOT all(with)
 * - without only:   A = subject + none(without);             B = subject + any(without)
 * - neither:        A = subject ON;                          B = subject OFF (same team)
 */
export function compileQueryAstToSql(
  ast: QueryAST,
  subjectTeamId: string,
  shortNameLookup: (id: string) => string,
): CompiledWowySql {
  const subject = assertSafeId(ast.subjectPlayerId);
  const teamId = assertSafeId(subjectTeamId);
  const withIds = ast.wowy.withIds.filter((id) => id !== subject).map(assertSafeId);
  const withoutIds = ast.wowy.withoutIds.filter((id) => id !== subject).map(assertSafeId);

  const buildCohortPredicates = (col: string, teamCol: string, isEvent: boolean) => {
    const subjOn = `list_has(${col}, '${subject}')`;
    const subjOff = `(${teamCol} = '${teamId}' AND NOT list_has(${col}, '${subject}'))`;
    const actorGuard = isEvent ? `actor_id = '${subject}' AND ` : '';

    if (withIds.length > 0 && withoutIds.length > 0) {
      const a = `${actorGuard}${subjOn} AND list_has_all(${col}, ${sqlIdList(withIds)}) AND NOT list_has_any(${col}, ${sqlIdList(withoutIds)})`;
      const b = isEvent
        ? `actor_id = '${subject}' AND ${subjOn} AND NOT (list_has_all(${col}, ${sqlIdList(withIds)}) AND NOT list_has_any(${col}, ${sqlIdList(withoutIds)}))`
        : `${subjOn} AND NOT (list_has_all(${col}, ${sqlIdList(withIds)}) AND NOT list_has_any(${col}, ${sqlIdList(withoutIds)}))`;
      return { a, b };
    }
    if (withIds.length > 0) {
      const a = `${actorGuard}${subjOn} AND list_has_all(${col}, ${sqlIdList(withIds)})`;
      const b = `${actorGuard}${subjOn} AND NOT list_has_all(${col}, ${sqlIdList(withIds)})`;
      return { a, b };
    }
    if (withoutIds.length > 0) {
      const a = `${actorGuard}${subjOn} AND NOT list_has_any(${col}, ${sqlIdList(withoutIds)})`;
      const b = `${actorGuard}${subjOn} AND list_has_any(${col}, ${sqlIdList(withoutIds)})`;
      return { a, b };
    }
    // Subject ON vs OFF split
    return {
      a: `${actorGuard}${subjOn}`,
      b: isEvent ? `${teamCol} = '${teamId}' AND NOT list_has(${col}, '${subject}')` : subjOff,
    };
  };

  const offPreds = buildCohortPredicates('offense_ids', 'offense_team_id', false);
  const defPreds = buildCohortPredicates('defense_ids', 'defense_team_id', false);
  const evtPreds = buildCohortPredicates('offense_ids', 'team_id', true);

  const offFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'offense')}` : '';
  const defFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'defense')}` : '';
  const evtFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'event')}` : '';

  const sName = shortNameLookup(subject);
  const wNames = withIds.map(shortNameLookup).join(' & ');
  const woNames = withoutIds.map(shortNameLookup).join(' & ');

  let cohortALabel = `${sName} ON`;
  let cohortBLabel = `${sName} OFF`;
  if (withIds.length > 0 && withoutIds.length > 0) {
    cohortALabel = `w/ ${wNames}, w/o ${woNames}`;
    cohortBLabel = `Other ${sName} min`;
  } else if (withIds.length > 0) {
    cohortALabel = `w/ ${wNames}`;
    cohortBLabel = `w/o ${wNames}`;
  } else if (withoutIds.length > 0) {
    cohortALabel = `w/o ${woNames}`;
    cohortBLabel = `w/ ${woNames}`;
  }

  return {
    cohortALabel,
    cohortBLabel,
    offenseAWhere: `(${offPreds.a})${offFilter}`,
    offenseBWhere: `(${offPreds.b})${offFilter}`,
    defenseAWhere: `(${defPreds.a})${defFilter}`,
    defenseBWhere: `(${defPreds.b})${defFilter}`,
    eventAWhere: `(${evtPreds.a})${evtFilter}`,
    eventBWhere: `(${evtPreds.b})${evtFilter}`,
    displayAWhere: `(${offPreds.a})${offFilter}`,
    displayBWhere: `(${offPreds.b})${offFilter}`,
  };
}
