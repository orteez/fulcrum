import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import {
  addRatioSums,
  buildCohortMetrics,
  buildResultWarnings,
  computeBalanceDiagnostics,
  computeChemistryGraphData,
  computeDeltaInference,
  metricScopes,
  computeDeltaCourtData,
  computeLineupContinuityBands,
  computeOutlierFingerprint,
  evaluateCustomMetricExpression,
  formatAstFootnote,
  getSportPlugin,
  normalizeQueryAst,
  type ChemistryGraphData,
  type BalanceRawSums,
  type CustomMetricVar,
  type FingerprintMetricId,
  type GameClusterRow,
  type PlayerLeagueBaseline,
  type PlayerMeta,
  type QueryAST,
  type QueryResult,
  type RatioSums,
  type RawChemistryEdgeStat,
  type RawChemistryNodeStat,
  type RawTeamTotals,
  type SeasonRibbonGame,
  type ShotDot,
  type StintRibbonData,
  type StintRibbonSegment,
  type TeamMeta,
  type ZoneRawAggregate,
} from '@fulcrum/core';
import {
  astCacheKey,
  resolveQueryCacheMaxBytes,
  resolveQueryCacheSize,
  ResultCache,
  type QueryCacheStats,
} from './result-cache.js';
import { compileFilterNodeToSql, compileQueryAstToSql } from './sql-compiler.js';
import { readManifest, type DatasetManifest, type DatasetSource } from './dataset.js';
import { QueryGovernor, resolveDuckDbConfig, runQueryAll, type GovernorOptions, type GovernorStats } from './governor.js';

export { runQueryAll } from './governor.js';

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

/** SQL for the stint-level sufficient statistics of a ratio estimator sum(y)/sum(x) (ADR-0019). */
function ratioSumsSql(prefix: string, y: string, x: string): string {
  const yy = `CAST(${y} AS DOUBLE)`;
  const xx = `CAST(${x} AS DOUBLE)`;
  return `COUNT(*) AS ${prefix}_n,
      COALESCE(SUM(${yy}), 0) AS ${prefix}_sy,
      COALESCE(SUM(${xx}), 0) AS ${prefix}_sx,
      COALESCE(SUM(${yy} * ${yy}), 0) AS ${prefix}_syy,
      COALESCE(SUM(${yy} * ${xx}), 0) AS ${prefix}_sxy,
      COALESCE(SUM(${xx} * ${xx}), 0) AS ${prefix}_sxx`;
}

