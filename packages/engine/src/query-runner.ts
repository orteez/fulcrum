import path from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import {
  buildCohortMetrics,
  computeDeltaCourtData,
  evaluateCustomMetricExpression,
  formatAstFootnote,
  getSportPlugin,
  QueryASTSchema,
  type CustomMetricVar,
  type PlayerMeta,
  type QueryAST,
  type QueryResult,
  type RawTeamTotals,
  type ShotDot,
  type TeamMeta,
  type ZoneRawAggregate,
} from '@fulcrum/core';
import { compileQueryAstToSql } from './sql-compiler.js';

function num(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'bigint') return Number(v);
  const parsed = Number(v ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : String(v ?? '');
}

function sqlEscape(value: string): string {
  return value.replace(/'/g, "''");
}

function emptyTotals(): RawTeamTotals {
  return {
    possessions: 0,
    durationSec: 0,
    points: 0,
    expectedPoints: 0,
    fga: 0,
    fgm: 0,
    fg3a: 0,
    fg3m: 0,
    fta: 0,
    ftm: 0,
    tov: 0,
    oreb: 0,
  };
}

function rowToTotals(row: Record<string, unknown> | undefined): RawTeamTotals {
  if (!row) return emptyTotals();
  return {
    possessions: num(row['possessions']),
    durationSec: num(row['duration_sec']),
    points: num(row['points']),
    expectedPoints: num(row['expected_points']),
    fga: num(row['fga']),
    fgm: num(row['fgm']),
    fg3a: num(row['fg3a']),
    fg3m: num(row['fg3m']),
    fta: num(row['fta']),
    ftm: num(row['ftm']),
    tov: num(row['tov']),
    oreb: num(row['oreb']),
  };
}

function varsForCohort(m: ReturnType<typeof buildCohortMetrics>): Record<CustomMetricVar, number> {
  return {
    offRtg: m.offRtg,
    defRtg: m.defRtg,
    netRtg: m.netRtg,
    xOffRtg: m.xOffRtg,
    xDefRtg: m.xDefRtg,
    xNetRtg: m.xNetRtg,
    pace: m.pace,
    tsPct: m.tsPct,
    efgPct: m.efgPct,
    rimFreq: m.rimFreq,
    threeFreq: m.threeFreq,
    possessions: m.possessions,
    luckOffDelta: m.luckOffDelta,
    luckNetDelta: m.luckNetDelta,
  };
}

export interface DatasetStats {
  stints: number;
  events: number;
  dateMin: string;
  dateMax: string;
}

/**
 * Local DuckDB OLAP query runner backed by Parquet files.
 * Parquet remains the durable on-disk source of truth; on startup, tables are
 * materialized into DuckDB's columnar memory store for sub-15ms WOWY queries.
 */
export class FulcrumQueryRunner {
  private readonly playerMap: Map<string, PlayerMeta>;
  private readonly teamMap: Map<string, TeamMeta>;

  private constructor(
    private readonly instance: DuckDBInstance,
    private readonly conn: DuckDBConnection,
    public readonly players: PlayerMeta[],
    public readonly teams: TeamMeta[],
    public readonly stats: DatasetStats,
  ) {
    this.playerMap = new Map(players.map((p) => [p.id, p]));
    this.teamMap = new Map(teams.map((t) => [t.id, t]));
  }

  static async create(dataDir: string): Promise<FulcrumQueryRunner> {
    const instance = await DuckDBInstance.create(':memory:');
    const conn = await instance.connect();

    const loadTable = async (name: string, file: string) => {
      const p = sqlEscape(path.resolve(dataDir, file));
      await conn.run(`CREATE TABLE ${name} AS SELECT * FROM read_parquet('${p}')`);
    };

    await loadTable('teams', 'teams.parquet');
    await loadTable('players', 'players.parquet');
    await loadTable('stints', 'stints.parquet');
    await loadTable('events', 'events.parquet');

    const teamsRes = await conn.runAndReadAll('SELECT * FROM teams ORDER BY abbr');
    const teams: TeamMeta[] = teamsRes.getRowObjects().map((r) => ({
      id: str(r['id']),
      sport: str(r['sport']),
      abbr: str(r['abbr']),
      name: str(r['name']),
      city: str(r['city']),
      primaryColor: str(r['primaryColor']),
      secondaryColor: str(r['secondaryColor']),
    }));

    const playersRes = await conn.runAndReadAll('SELECT * FROM players ORDER BY teamId, jersey');
    const players: PlayerMeta[] = playersRes.getRowObjects().map((r) => {
      const aliasesRaw = r['aliases'];
      const aliases = Array.isArray(aliasesRaw)
        ? aliasesRaw.map(str)
        : aliasesRaw && typeof aliasesRaw === 'object' && 'items' in aliasesRaw
          ? ((aliasesRaw as { items: unknown[] }).items ?? []).map(str)
          : [];
      return {
        id: str(r['id']),
        sport: str(r['sport']),
        name: str(r['name']),
        shortName: str(r['shortName']),
        teamId: str(r['teamId']),
        position: str(r['position']),
        jersey: num(r['jersey']),
        aliases,
        archetype: str(r['archetype']),
      };
    });

    const statsRes = await conn.runAndReadAll(`
      SELECT
        (SELECT COUNT(*) FROM stints) AS stints_cnt,
        (SELECT COUNT(*) FROM events) AS events_cnt,
        (SELECT MIN(game_date) FROM stints) AS min_date,
        (SELECT MAX(game_date) FROM stints) AS max_date
    `);
    const statsRow = statsRes.getRowObjects()[0];
    const stats: DatasetStats = {
      stints: num(statsRow?.['stints_cnt']),
      events: num(statsRow?.['events_cnt']),
      dateMin: str(statsRow?.['min_date']),
      dateMax: str(statsRow?.['max_date']),
    };

    return new FulcrumQueryRunner(instance, conn, players, teams, stats);
  }

  async executeQuery(rawAst: QueryAST): Promise<QueryResult> {
    const startMs = performance.now();
    const ast = QueryASTSchema.parse(rawAst);
    const plugin = getSportPlugin(ast.sport);
    const subject = this.playerMap.get(ast.subjectPlayerId);
    if (!subject) {
      throw new Error(`Unknown subjectPlayerId "${ast.subjectPlayerId}"`);
    }
    const team = this.teamMap.get(subject.teamId);
    if (!team) {
      throw new Error(`Unknown teamId "${subject.teamId}" for player "${subject.id}"`);
    }

    const compiled = compileQueryAstToSql(
      ast,
      team.id,
      (id) => this.playerMap.get(id)?.shortName ?? id,
    );

    const aggSelect = `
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
      COUNT(DISTINCT game_id) AS games_cnt
    `;

    // Single-pass conditional aggregation over stints (fastest DuckDB plan)
    const stintOffSql = `
      SELECT 'a' AS cohort, ${aggSelect} FROM stints WHERE ${compiled.offenseAWhere}
      UNION ALL
      SELECT 'b' AS cohort, ${aggSelect} FROM stints WHERE ${compiled.offenseBWhere}
    `;
    const stintDefSql = `
      SELECT 'a' AS cohort, ${aggSelect} FROM stints WHERE ${compiled.defenseAWhere}
      UNION ALL
      SELECT 'b' AS cohort, ${aggSelect} FROM stints WHERE ${compiled.defenseBWhere}
    `;

    const zoneSql = `
      SELECT 'a' AS cohort, shot_zone,
        COUNT(*) AS attempts,
        SUM(CASE WHEN value > 0 THEN 1 ELSE 0 END) AS makes,
        SUM(value) AS points,
        SUM(expected_value) AS expected_points,
        SUM(x) AS sum_x,
        SUM(y) AS sum_y
      FROM events
      WHERE (${compiled.eventAWhere}) AND event_type IN ('shot_2', 'shot_3')
      GROUP BY shot_zone
      UNION ALL
      SELECT 'b' AS cohort, shot_zone,
        COUNT(*) AS attempts,
        SUM(CASE WHEN value > 0 THEN 1 ELSE 0 END) AS makes,
        SUM(value) AS points,
        SUM(expected_value) AS expected_points,
        SUM(x) AS sum_x,
        SUM(y) AS sum_y
      FROM events
      WHERE (${compiled.eventBWhere}) AND event_type IN ('shot_2', 'shot_3')
      GROUP BY shot_zone
    `;

    const dotsSql = `
      (SELECT 'a' AS cohort, x, y, value, expected_value, shot_zone FROM events
       WHERE (${compiled.eventAWhere}) AND event_type IN ('shot_2', 'shot_3')
       USING SAMPLE 260 ROWS)
      UNION ALL
      (SELECT 'b' AS cohort, x, y, value, expected_value, shot_zone FROM events
       WHERE (${compiled.eventBWhere}) AND event_type IN ('shot_2', 'shot_3')
       USING SAMPLE 260 ROWS)
    `;

    const [offRes, defRes, zoneRes, dotsRes] = await Promise.all([
      this.conn.runAndReadAll(stintOffSql),
      this.conn.runAndReadAll(stintDefSql),
      this.conn.runAndReadAll(zoneSql),
      this.conn.runAndReadAll(dotsSql),
    ]);

    const offRows = offRes.getRowObjects();
    const defRows = defRes.getRowObjects();
    const offARow = offRows.find((r) => str(r['cohort']) === 'a');
    const offBRow = offRows.find((r) => str(r['cohort']) === 'b');
    const defARow = defRows.find((r) => str(r['cohort']) === 'a');
    const defBRow = defRows.find((r) => str(r['cohort']) === 'b');

    const zonesA: ZoneRawAggregate[] = [];
    const zonesB: ZoneRawAggregate[] = [];
    let sumXA = 0;
    let sumYA = 0;
    let cntA = 0;
    let sumXB = 0;
    let sumYB = 0;
    let cntB = 0;
    let rimA = 0;
    let rimB = 0;

    for (const r of zoneRes.getRowObjects()) {
      const cohort = str(r['cohort']);
      const zoneId = str(r['shot_zone']);
      const attempts = num(r['attempts']);
      const item: ZoneRawAggregate = {
        zoneId,
        attempts,
        makes: num(r['makes']),
        points: num(r['points']),
        expectedPoints: num(r['expected_points']),
        isThree: plugin.getZoneById(zoneId)?.isThree ?? false,
      };
      if (cohort === 'a') {
        zonesA.push(item);
        sumXA += num(r['sum_x']);
        sumYA += num(r['sum_y']);
        cntA += attempts;
        if (zoneId === 'rim') rimA += attempts;
      } else {
        zonesB.push(item);
        sumXB += num(r['sum_x']);
        sumYB += num(r['sum_y']);
        cntB += attempts;
        if (zoneId === 'rim') rimB += attempts;
      }
    }

    const shotDots: ShotDot[] = dotsRes.getRowObjects().map((r) => ({
      cohort: str(r['cohort']) === 'a' ? 'a' : 'b',
      x: num(r['x']),
      y: num(r['y']),
      value: num(r['value']),
      made: num(r['value']) > 0,
      expectedValue: num(r['expected_value']),
      zoneId: str(r['shot_zone']),
    }));

    const cohortA = buildCohortMetrics({
      label: compiled.cohortALabel,
      off: rowToTotals(offARow),
      def: rowToTotals(defARow),
      subjectRimAttempts: rimA,
      subjectTotalAttempts: cntA,
    });
    const cohortB = buildCohortMetrics({
      label: compiled.cohortBLabel,
      off: rowToTotals(offBRow),
      def: rowToTotals(defBRow),
      subjectRimAttempts: rimB,
      subjectTotalAttempts: cntB,
    });

    const varsA = varsForCohort(cohortA);
    const varsB = varsForCohort(cohortB);
    const customDeltas: Record<string, number> = {};
    for (const cm of ast.customMetrics) {
      const va = evaluateCustomMetricExpression(cm.expression, varsA);
      const vb = evaluateCustomMetricExpression(cm.expression, varsB);
      cohortA.customMetrics[cm.id] = va;
      cohortB.customMetrics[cm.id] = vb;
      customDeltas[cm.id] = va - vb;
    }

    const deltaCourt = computeDeltaCourtData({
      plugin,
      cohortAZones: zonesA,
      cohortBZones: zonesB,
      centroidA: cntA > 0 ? { x: sumXA / cntA, y: sumYA / cntA, count: cntA } : null,
      centroidB: cntB > 0 ? { x: sumXB / cntB, y: sumYB / cntB, count: cntB } : null,
      shotDots,
    });

    const minDate = [offARow?.['min_date'], offBRow?.['min_date']]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .sort()[0] ?? null;
    const maxDate = [offARow?.['max_date'], offBRow?.['max_date']]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .sort()
      .pop() ?? null;

    const gamesCount = Math.max(num(offARow?.['games_cnt']), num(offBRow?.['games_cnt']));
    const lowSampleWarning =
      cohortA.possessions < ast.minPossessions || cohortB.possessions < ast.minPossessions;

    const queryTimeMs = Number((performance.now() - startMs).toFixed(2));

    return {
      ast,
      subject,
      team,
      cohortA,
      cohortB,
      deltas: {
        netRtg: cohortA.netRtg - cohortB.netRtg,
        xNetRtg: cohortA.xNetRtg - cohortB.xNetRtg,
        offRtg: cohortA.offRtg - cohortB.offRtg,
        xOffRtg: cohortA.xOffRtg - cohortB.xOffRtg,
        defRtg: cohortA.defRtg - cohortB.defRtg,
        xDefRtg: cohortA.xDefRtg - cohortB.xDefRtg,
        pace: cohortA.pace - cohortB.pace,
        tsPct: cohortA.tsPct - cohortB.tsPct,
        efgPct: cohortA.efgPct - cohortB.efgPct,
        threeFreq: cohortA.threeFreq - cohortB.threeFreq,
        rimFreq: cohortA.rimFreq - cohortB.rimFreq,
        customMetrics: customDeltas,
      },
      deltaCourt,
      lowSampleWarning,
      dateRange: { start: minDate, end: maxDate },
      gamesCount,
      queryTimeMs,
      sqlPreview: {
        cohortAWhere: compiled.displayAWhere,
        cohortBWhere: compiled.displayBWhere,
      },
      footnote: formatAstFootnote(ast, this.players, plugin),
    };
  }

  close(): void {
    this.conn.closeSync();
    this.instance.closeSync();
  }
}
