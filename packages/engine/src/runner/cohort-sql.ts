import { getSportPlugin, type QueryAST, type SportPlugin } from '@fulcrum/core';
import { compileFilterNodeToSql, compileQueryAstToSql, tenureSql, type CompiledWowySql } from '../sql-compiler.js';
import { ratioSumsSql } from './aggregates.js';
import { RIBBON_GAME_WINDOW } from './constants.js';
import { shotEventsSql, sqlWordList } from './shot-sql.js';
import { sqlEscape } from './util.js';

/** Max shot dots sampled per cohort (post-filter deterministic sample, AGENTS.md rule 4). */
export const SHOT_DOT_LIMIT = 260;

/**
 * Generates every cohort-shaped SQL statement for one validated AST on one subject team. The WHERE
 * clauses come from `compileQueryAstToSql` (validated ids, no regex rewriting); this class only
 * composes them into the aggregation shapes the endpoint modules consume. Statements are plain
 * strings: execution (one isolated connection each) stays with the caller.
 */
export class CohortSqlBuilder {
  /** WHERE clauses for both cohorts, un-aliased (`stints` / `events`). */
  readonly compiled: CompiledWowySql;

  constructor(
    private readonly ast: QueryAST,
    private readonly teamId: string,
    private readonly shortName: (id: string) => string,
    private readonly plugin: SportPlugin = getSportPlugin(ast.sport),
    /** The subject's tenure games with `teamId`; `null` = all of them (ADR-0028). */
    private readonly gameIds: readonly string[] | null = null,
  ) {
    this.compiled = compileQueryAstToSql(ast, teamId, shortName, undefined, gameIds);
  }

  /* ----------------------------- query endpoint ----------------------------- */

  private aggSelect(): string {
    return `
      COALESCE(SUM(possessions), 0) AS possessions,
      COALESCE(SUM(duration_sec), 0) AS duration_sec,
      COALESCE(SUM(points), 0) AS points,
      COALESCE(SUM(expected_points), 0) AS expected_points,
      COALESCE(SUM(fga), 0) AS fga,
      COALESCE(SUM(fgm), 0) AS fgm,
      COALESCE(SUM(fg3a), 0) AS fg3a,
      COALESCE(SUM(fg3m), 0) AS fg3m,
      COALESCE(SUM(fta), 0) AS fta,
      COALESCE(SUM(ftm), 0) AS ftm,
      COALESCE(SUM(tov), 0) AS tov,
      COALESCE(SUM(oreb), 0) AS oreb,
      MIN(game_date) AS min_date,
      MAX(game_date) AS max_date,
      COUNT(DISTINCT game_id) AS games_cnt,
      ${ratioSumsSql('ts', 'points', `${this.plugin.scoringUnit} * (fga + 0.44 * fta)`)},
      ${ratioSumsSql('efg', 'fgm + 0.5 * fg3m', 'fga')},
      ${ratioSumsSql('three', 'fg3a', 'fga')}
    `;
  }

  /** Single-pass conditional aggregation over stints for one side (fastest DuckDB plan). */
  stintAggregates(side: 'offense' | 'defense'): string {
    const [a, b] =
      side === 'offense'
        ? [this.compiled.offenseAWhere, this.compiled.offenseBWhere]
        : [this.compiled.defenseAWhere, this.compiled.defenseBWhere];
    return `
      SELECT 'a' AS cohort, ${this.aggSelect()} FROM stints WHERE ${a}
      UNION ALL
      SELECT 'b' AS cohort, ${this.aggSelect()} FROM stints WHERE ${b}
    `;
  }

  /**
   * Pace ratio-estimator sums per cohort with ONE cluster per paired window (game, period, start): the
   * team's offensive and defensive stints of a window share duration and (usually) possessions, so they
   * are summed into one cluster (y = off + def possessions, x = off + def seconds) instead of being treated
   * as two independent clusters, which understated the pace SE (z sd 1.37, 15% miss at nominal 5%).
   */
  paceWindows(): string {
    const c = this.compiled;
    const branch = (cohort: 'a' | 'b', offWhere: string, defWhere: string) => `
      SELECT '${cohort}' AS cohort, ${ratioSumsSql('pace', 'y', 'x')}
      FROM (
        SELECT game_id, period, start_sec, SUM(possessions) AS y, SUM(duration_sec) AS x
        FROM (
          SELECT game_id, period, start_sec, possessions, duration_sec FROM stints WHERE ${offWhere}
          UNION ALL
          SELECT game_id, period, start_sec, possessions, duration_sec FROM stints WHERE ${defWhere}
        )
        GROUP BY game_id, period, start_sec
      )`;
    return `${branch('a', c.offenseAWhere, c.defenseAWhere)}
      UNION ALL${branch('b', c.offenseBWhere, c.defenseBWhere)}
    `;
  }

