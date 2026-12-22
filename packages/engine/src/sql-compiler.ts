import { SEASON_PATTERN, type FilterNode, type QueryAST } from '@fulcrum/core';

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

function assertSafeSeason(season: string): string {
  if (!SEASON_PATTERN.test(season)) {
    throw new Error(`Invalid season "${season}" rejected by SQL compiler`);
  }
  return season;
}

function sqlIdList(ids: readonly string[]): string {
  return `[${ids.map((id) => `'${assertSafeId(id)}'`).join(', ')}]`;
}

/**
 * ` AND game_id IN (...)` for a restricted tenure (ADR-0028); empty for `null` (the team's whole schedule).
 * Game ids come from the dataset, not the client, and need not match the entity-id pattern: quote-escape.
 */
export function tenureSql(gameIds: readonly string[] | null, column = 'game_id'): string {
  if (gameIds === null) return '';
  if (gameIds.length === 0) return ' AND FALSE';
  return ` AND ${column} IN (${gameIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(', ')})`;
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
  tableAlias?: string,
): string {
  const alias = tableAlias ? assertSafeId(tableAlias) : undefined;
  const colRef = (name: string) => (alias ? `${alias}.${name}` : name);

  const teamCol = colRef(perspective === 'defense' ? 'defense_ids' : 'offense_ids');
  const oppCol = colRef(perspective === 'defense' ? 'offense_ids' : 'defense_ids');
  const scoreCol = colRef('score_diff');
  const scoreExpr = perspective === 'defense' ? `(-${scoreCol})` : scoreCol;
  const flagsCol = colRef(perspective === 'defense' ? 'defense_context_flags' : 'context_flags');

  switch (node.type) {
    case 'group': {
      // Identity elements: AND over nothing is TRUE, OR over nothing is FALSE (ADR-0017/0018).
      if (node.children.length === 0) return node.op === 'OR' ? 'FALSE' : 'TRUE';
      const compiled = node.children.map((c) => compileFilterNodeToSql(c, perspective, alias));
      return `(${compiled.join(` ${node.op} `)})`;
    }
    case 'not':
      return `(NOT (${compileFilterNodeToSql(node.child, perspective, alias)}))`;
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
        ? `list_has(${flagsCol}, '${flag}')`
        : `(NOT list_has(${flagsCol}, '${flag}'))`;
    }
    case 'range': {
      const col = node.field === 'score_diff' ? scoreExpr : colRef(node.field);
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
      const dateCol = colRef('game_date');
      const clauses: string[] = [];
      if (node.start) clauses.push(`${dateCol} >= '${assertSafeDate(node.start)}'`);
      if (node.end) clauses.push(`${dateCol} <= '${assertSafeDate(node.end)}'`);
      return clauses.length > 0 ? `(${clauses.join(' AND ')})` : 'TRUE';
    }
    case 'season':
      return `${colRef('season')} IN (${node.seasons.map((s) => `'${assertSafeSeason(s)}'`).join(', ')})`;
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
 * - neither:        A = subject ON;                          B = subject OFF
 *
 * Every cohort, side and shot event is restricted to the analysed team and, when `gameIds` is not `null`,
 * to the subject's tenure games with it (ADR-0028).
 */
export function compileQueryAstToSql(
  ast: QueryAST,
  subjectTeamId: string,
  shortNameLookup: (id: string) => string,
  tableAlias?: string,
  gameIds: readonly string[] | null = null,
): CompiledWowySql {
  const alias = tableAlias ? assertSafeId(tableAlias) : undefined;
  const colRef = (name: string) => (alias ? `${alias}.${name}` : name);

  const subject = assertSafeId(ast.subjectPlayerId);
  const teamId = assertSafeId(subjectTeamId);
  const withIds = ast.wowy.withIds.filter((id) => id !== subject).map(assertSafeId);
  const withoutIds = ast.wowy.withoutIds.filter((id) => id !== subject).map(assertSafeId);

  const buildCohortPredicates = (col: string, teamCol: string, isEvent: boolean) => {
    const scope = `${teamCol} = '${teamId}'${tenureSql(gameIds, colRef('game_id'))}`;
    const subjOn = `list_has(${col}, '${subject}')`;
    const actorCol = colRef('actor_id');
    const actorGuard = isEvent ? `${actorCol} = '${subject}' AND ` : '';
    const scoped = (a: string, b: string) => ({ a: `${scope} AND ${a}`, b: `${scope} AND ${b}` });

    if (withIds.length > 0 && withoutIds.length > 0) {
      const a = `${actorGuard}${subjOn} AND list_has_all(${col}, ${sqlIdList(withIds)}) AND NOT list_has_any(${col}, ${sqlIdList(withoutIds)})`;
      const b = isEvent
        ? `${actorCol} = '${subject}' AND ${subjOn} AND NOT (list_has_all(${col}, ${sqlIdList(withIds)}) AND NOT list_has_any(${col}, ${sqlIdList(withoutIds)}))`
        : `${subjOn} AND NOT (list_has_all(${col}, ${sqlIdList(withIds)}) AND NOT list_has_any(${col}, ${sqlIdList(withoutIds)}))`;
      return scoped(a, b);
    }
    if (withIds.length > 0) {
      const a = `${actorGuard}${subjOn} AND list_has_all(${col}, ${sqlIdList(withIds)})`;
      const b = `${actorGuard}${subjOn} AND NOT list_has_all(${col}, ${sqlIdList(withIds)})`;
      return scoped(a, b);
    }
    if (withoutIds.length > 0) {
      const a = `${actorGuard}${subjOn} AND NOT list_has_any(${col}, ${sqlIdList(withoutIds)})`;
      const b = `${actorGuard}${subjOn} AND list_has_any(${col}, ${sqlIdList(withoutIds)})`;
      return scoped(a, b);
    }
    // Subject ON vs OFF split (compare team shots apples-to-apples for events)
    return scoped(subjOn, `NOT ${subjOn}`);
  };

  const offPreds = buildCohortPredicates(colRef('offense_ids'), colRef('offense_team_id'), false);
  const defPreds = buildCohortPredicates(colRef('defense_ids'), colRef('defense_team_id'), false);
  const evtPreds = buildCohortPredicates(colRef('offense_ids'), colRef('team_id'), true);

  const offFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'offense', alias)}` : '';
  const defFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'defense', alias)}` : '';
  const evtFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'event', alias)}` : '';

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