function rowToRatioSums(row: Record<string, unknown> | undefined, prefix: string): RatioSums {
  return {
    n: num(row?.[`${prefix}_n`]),
    sumY: num(row?.[`${prefix}_sy`]),
    sumX: num(row?.[`${prefix}_sx`]),
    sumYY: num(row?.[`${prefix}_syy`]),
    sumXY: num(row?.[`${prefix}_sxy`]),
    sumXX: num(row?.[`${prefix}_sxx`]),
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

export interface FulcrumQueryRunnerOptions {
  /**
   * Max completed results kept per runner (LRU, shared across query / chemistry / ribbons).
   * `0` disables caching. Defaults to env `QUERY_CACHE_SIZE`, then 256.
   */
  cacheSize?: number;
  /** Approximate cache byte budget (JSON size). Defaults to env `QUERY_CACHE_MAX_BYTES`, then 64 MiB. */
  cacheMaxBytes?: number;
  /** Deadline / concurrency limits (env QUERY_TIMEOUT_MS, MAX_CONCURRENT_QUERIES, MAX_QUEUED_QUERIES). */
  governor?: GovernorOptions;
  /** DuckDB instance limits (env DUCKDB_MEMORY_LIMIT, DUCKDB_THREADS, DUCKDB_TEMP_DIR). */
  duckdb?: { memoryLimit?: string; threads?: number; tempDirectory?: string };
}

export interface DatasetInfo {
  source: DatasetSource;
  /** MANIFEST.json contents, or null for an external dataset. */
  manifest: DatasetManifest | null;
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
  private readonly cache: ResultCache;
  private readonly governor: QueryGovernor;

  private constructor(
    private readonly instance: DuckDBInstance,
    public readonly players: PlayerMeta[],
    public readonly teams: TeamMeta[],
    public readonly stats: DatasetStats,
    private readonly leagueBaselines: PlayerLeagueBaseline[],
    private readonly teamRibbonGameIds: Map<string, Set<string>>,
    public readonly datasetInfo: DatasetInfo,
    cacheSize: number,
    cacheMaxBytes: number | undefined,
    governor: QueryGovernor,
  ) {
    this.cache = new ResultCache(cacheSize, cacheMaxBytes);
    this.governor = governor;
    this.playerMap = new Map(players.map((p) => [p.id, p]));
    this.teamMap = new Map(teams.map((t) => [t.id, t]));
  }

  private queryAll(sql: string) {
    return runQueryAll(this.instance, sql);
  }

  static async create(
    dataDir: string,
    options: FulcrumQueryRunnerOptions = {},
  ): Promise<FulcrumQueryRunner> {
    const instance = await DuckDBInstance.create(':memory:', resolveDuckDbConfig(dataDir, options.duckdb));
    try {
      return await FulcrumQueryRunner.init(instance, dataDir, options);
    } catch (err) {
      // A failed boot (corrupt Parquet, bad schema, ...) must not leak the instance and its memory.
      instance.closeSync();
      throw err;
    }
  }

  private static async init(
    instance: DuckDBInstance,
    dataDir: string,
    options: FulcrumQueryRunnerOptions,
  ): Promise<FulcrumQueryRunner> {
    const setupConn = await instance.connect();

    let teams: TeamMeta[];
    let players: PlayerMeta[];
    let stats: DatasetStats;

    try {
      const loadTable = async (name: string, file: string) => {
        const p = sqlEscape(path.resolve(dataDir, file));
        await setupConn.run(`CREATE TABLE ${name} AS SELECT * FROM read_parquet('${p}')`);
      };

      await loadTable('teams', 'teams.parquet');
      await loadTable('players', 'players.parquet');
      await loadTable('stints', 'stints.parquet');

      const stintColsRes = await setupConn.runAndReadAll('DESCRIBE stints');
      const stintCols = new Set(stintColsRes.getRowObjects().map((r) => str(r['column_name'])));
      if (!stintCols.has('defense_context_flags')) {
        // Legacy Parquet (pre dual-perspective flags): derive the defender's flags from the
        // opposing-side stint of the same possession window; COALESCE falls back to the offense
        // flags only when no mirrored stint exists. Covered by engine.test.ts (legacy fallback test).
        console.warn(`[fulcrum] ${dataDir}: stints.parquet lacks defense_context_flags; deriving them (legacy dataset).`);
        await setupConn.run(`
          CREATE OR REPLACE TABLE stints AS
          SELECT s.*, COALESCE(opp.context_flags, s.context_flags) AS defense_context_flags
          FROM stints s
          LEFT JOIN (
            SELECT game_id, period, start_sec, offense_team_id, defense_team_id,
              ANY_VALUE(context_flags) AS context_flags
            FROM stints
            GROUP BY game_id, period, start_sec, offense_team_id, defense_team_id
          ) opp
            ON opp.game_id = s.game_id
            AND opp.period = s.period
            AND opp.start_sec = s.start_sec
            AND opp.offense_team_id = s.defense_team_id
            AND opp.defense_team_id = s.offense_team_id
        `);
      }

      const eventsPath = sqlEscape(path.resolve(dataDir, 'events.parquet'));
      const eventColsRes = await setupConn.runAndReadAll(
        `DESCRIBE SELECT * FROM read_parquet('${eventsPath}')`,
      );
      const eventCols = new Set(eventColsRes.getRowObjects().map((r) => str(r['column_name'])));
      if (!eventCols.has('duration_sec') || !eventCols.has('possessions')) {
        const extraCols: string[] = [];
        if (!eventCols.has('duration_sec')) extraCols.push('COALESCE(s.duration_sec, 0) AS duration_sec');
        if (!eventCols.has('possessions')) extraCols.push('COALESCE(s.possessions, 0) AS possessions');
        await setupConn.run(`
          CREATE TABLE events AS
          SELECT e.*, ${extraCols.join(', ')}
          FROM read_parquet('${eventsPath}') e
          LEFT JOIN (
            SELECT stint_id, ANY_VALUE(duration_sec) AS duration_sec, ANY_VALUE(possessions) AS possessions
            FROM stints
            GROUP BY stint_id
          ) s ON s.stint_id = e.stint_id
        `);
      } else {
        await loadTable('events', 'events.parquet');
      }

      const teamsRes = await setupConn.runAndReadAll('SELECT * FROM teams ORDER BY abbr');
      teams = teamsRes.getRowObjects().map((r) => ({
        id: str(r['id']),
        sport: str(r['sport']),
        abbr: str(r['abbr']),
        name: str(r['name']),
        city: str(r['city']),
        primaryColor: str(r['primaryColor']),
        secondaryColor: str(r['secondaryColor']),
      }));

      const playersRes = await setupConn.runAndReadAll('SELECT * FROM players ORDER BY teamId, jersey');
      players = playersRes.getRowObjects().map((r) => {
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

      const statsRes = await setupConn.runAndReadAll(`
        SELECT
          (SELECT COUNT(*) FROM stints) AS stints_cnt,
          (SELECT COUNT(*) FROM events) AS events_cnt,
          (SELECT MIN(game_date) FROM stints) AS min_date,
          (SELECT MAX(game_date) FROM stints) AS max_date
      `);
      const statsRow = statsRes.getRowObjects()[0];
      stats = {
        stints: num(statsRow?.['stints_cnt']),
        events: num(statsRow?.['events_cnt']),
        dateMin: str(statsRow?.['min_date']),
        dateMax: str(statsRow?.['max_date']),
      };
    } finally {
      setupConn.closeSync();
    }

    // Pre-compute league-wide player percentile baselines once on boot (3 isolated DuckDB scans)
    const [offBaseRes, defBaseRes, shotBaseRes, teamDietRes] = await Promise.all([
      runQueryAll(
        instance,
        `
        SELECT pid AS player_id,
          SUM(possessions) AS poss,
          SUM(duration_sec) AS dur,
          SUM(points) AS pts,
          SUM(expected_points) AS xpts,
          SUM(fga) AS fga,
          SUM(fgm) AS fgm,
          SUM(fg3m) AS fg3m,
          SUM(fta) AS fta
        FROM (SELECT UNNEST(offense_ids) AS pid, possessions, duration_sec, points, expected_points, fga, fgm, fg3m, fta FROM stints)
        GROUP BY pid
      `,
      ),
      runQueryAll(
        instance,
        `
        SELECT pid AS player_id,
          SUM(possessions) AS poss,
          SUM(duration_sec) AS dur,
          SUM(points) AS pts,
          SUM(expected_points) AS xpts
        FROM (SELECT UNNEST(defense_ids) AS pid, possessions, duration_sec, points, expected_points FROM stints)
        GROUP BY pid
      `,
      ),
      runQueryAll(
        instance,
        `
        SELECT actor_id AS player_id,
          COUNT(*) AS shots,
          SUM(CASE WHEN shot_zone = 'rim' THEN 1 ELSE 0 END) AS rim,
          SUM(CASE WHEN shot_zone = 'paint' THEN 1 ELSE 0 END) AS paint,
          SUM(CASE WHEN shot_zone IN ('mid_left', 'mid_right') THEN 1 ELSE 0 END) AS mid,
          SUM(CASE WHEN shot_zone IN ('corner_3_left', 'corner_3_right') THEN 1 ELSE 0 END) AS c3,
          SUM(CASE WHEN shot_zone = 'atb_3' THEN 1 ELSE 0 END) AS atb3
        FROM events
        WHERE event_type IN ('shot_2', 'shot_3')
        GROUP BY actor_id
      `,
      ),
      // Team on-court shot diet per player: the comparable baseline for ON/OFF (team-scope) splits.
      runQueryAll(
        instance,
        `
        SELECT pid AS player_id,
          COUNT(*) AS shots,
          SUM(CASE WHEN shot_zone = 'rim' THEN 1 ELSE 0 END) AS rim,
          SUM(CASE WHEN shot_zone = 'paint' THEN 1 ELSE 0 END) AS paint,
          SUM(CASE WHEN shot_zone IN ('mid_left', 'mid_right') THEN 1 ELSE 0 END) AS mid,
          SUM(CASE WHEN shot_zone IN ('corner_3_left', 'corner_3_right') THEN 1 ELSE 0 END) AS c3,
          SUM(CASE WHEN shot_zone = 'atb_3' THEN 1 ELSE 0 END) AS atb3
        FROM (
          SELECT UNNEST(offense_ids) AS pid, shot_zone FROM events WHERE event_type IN ('shot_2', 'shot_3')
        )
        GROUP BY pid
      `,
      ),
    ]);

    const offMap = new Map(offBaseRes.getRowObjects().map((r) => [str(r['player_id']), r]));
    const defMap = new Map(defBaseRes.getRowObjects().map((r) => [str(r['player_id']), r]));
    const shotMap = new Map(shotBaseRes.getRowObjects().map((r) => [str(r['player_id']), r]));
    const teamDietMap = new Map(teamDietRes.getRowObjects().map((r) => [str(r['player_id']), r]));

    const leagueBaselines: PlayerLeagueBaseline[] = players.map((p) => {
      const o = offMap.get(p.id);
      const d = defMap.get(p.id);
      const s = shotMap.get(p.id);

      const offPoss = num(o?.['poss']);
      const defPoss = num(d?.['poss']);
      const offPts = num(o?.['pts']);
      const offXPts = num(o?.['xpts']);
      const defPts = num(d?.['pts']);
      const defXPts = num(d?.['xpts']);
      const fga = num(o?.['fga']);
      const fgm = num(o?.['fgm']);
      const fg3m = num(o?.['fg3m']);
      const fta = num(o?.['fta']);
      const dur = num(o?.['dur']) + num(d?.['dur']);

      const offRtg = offPoss > 0 ? (offPts / offPoss) * 100 : 0;
      const xOffRtg = offPoss > 0 ? (offXPts / offPoss) * 100 : 0;
      const defRtg = defPoss > 0 ? (defPts / defPoss) * 100 : 0;
      const xDefRtg = defPoss > 0 ? (defXPts / defPoss) * 100 : 0;
      const tsa = fga + 0.44 * fta;
      const shots = num(s?.['shots']);
      const t = teamDietMap.get(p.id);
      const teamShots = num(t?.['shots']);
      const teamShare = (k: string) => (teamShots > 0 ? num(t?.[k]) / teamShots : 0);

      const metrics: Record<FingerprintMetricId, number> = {
        netRtg: offRtg - defRtg,
        offRtg,
        defRtg,
        xNetRtg: xOffRtg - xDefRtg,
        xOffRtg,
        xDefRtg,
        pace: dur > 0 ? ((offPoss + defPoss) / 2) * (2880 / (dur / 2)) : 0,
        tsPct: tsa > 0 ? offPts / (2 * tsa) : 0,
        efgPct: fga > 0 ? (fgm + 0.5 * fg3m) / fga : 0,
        luckOffDelta: offRtg - xOffRtg,
        shotShare: fga > 0 ? shots / fga : 0,
        rimFreq: shots > 0 ? num(s?.['rim']) / shots : 0,
        paintFreq: shots > 0 ? num(s?.['paint']) / shots : 0,
        midFreq: shots > 0 ? num(s?.['mid']) / shots : 0,
        corner3Freq: shots > 0 ? num(s?.['c3']) / shots : 0,
        atb3Freq: shots > 0 ? num(s?.['atb3']) / shots : 0,
      };
      return {
        playerId: p.id,
        metrics,
        teamShotDiet: {
          rimFreq: teamShare('rim'),
          paintFreq: teamShare('paint'),
          midFreq: teamShare('mid'),
          corner3Freq: teamShare('c3'),
          atb3Freq: teamShare('atb3'),
        },
        sample: { possessions: offPoss, fga, shots },
      };
    });

    // Games a team's ribbon can ever select (its latest 24). Used to canonicalise the ribbon cache key:
    // any requested gameId outside this set resolves to the same default selection, so it must not
    // mint a distinct cache entry.
    const ribbonGamesRes = await runQueryAll(
      instance,
      `
      SELECT team_id, game_id FROM (
        SELECT team_id, game_id,
          ROW_NUMBER() OVER (PARTITION BY team_id ORDER BY game_date DESC, game_id DESC) AS rn
        FROM (SELECT DISTINCT offense_team_id AS team_id, game_id, game_date FROM stints)
      ) WHERE rn <= 24
    `,
    );
    const teamRibbonGameIds = new Map<string, Set<string>>();
    for (const r of ribbonGamesRes.getRowObjects()) {
      const team = str(r['team_id']);
      const set = teamRibbonGameIds.get(team) ?? new Set<string>();
      set.add(str(r['game_id']));
      teamRibbonGameIds.set(team, set);
    }

    let manifest: DatasetManifest | null = null;
    try {
      manifest = readManifest(dataDir);
    } catch {
      manifest = null; // malformed manifest is surfaced by ensureDataset; create() stays tolerant for legacy dirs
    }
    const datasetInfo: DatasetInfo = { source: manifest?.source ?? 'external', manifest };

    const cacheSize = resolveQueryCacheSize(options.cacheSize, process.env['QUERY_CACHE_SIZE']);
    return new FulcrumQueryRunner(
      instance,
      players,
      teams,
      stats,
      leagueBaselines,
      teamRibbonGameIds,
      datasetInfo,
      cacheSize,
      resolveQueryCacheMaxBytes(options.cacheMaxBytes, process.env['QUERY_CACHE_MAX_BYTES']),
      new QueryGovernor(options.governor),
    );
  }

  /** Cache counters; one LRU of `maxSize` entries is shared by query, chemistry and ribbons. */
  cacheStats(): QueryCacheStats {
    return this.cache.stats();
  }

  /** Drops every cached result and resets counters (e.g. before cold-latency benchmarking). */
  clearCache(): void {
    this.cache.clear();
  }

  /** Liveness probe through the same isolated-connection path as real queries (`SELECT 1`). */
  async ping(): Promise<boolean> {
    const res = await runQueryAll(this.instance, 'SELECT 1 AS ok');
    return num(res.getRowObjects()[0]?.['ok']) === 1;
  }

  governorStats(): GovernorStats {
    return this.governor.stats();
  }

  /**
   * Cached WOWY query. The caller passes an AST that was ALREADY validated once (API edge /
   * `QueryASTSchema.parse`); the engine does not re-parse. Results are keyed by the normalized AST
   * (wowy/lineup id sets sorted + de-duplicated, key-order independent, `meta` ignored), de-duplicated
   * while in flight, executed under the concurrency/deadline governor, and returned as private clones.
   */
  async executeQuery(validatedAst: QueryAST): Promise<QueryResult> {
    const ast = normalizeQueryAst(validatedAst);
    const result = await this.cache.getOrCompute(astCacheKey('query', ast), () =>
      this.governor.run(() => this.computeQuery(ast)),
    );
    // `meta` and id order are not part of the key, so echo the caller's own AST back.
    result.ast = structuredClone(validatedAst);
    return result;
  }

  async executeChemistryQuery(validatedAst: QueryAST): Promise<ChemistryGraphData> {
    const ast = normalizeQueryAst(validatedAst);
    return this.cache.getOrCompute(astCacheKey('chemistry', ast), () =>
      this.governor.run(() => this.computeChemistryQuery(ast)),
    );
  }

  /**
   * Cached ribbons. The key uses the RESOLVED game id: a requested id that the team's ribbon cannot
   * select (junk, other team, older than the latest 24) resolves to the default selection and shares
   * one entry, so a client cannot mint unbounded distinct keys for identical results.
   */
  async executeRibbonQuery(validatedAst: QueryAST, requestedGameId?: string): Promise<StintRibbonData> {
    const ast = normalizeQueryAst(validatedAst);
    const teamId = this.playerMap.get(ast.subjectPlayerId)?.teamId;
    const selectable = teamId ? this.teamRibbonGameIds.get(teamId) : undefined;
    const resolvedGameId = requestedGameId && selectable?.has(requestedGameId) ? requestedGameId : null;
    const key = astCacheKey('ribbons', ast, { gameId: resolvedGameId });
    return this.cache.getOrCompute(key, () =>
      this.governor.run(() => this.computeRibbonQuery(ast, resolvedGameId ?? undefined)),
    );
  }

  private async computeQuery(ast: QueryAST): Promise<QueryResult> {
    const startMs = performance.now();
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
      COUNT(DISTINCT game_id) AS games_cnt,
      ${ratioSumsSql('ts', 'points', '2 * (fga + 0.44 * fta)')},
      ${ratioSumsSql('efg', 'fgm + 0.5 * fg3m', 'fga')},
      ${ratioSumsSql('three', 'fg3a', 'fga')},
      ${ratioSumsSql('pace', 'possessions', 'duration_sec')}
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

    const safeSubjectId = sqlEscape(subject.id);
    const zoneSql = `
      SELECT 'a' AS cohort, shot_zone,
        COUNT(*) AS attempts,
        SUM(CASE WHEN actor_id = '${safeSubjectId}' THEN 1 ELSE 0 END) AS subject_attempts,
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
        SUM(CASE WHEN actor_id = '${safeSubjectId}' THEN 1 ELSE 0 END) AS subject_attempts,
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
      SELECT cohort, x, y, value, expected_value, shot_zone FROM (
        SELECT 'a' AS cohort, x, y, value, expected_value, shot_zone
        FROM events
        WHERE (${compiled.eventAWhere}) AND event_type IN ('shot_2', 'shot_3')
        ORDER BY hash(event_id)
        LIMIT 260
      )
      UNION ALL
      SELECT cohort, x, y, value, expected_value, shot_zone FROM (
        SELECT 'b' AS cohort, x, y, value, expected_value, shot_zone
        FROM events
        WHERE (${compiled.eventBWhere}) AND event_type IN ('shot_2', 'shot_3')
        ORDER BY hash(event_id)
        LIMIT 260
      )
    `;

    // Per-game scoring totals per cohort/side: game-clustered standard errors (ADR-0019).
    const clusterSql = (['a', 'b'] as const)
      .flatMap((c) => [
        `SELECT '${c}' AS cohort, 'off' AS side, game_id, SUM(points) AS pts, SUM(possessions) AS poss
         FROM stints WHERE ${c === 'a' ? compiled.offenseAWhere : compiled.offenseBWhere} GROUP BY game_id`,
        `SELECT '${c}' AS cohort, 'def' AS side, game_id, SUM(points) AS pts, SUM(possessions) AS poss
         FROM stints WHERE ${c === 'a' ? compiled.defenseAWhere : compiled.defenseBWhere} GROUP BY game_id`,
      ])
      .join(' UNION ALL ');

    // Context balance of the two cohorts (offense-side stints, possession weighted).
    const balanceSelect = `
      COALESCE(SUM(possessions), 0) AS poss,
      COALESCE(SUM(CASE WHEN list_has(context_flags, 'vs_top10_def') THEN possessions ELSE 0 END), 0) AS top10,
      COALESCE(SUM(CASE WHEN list_has(context_flags, 'garbage_time') THEN possessions ELSE 0 END), 0) AS garbage,
      COALESCE(SUM(CASE WHEN list_has(context_flags, 'clutch') THEN possessions ELSE 0 END), 0) AS clutch,
      COALESCE(SUM(CASE WHEN list_has(context_flags, 'playoffs') THEN possessions ELSE 0 END), 0) AS playoffs,
      COALESCE(SUM(CASE WHEN list_has(context_flags, 'b2b') THEN possessions ELSE 0 END), 0) AS b2b,
      COALESCE(SUM(CASE WHEN period >= 4 THEN possessions ELSE 0 END), 0) AS late,
      COALESCE(SUM(possessions * CAST(score_diff AS DOUBLE)), 0) AS sd1,
      COALESCE(SUM(possessions * CAST(score_diff AS DOUBLE) * CAST(score_diff AS DOUBLE)), 0) AS sd2
    `;
    const balanceSql = `
      SELECT 'a' AS cohort, ${balanceSelect} FROM stints WHERE ${compiled.offenseAWhere}
      UNION ALL
      SELECT 'b' AS cohort, ${balanceSelect} FROM stints WHERE ${compiled.offenseBWhere}
    `;

    const [offRes, defRes, zoneRes, dotsRes, clusterRes, balanceRes] = await Promise.all([
      this.queryAll(stintOffSql),
      this.queryAll(stintDefSql),
      this.queryAll(zoneSql),
      this.queryAll(dotsSql),
      this.queryAll(clusterSql),
      this.queryAll(balanceSql),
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
    let subjectShotsA = 0;
    let subjectShotsB = 0;
    let rimA = 0;
    let rimB = 0;

    for (const r of zoneRes.getRowObjects()) {
      const cohort = str(r['cohort']);
      const zoneId = str(r['shot_zone']);
      const attempts = num(r['attempts']);
      const subjectAttempts = num(r['subject_attempts']);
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
        subjectShotsA += subjectAttempts;
        if (zoneId === 'rim') rimA += attempts;
      } else {
        zonesB.push(item);
        sumXB += num(r['sum_x']);
        sumYB += num(r['sum_y']);
        cntB += attempts;
        subjectShotsB += subjectAttempts;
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

    const clusterRows: Record<'a' | 'b', Map<string, GameClusterRow>> = { a: new Map(), b: new Map() };
    for (const r of clusterRes.getRowObjects()) {
      const bucket = clusterRows[str(r['cohort']) === 'a' ? 'a' : 'b'];
      const gameId = str(r['game_id']);
      const row = bucket.get(gameId) ?? { gameId, offPts: 0, offPoss: 0, defPts: 0, defPoss: 0 };
      if (str(r['side']) === 'off') {
        row.offPts = num(r['pts']);
        row.offPoss = num(r['poss']);
      } else {
        row.defPts = num(r['pts']);
        row.defPoss = num(r['poss']);
      }
      bucket.set(gameId, row);
    }
    const clustersA = [...clusterRows.a.values()];
    const clustersB = [...clusterRows.b.values()];

    const varianceFor = (off: Record<string, unknown> | undefined, def: Record<string, unknown> | undefined, clusters: GameClusterRow[]) => ({
      ts: rowToRatioSums(off, 'ts'),
      efg: rowToRatioSums(off, 'efg'),
      three: rowToRatioSums(off, 'three'),
      pace: addRatioSums(rowToRatioSums(off, 'pace'), rowToRatioSums(def, 'pace')),
      gameClusters: clusters,
    });

    const cohortA = buildCohortMetrics({
      label: compiled.cohortALabel,
      off: rowToTotals(offARow),
      def: rowToTotals(defARow),
      subjectRimAttempts: rimA,
      subjectTotalAttempts: cntA,
      variance: varianceFor(offARow, defARow, clustersA),
    });
    const cohortB = buildCohortMetrics({
      label: compiled.cohortBLabel,
      off: rowToTotals(offBRow),
      def: rowToTotals(defBRow),
      subjectRimAttempts: rimB,
      subjectTotalAttempts: cntB,
      variance: varianceFor(offBRow, defBRow, clustersB),
    });

    const subjectId = ast.subjectPlayerId;
    const isOnOffSplit =
      ast.wowy.withIds.filter((id) => id !== subjectId).length === 0 &&
      ast.wowy.withoutIds.filter((id) => id !== subjectId).length === 0;
    const { deltaHalos, inference, reliability } = computeDeltaInference({
      cohortA,
      cohortB,
      clustersA,
      clustersB,
      isOnOffSplit,
    });
    // Reliability describes the A-vs-B comparison (SE of the NetRtg delta), not one cohort's size.
    cohortA.reliability = reliability;
    cohortB.reliability = reliability;

    const balanceRows = balanceRes.getRowObjects();
    const toBalance = (cohort: 'a' | 'b'): BalanceRawSums => {
      const r = balanceRows.find((x) => str(x['cohort']) === cohort);
      return {
        possessions: num(r?.['poss']),
        vsTop10Def: num(r?.['top10']),
        garbageTime: num(r?.['garbage']),
        clutch: num(r?.['clutch']),
        playoffs: num(r?.['playoffs']),
        b2b: num(r?.['b2b']),
        lateGame: num(r?.['late']),
        scoreDiffSum: num(r?.['sd1']),
        scoreDiffSqSum: num(r?.['sd2']),
      };
    };
    const balance = computeBalanceDiagnostics(toBalance('a'), toBalance('b'));
    const warnings = buildResultWarnings({ ast, inference, balance });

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

    const zoneFreq = (zones: typeof deltaCourt.zones, ids: string[], cohort: 'a' | 'b') => {
      const total = cohort === 'a' ? cntA : cntB;
      if (total <= 0) return 0;
      const sum = zones
        .filter((z) => ids.includes(z.zoneId))
        .reduce((acc, z) => acc + (cohort === 'a' ? z.withAttempts : z.withoutAttempts), 0);
      return sum / total;
    };

    const offAFga = num(offARow?.['fga']);
    const offBFga = num(offBRow?.['fga']);
    const fingerprint = computeOutlierFingerprint(
      {
        netRtg: cohortA.netRtg,
        offRtg: cohortA.offRtg,
        defRtg: cohortA.defRtg,
        xNetRtg: cohortA.xNetRtg,
        xOffRtg: cohortA.xOffRtg,
        xDefRtg: cohortA.xDefRtg,
        pace: cohortA.pace,
        tsPct: cohortA.tsPct,
        efgPct: cohortA.efgPct,
        luckOffDelta: cohortA.luckOffDelta,
        shotShare: offAFga > 0 ? subjectShotsA / offAFga : 0,
        rimFreq: zoneFreq(deltaCourt.zones, ['rim'], 'a'),
        paintFreq: zoneFreq(deltaCourt.zones, ['paint'], 'a'),
        midFreq: zoneFreq(deltaCourt.zones, ['mid_left', 'mid_right'], 'a'),
        corner3Freq: zoneFreq(deltaCourt.zones, ['corner_3_left', 'corner_3_right'], 'a'),
        atb3Freq: zoneFreq(deltaCourt.zones, ['atb_3'], 'a'),
      },
      {
        netRtg: cohortB.netRtg,
        offRtg: cohortB.offRtg,
        defRtg: cohortB.defRtg,
        xNetRtg: cohortB.xNetRtg,
        xOffRtg: cohortB.xOffRtg,
        xDefRtg: cohortB.xDefRtg,
        pace: cohortB.pace,
        tsPct: cohortB.tsPct,
        efgPct: cohortB.efgPct,
        luckOffDelta: cohortB.luckOffDelta,
        shotShare: offBFga > 0 ? subjectShotsB / offBFga : 0,
        rimFreq: zoneFreq(deltaCourt.zones, ['rim'], 'b'),
        paintFreq: zoneFreq(deltaCourt.zones, ['paint'], 'b'),
        midFreq: zoneFreq(deltaCourt.zones, ['mid_left', 'mid_right'], 'b'),
        corner3Freq: zoneFreq(deltaCourt.zones, ['corner_3_left', 'corner_3_right'], 'b'),
        atb3Freq: zoneFreq(deltaCourt.zones, ['atb_3'], 'b'),
      },
      this.leagueBaselines,
      {
        excludePlayerId: subject.id,
        // One population per metric: shot-diet shares are team shots in ON/OFF splits, subject shots otherwise.
        shotDietScope: isOnOffSplit ? 'team' : 'subject',
        sampleA: { possessions: cohortA.possessions, fga: offAFga, shots: cntA },
        sampleB: { possessions: cohortB.possessions, fga: offBFga, shots: cntB },
      },
    );

    const queryTimeMs = Number((performance.now() - startMs).toFixed(2));

    return {
      ast,
      subject,
      team,
      cohortA,
      cohortB,
      deltaHalos,
      inference,
      reliability,
      metricScopes: metricScopes(isOnOffSplit),
      balance,
      rawTotals: {
        cohortA: { off: rowToTotals(offARow), def: rowToTotals(defARow) },
        cohortB: { off: rowToTotals(offBRow), def: rowToTotals(defBRow) },
      },
      warnings,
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
      fingerprint,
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

  /**
   * Computes the Interactive Chemistry Graph for the subject player's team using
   * single-scan DuckDB conditional aggregation across all roster nodes and pairs.
   */
  private async computeChemistryQuery(ast: QueryAST): Promise<ChemistryGraphData> {
    const startMs = performance.now();
    const plugin = getSportPlugin(ast.sport);
    const subject = this.playerMap.get(ast.subjectPlayerId);
    if (!subject) throw new Error(`Unknown subjectPlayerId "${ast.subjectPlayerId}"`);
    const team = this.teamMap.get(subject.teamId);
    if (!team) throw new Error(`Unknown teamId "${subject.teamId}"`);

    const teamPlayers = this.players.filter((p) => p.teamId === team.id);
    const offFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'offense')}` : '';
    const defFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'defense')}` : '';
    const evtFilter = ast.filter ? ` AND ${compileFilterNodeToSql(ast.filter, 'event')}` : '';
    const safeTeam = sqlEscape(team.id);

    const nodeSelectCols = teamPlayers
      .map((p, idx) => {
        const pid = sqlEscape(p.id);
        return `
          COALESCE(SUM(CASE WHEN list_has(offense_ids, '${pid}') THEN possessions ELSE 0 END), 0) AS n_${idx}_op,
          COALESCE(SUM(CASE WHEN list_has(offense_ids, '${pid}') THEN points ELSE 0 END), 0) AS n_${idx}_opt,
          COALESCE(SUM(CASE WHEN list_has(offense_ids, '${pid}') THEN fga ELSE 0 END), 0) AS n_${idx}_fga
        `;
      })
      .join(',');

    const nodeDefCols = teamPlayers
      .map((p, idx) => {
        const pid = sqlEscape(p.id);
        return `
          COALESCE(SUM(CASE WHEN list_has(defense_ids, '${pid}') THEN possessions ELSE 0 END), 0) AS n_${idx}_dp,
          COALESCE(SUM(CASE WHEN list_has(defense_ids, '${pid}') THEN points ELSE 0 END), 0) AS n_${idx}_dpt
        `;
      })
      .join(',');

    const pairs: Array<[string, string]> = [];
    for (let i = 0; i < teamPlayers.length; i++) {
      for (let j = i + 1; j < teamPlayers.length; j++) {
        const a = teamPlayers[i]!;
        const b = teamPlayers[j]!;
        pairs.push([a.id, b.id]);
      }
    }

    const pairOffCols = pairs
      .map(([a, b], idx) => {
        const sa = sqlEscape(a);
        const sb = sqlEscape(b);
        return `
          COALESCE(SUM(CASE WHEN list_has_all(offense_ids, ['${sa}','${sb}']) THEN possessions ELSE 0 END), 0) AS e_${idx}_op,
          COALESCE(SUM(CASE WHEN list_has_all(offense_ids, ['${sa}','${sb}']) THEN points ELSE 0 END), 0) AS e_${idx}_opt
        `;
      })
      .join(',');

    const pairDefCols = pairs
      .map(([a, b], idx) => {
        const sa = sqlEscape(a);
        const sb = sqlEscape(b);
        return `
          COALESCE(SUM(CASE WHEN list_has_all(defense_ids, ['${sa}','${sb}']) THEN possessions ELSE 0 END), 0) AS e_${idx}_dp,
          COALESCE(SUM(CASE WHEN list_has_all(defense_ids, ['${sa}','${sb}']) THEN points ELSE 0 END), 0) AS e_${idx}_dpt
        `;
      })
      .join(',');

    const [offRes, defRes, shotsRes] = await Promise.all([
      this.queryAll(`
        SELECT COALESCE(SUM(possessions), 0) AS base_op, COALESCE(SUM(points), 0) AS base_opt,
          ${nodeSelectCols}, ${pairOffCols}
        FROM stints
        WHERE offense_team_id = '${safeTeam}'${offFilter}
      `),
      this.queryAll(`
        SELECT COALESCE(SUM(possessions), 0) AS base_dp, COALESCE(SUM(points), 0) AS base_dpt,
          ${nodeDefCols}, ${pairDefCols}
        FROM stints
        WHERE defense_team_id = '${safeTeam}'${defFilter}
      `),
      this.queryAll(`
        SELECT actor_id, COUNT(*) AS shots
        FROM events
        WHERE team_id = '${safeTeam}' AND event_type IN ('shot_2', 'shot_3')${evtFilter}
        GROUP BY actor_id
      `),
    ]);

    const oRow = offRes.getRowObjects()[0] ?? {};
    const dRow = defRes.getRowObjects()[0] ?? {};
    const shotCounts = new Map(
      shotsRes.getRowObjects().map((r) => [str(r['actor_id']), num(r['shots'])]),
    );

    const nodeStats: RawChemistryNodeStat[] = teamPlayers.map((p, idx) => ({
      playerId: p.id,
      offPoss: num(oRow[`n_${idx}_op`]),
      offPts: num(oRow[`n_${idx}_opt`]),
      defPoss: num(dRow[`n_${idx}_dp`]),
      defPts: num(dRow[`n_${idx}_dpt`]),
      playerShots: shotCounts.get(p.id) ?? 0,
      teamShotsWithPlayer: num(oRow[`n_${idx}_fga`]),
    }));

    const edgeStats: RawChemistryEdgeStat[] = pairs.map(([playerA, playerB], idx) => ({
      playerA,
      playerB,
      offPoss: num(oRow[`e_${idx}_op`]),
      offPts: num(oRow[`e_${idx}_opt`]),
      defPoss: num(dRow[`e_${idx}_dp`]),
      defPts: num(dRow[`e_${idx}_dpt`]),
    }));

    return computeChemistryGraphData({
      ast,
      team,
      teamPlayers,
      teamBaseline: {
        offPoss: num(oRow['base_op']),
        offPts: num(oRow['base_opt']),
        defPoss: num(dRow['base_dp']),
        defPts: num(dRow['base_dpt']),
      },
      nodeStats,
      edgeStats,
      queryTimeMs: Number((performance.now() - startMs).toFixed(2)),
      footnote: formatAstFootnote(ast, this.players, plugin),
    });
  }

  /**
   * Computes Game Stint Ribbons + Lineup Continuity Bands + Season Trend Ribbons
   * for the subject player's team, highlighting stints matching Cohort A.
   */
  private async computeRibbonQuery(
    ast: QueryAST,
    requestedGameId?: string,
  ): Promise<StintRibbonData> {
    const startMs = performance.now();
    const plugin = getSportPlugin(ast.sport);
    const subject = this.playerMap.get(ast.subjectPlayerId);
    if (!subject) throw new Error(`Unknown subjectPlayerId "${ast.subjectPlayerId}"`);
    const team = this.teamMap.get(subject.teamId);
    if (!team) throw new Error(`Unknown teamId "${subject.teamId}"`);

    const teamPlayers = this.players.filter((p) => p.teamId === team.id);
    const compiled = compileQueryAstToSql(
      ast,
      team.id,
      (id) => this.playerMap.get(id)?.shortName ?? id,
    );
    const safeTeam = sqlEscape(team.id);

    // Fetch last 24 games for the team with Cohort A breakdown
    const seasonRes = await this.queryAll(`
      WITH off_g AS (
        SELECT game_id, game_date, defense_team_id AS opp_id,
          MAX(CASE WHEN list_has(context_flags, 'playoffs') THEN 1 ELSE 0 END) AS is_playoffs,
          SUM(possessions) AS off_poss,
          SUM(duration_sec) AS off_dur,
          SUM(points) AS off_pts,
          SUM(CASE WHEN ${compiled.offenseAWhere} THEN possessions ELSE 0 END) AS ca_off_poss,
          SUM(CASE WHEN ${compiled.offenseAWhere} THEN points ELSE 0 END) AS ca_off_pts
        FROM stints
        WHERE offense_team_id = '${safeTeam}'
        GROUP BY game_id, game_date, defense_team_id
      ),
      def_g AS (
        SELECT game_id,
          SUM(possessions) AS def_poss,
          SUM(duration_sec) AS def_dur,
          SUM(points) AS def_pts,
          SUM(CASE WHEN ${compiled.defenseAWhere} THEN possessions ELSE 0 END) AS ca_def_poss,
          SUM(CASE WHEN ${compiled.defenseAWhere} THEN points ELSE 0 END) AS ca_def_pts
        FROM stints
        WHERE defense_team_id = '${safeTeam}'
        GROUP BY game_id
      )
      SELECT o.game_id, o.game_date, o.opp_id, o.is_playoffs,
        o.off_poss, o.off_dur, o.off_pts, o.ca_off_poss, o.ca_off_pts,
        d.def_poss, d.def_dur, d.def_pts, d.ca_def_poss, d.ca_def_pts
      FROM off_g o
      JOIN def_g d ON o.game_id = d.game_id
      ORDER BY o.game_date DESC, o.game_id DESC
      LIMIT 24
    `);

    const seasonGames: SeasonRibbonGame[] = seasonRes
      .getRowObjects()
      .map((r) => {
        const oppId = str(r['opp_id']);
        const offPoss = num(r['off_poss']);
        const defPoss = num(r['def_poss']);
        const offDur = num(r['off_dur']);
        const defDur = num(r['def_dur']);
        const offRtg = offPoss > 0 ? (num(r['off_pts']) / offPoss) * 100 : 0;
        const defRtg = defPoss > 0 ? (num(r['def_pts']) / defPoss) * 100 : 0;
        const totalDur = offDur + defDur;
        const pace = totalDur > 0 ? ((offPoss + defPoss) / 2) * (2880 / (totalDur / 2)) : 0;

        const caOffPoss = num(r['ca_off_poss']);
        const caDefPoss = num(r['ca_def_poss']);
        const caNet =
          caOffPoss > 0 && caDefPoss > 0
            ? (num(r['ca_off_pts']) / caOffPoss) * 100 - (num(r['ca_def_pts']) / caDefPoss) * 100
            : null;

        return {
          gameId: str(r['game_id']),
          gameDate: str(r['game_date']),
          opponentAbbr: this.teamMap.get(oppId)?.abbr ?? oppId.toUpperCase(),
          isPlayoffs: num(r['is_playoffs']) > 0,
          possessions: Math.round(offPoss),
          pace,
          netRtg: offRtg - defRtg,
          cohortAPoss: Math.round(caOffPoss),
          cohortANetRtg: caNet,
        };
      })
      .reverse();

    const availableGames = [...seasonGames].reverse();
    const safeRequested =
      requestedGameId && /^[a-z0-9_-]+$/i.test(requestedGameId) ? requestedGameId : undefined;
    const selectedGameId =
      (safeRequested && availableGames.some((g) => g.gameId === safeRequested)
        ? safeRequested
        : undefined) ??
      availableGames.find((g) => g.cohortAPoss > 0)?.gameId ??
      availableGames[0]?.gameId ??
      null;

    let gameSegments: StintRibbonSegment[] = [];
    if (selectedGameId) {
      const safeGid = sqlEscape(selectedGameId);
      const compiledO = compileQueryAstToSql(
        ast,
        team.id,
        (id) => this.playerMap.get(id)?.shortName ?? id,
        'o',
      );
      const segRes = await this.queryAll(`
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
      `);

      const parseArr = (val: unknown): string[] =>
        Array.isArray(val)
          ? val.map(str)
          : val && typeof val === 'object' && 'items' in val
            ? ((val as { items: unknown[] }).items ?? []).map(str)
            : [];

      gameSegments = segRes.getRowObjects().map((r) => {
        const period = num(r['period']);
        const relStart = num(r['start_sec']);
        const dur = num(r['duration_sec']);
        const absStart = (period - 1) * 720 + relStart;
        const absEnd = absStart + dur;
        const offPoss = num(r['off_poss']);
        // Real defensive possessions of the paired opposing stint (they differ from offense in ~8% of
        // pairs); zero or missing means NO defensive rating, never an invented one.
        const defPoss = num(r['def_poss']);
        const offRtg = offPoss > 0 ? (num(r['off_pts']) / offPoss) * 100 : 0;
        const defRtg = defPoss > 0 ? (num(r['def_pts']) / defPoss) * 100 : null;
        const pace = dur > 0 ? offPoss * (2880 / dur) : 0;
        return {
          stintId: str(r['stint_id']),
          gameId: str(r['game_id']),
          gameDate: str(r['game_date']),
          period,
          startSec: absStart,
          endSec: absEnd,
          durationSec: dur,
          possessions: offPoss,
          defPossessions: defPoss,
          pace,
          offRtg,
          defRtg,
          netRtg: defRtg === null ? null : offRtg - defRtg,
          scoreDiff: num(r['score_diff']),
          lineupIds: parseArr(r['offense_ids']),
          matchesCohortA: num(r['match_a']) > 0,
          contextFlags: parseArr(r['context_flags']),
        };
      });
    }

    const continuityBands = computeLineupContinuityBands(gameSegments, teamPlayers);

    return {
      team,
      subjectPlayerId: subject.id,
      selectedGameId,
      availableGames,
      gameSegments,
      continuityBands,
      seasonGames,
      queryTimeMs: Number((performance.now() - startMs).toFixed(2)),
      footnote: formatAstFootnote(ast, this.players, plugin),
    };
  }

  close(): void {
    this.instance.closeSync();
  }
}