  /** Per-zone shot aggregates per cohort; `subject_attempts` keeps player-level shares separate. */
  zoneAggregates(subjectId: string): string {
    const safeSubjectId = sqlEscape(subjectId);
    const branch = (cohort: 'a' | 'b', where: string) => `
      SELECT '${cohort}' AS cohort, shot_zone,
        COUNT(*) AS attempts,
        SUM(CASE WHEN actor_id = '${safeSubjectId}' THEN 1 ELSE 0 END) AS subject_attempts,
        SUM(CASE WHEN value > 0 THEN 1 ELSE 0 END) AS makes,
        SUM(value) AS points,
        SUM(expected_value) AS expected_points,
        SUM(x) AS sum_x,
        SUM(y) AS sum_y
      FROM events
      WHERE (${where}) AND ${shotEventsSql(this.plugin)}
      GROUP BY shot_zone`;
    return `${branch('a', this.compiled.eventAWhere)}
      UNION ALL${branch('b', this.compiled.eventBWhere)}
    `;
  }

  /** Deterministic post-filter shot sample: each cohort branch is its own ordered, limited subquery. */
  shotDots(): string {
    const branch = (cohort: 'a' | 'b', where: string) => `
        SELECT '${cohort}' AS cohort, x, y, value, expected_value, shot_zone
        FROM events
        WHERE (${where}) AND ${shotEventsSql(this.plugin)}
        ORDER BY hash(event_id)
        LIMIT ${SHOT_DOT_LIMIT}`;
    return `
      SELECT cohort, x, y, value, expected_value, shot_zone FROM (${branch('a', this.compiled.eventAWhere)}
      )
      UNION ALL
      SELECT cohort, x, y, value, expected_value, shot_zone FROM (${branch('b', this.compiled.eventBWhere)}
      )
    `;
  }

  /** Per-game scoring totals per cohort/side: game-clustered standard errors (ADR-0019). */
  gameClusters(): string {
    const c = this.compiled;
    return (['a', 'b'] as const)
      .flatMap((cohort) => [
        `SELECT '${cohort}' AS cohort, 'off' AS side, game_id, SUM(points) AS pts, SUM(possessions) AS poss
         FROM stints WHERE ${cohort === 'a' ? c.offenseAWhere : c.offenseBWhere} GROUP BY game_id`,
        `SELECT '${cohort}' AS cohort, 'def' AS side, game_id, SUM(points) AS pts, SUM(possessions) AS poss
         FROM stints WHERE ${cohort === 'a' ? c.defenseAWhere : c.defenseBWhere} GROUP BY game_id`,
      ])
      .join(' UNION ALL ');
  }

  /**
   * Context balance of the two cohorts (offense-side stints, possession weighted). Column `bal_${i}` is
   * the i-th of the sport's `balanceCovariates`.
   */
  balance(): string {
    const covariates = this.plugin.balanceCovariates.map((d, i) => {
      const hit = 'flag' in d ? `list_has(context_flags, ${sqlWordList([d.flag])})` : `period >= ${Number(d.periodAtLeast)}`;
      return `COALESCE(SUM(CASE WHEN ${hit} THEN possessions ELSE 0 END), 0) AS bal_${i},`;
    });
    const select = `
      COALESCE(SUM(possessions), 0) AS poss,
      ${covariates.join('\n      ')}
      COALESCE(SUM(possessions * CAST(score_diff AS DOUBLE)), 0) AS sd1,
      COALESCE(SUM(possessions * CAST(score_diff AS DOUBLE) * CAST(score_diff AS DOUBLE)), 0) AS sd2
    `;
    return `
      SELECT 'a' AS cohort, ${select} FROM stints WHERE ${this.compiled.offenseAWhere}
      UNION ALL
      SELECT 'b' AS cohort, ${select} FROM stints WHERE ${this.compiled.offenseBWhere}
    `;
  }

  /* ----------------------------- ribbons endpoint ---------------------------- */

  /** The team's latest games with the Cohort A breakdown of each. */
  seasonGames(): string {
    const safeTeam = sqlEscape(this.teamId);
    const c = this.compiled;
    return `
      WITH off_g AS (
        SELECT game_id, game_date, defense_team_id AS opp_id,
          MAX(CASE WHEN list_has(context_flags, 'playoffs') THEN 1 ELSE 0 END) AS is_playoffs,
          SUM(possessions) AS off_poss,
          SUM(duration_sec) AS off_dur,
          SUM(points) AS off_pts,
          SUM(CASE WHEN ${c.offenseAWhere} THEN possessions ELSE 0 END) AS ca_off_poss,
          SUM(CASE WHEN ${c.offenseAWhere} THEN points ELSE 0 END) AS ca_off_pts
        FROM stints
        WHERE offense_team_id = '${safeTeam}'${tenureSql(this.gameIds)}
        GROUP BY game_id, game_date, defense_team_id
      ),
      def_g AS (
        SELECT game_id,
          SUM(possessions) AS def_poss,
          SUM(duration_sec) AS def_dur,
          SUM(points) AS def_pts,
          SUM(CASE WHEN ${c.defenseAWhere} THEN possessions ELSE 0 END) AS ca_def_poss,
          SUM(CASE WHEN ${c.defenseAWhere} THEN points ELSE 0 END) AS ca_def_pts
        FROM stints
        WHERE defense_team_id = '${safeTeam}'${tenureSql(this.gameIds)}
        GROUP BY game_id
      )
      SELECT o.game_id, o.game_date, o.opp_id, o.is_playoffs,
        o.off_poss, o.off_dur, o.off_pts, o.ca_off_poss, o.ca_off_pts,
        d.def_poss, d.def_dur, d.def_pts, d.ca_def_poss, d.ca_def_pts
      FROM off_g o
      JOIN def_g d ON o.game_id = d.game_id
      ORDER BY o.game_date DESC, o.game_id DESC
      LIMIT ${RIBBON_GAME_WINDOW}
    `;
  }

  /** One game's offense stints (aliased `o`) paired with the opposing defensive stint (`d`). */
  gameSegments(gameId: string): string {
    const safeTeam = sqlEscape(this.teamId);
    const safeGid = sqlEscape(gameId);
    const compiledO = compileQueryAstToSql(this.ast, this.teamId, this.shortName, 'o', this.gameIds);
    return `
        SELECT o.stint_id, o.game_id, o.game_date, o.period, o.start_sec, o.duration_sec,
          o.offense_ids, o.possessions AS off_poss, o.points AS off_pts,
          o.score_diff, o.context_flags,
          (CASE WHEN ${compiledO.offenseAWhere} THEN 1 ELSE 0 END) AS match_a,
          d.possessions AS def_poss, d.points AS def_pts
        FROM stints o
        LEFT JOIN stints d
          ON d.game_id = o.game_id
          AND d.period = o.period
          AND d.start_sec = o.start_sec
          AND d.defense_team_id = '${safeTeam}'
        WHERE o.game_id = '${safeGid}' AND o.offense_team_id = '${safeTeam}'
        ORDER BY o.period, o.start_sec
      `;
  }
}

/* --------------------------- chemistry endpoint ---------------------------- */

export interface ChemistrySql {
  offense: string;
  defense: string;
  shots: string;
}

/**
 * The subject team's totals per on-court lineup (one row per distinct id list), for each side. Node and pair
 * sums are folded from these rows in `chemistry.ts`: a roster has ~hundreds of lineups but, at 17 players,
 * 136 pairs, and one conditional aggregate column per pair made the statement scale with the pair count
 * (ADR-0026, amendment).
 */
export function buildChemistrySql(
  ast: QueryAST,
  teamId: string,
  plugin: SportPlugin = getSportPlugin(ast.sport),
  /** The subject's tenure games with `teamId`; `null` = all of them (ADR-0028). */
  gameIds: readonly string[] | null = null,
): ChemistrySql {
  const offFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'offense')}` : '';
  const defFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'defense')}` : '';
  const evtFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'event')}` : '';
  const safeTeam = sqlEscape(teamId);
  const tenure = tenureSql(gameIds);

  return {
    offense: `
        SELECT offense_ids AS lineup_ids, SUM(possessions) AS poss, SUM(points) AS pts, SUM(fga) AS fga
        FROM stints
        WHERE offense_team_id = '${safeTeam}'${tenure}${offFilter}
        GROUP BY offense_ids
      `,
    defense: `
        SELECT defense_ids AS lineup_ids, SUM(possessions) AS poss, SUM(points) AS pts
        FROM stints
        WHERE defense_team_id = '${safeTeam}'${tenure}${defFilter}
        GROUP BY defense_ids
      `,
    shots: `
        SELECT actor_id, COUNT(*) AS shots
        FROM events
        WHERE team_id = '${safeTeam}'${tenure} AND ${shotEventsSql(plugin)}${evtFilter}
        GROUP BY actor_id
      `,
  };
}
