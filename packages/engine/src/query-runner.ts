import { DuckDBInstance } from '@duckdb/node-api';
import {
  getSportPlugin,
  normalizeQueryAst,
  DEFAULT_SPORT_ID,
  type ChemistryGraphData,
  type InferenceBasis,
  type PlayerLeagueBaseline,
  type PlayerMeta,
  type QueryAST,
  type QueryResult,
  type StintRibbonData,
  type TeamMeta,
} from '@fulcrum/core';
import {
  astCacheKey,
  resolveQueryCacheMaxBytes,
  resolveQueryCacheSize,
  ResultCache,
  type QueryCacheStats,
} from './result-cache.js';
import { resolveDatasetProvenance, type DatasetProvenance } from './calibration.js';
import { readManifest, type DatasetManifest, type DatasetSource } from './dataset.js';

/** MANIFEST.json may name the sport (`dataset.ts` passes unknown fields through); absent means the teams decide. */
type SportManifest = DatasetManifest & { sport?: string };
import {
  QueryGovernor,
  resolveDuckDbConfig,
  runQueryAll,
  type GovernorOptions,
  type GovernorStats,
  type RunOptions,
} from './governor.js';
import { BaselineLoader } from './runner/baseline-loader.js';
import { computeChemistry } from './runner/chemistry.js';
import { EntityIndex } from './runner/context.js';
import type { DatasetCoverage } from './runner/coverage.js';
import { loadDataset, type DatasetStats } from './runner/dataset-loader.js';
import { computeQuery } from './runner/query.js';
import { computeRibbons, resolveRibbonCacheGameId } from './runner/ribbons.js';
import type { TenureIndex } from './runner/tenure.js';
import type { EndpointDeps } from './runner/types.js';
import { num } from './runner/util.js';

export { runQueryAll } from './governor.js';
export type { DatasetStats } from './runner/dataset-loader.js';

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

/**
 * Local DuckDB OLAP query runner backed by Parquet files.
 * Parquet remains the durable on-disk source of truth; on startup, tables are
 * materialized into DuckDB's columnar memory store for sub-15ms WOWY queries.
 *
 * This class owns lifecycle, caching and governance only. Per-endpoint computation lives in
 * `./runner/{query,chemistry,ribbons}.ts` behind the shared `resolveContext`, SQL generation in
 * `./runner/cohort-sql.ts` and boot-time baselines in `./runner/baseline-loader.ts` (ADR-0022).
 */
export class FulcrumQueryRunner {
  private readonly cache: ResultCache;
  private readonly governor: QueryGovernor;
  private readonly index: EntityIndex;
  private readonly deps: EndpointDeps;
  /** Calibration and shot model behind this dataset's inference. */
  readonly inferenceBasis: InferenceBasis;

  private constructor(
    private readonly instance: DuckDBInstance,
    public readonly players: PlayerMeta[],
    public readonly teams: TeamMeta[],
    tenure: TenureIndex,
    public readonly stats: DatasetStats,
    /** Seasons and recorded context flags of this dataset (ADR-0029). */
    public readonly coverage: DatasetCoverage,
    leagueBaselines: PlayerLeagueBaseline[],
    private readonly teamRibbonGameIds: Map<string, Set<string>>,
    public readonly datasetInfo: DatasetInfo,
    /** Sport of this dataset (manifest, else the teams' own). */
    public readonly sport: string,
    cacheSize: number,
    cacheMaxBytes: number | undefined,
    governor: QueryGovernor,
    provenance: DatasetProvenance,
  ) {
    this.cache = new ResultCache(cacheSize, cacheMaxBytes);
    this.governor = governor;
    this.index = new EntityIndex(players, teams, tenure);
    this.deps = {
      sport,
      index: this.index,
      coverage,
      // Late-bound through the method so every endpoint statement funnels through one choke point.
      queryAll: (sql) => this.queryAll(sql),
      leagueBaselines,
      dataSource: datasetInfo.source,
      ...provenance,
    };
    this.inferenceBasis = provenance.basis;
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
    const { teams, players, stats, tenure, coverage } = await loadDataset(instance, dataDir);

    let manifest: SportManifest | null = null;
    try {
      manifest = readManifest(dataDir);
    } catch {
      manifest = null; // malformed manifest is surfaced by ensureDataset; create() stays tolerant for legacy dirs
    }
    const datasetInfo: DatasetInfo = { source: manifest?.source ?? 'external', manifest };

    // One dataset = one sport: the manifest names it; external / legacy datasets carry it on their teams.
    const sport = manifest?.sport ?? teams[0]?.sport ?? DEFAULT_SPORT_ID;
    if (teams.some((t) => t.sport !== sport)) {
      throw new Error(`Dataset in ${dataDir} mixes sports: teams do not all belong to the dataset's sport`);
    }
    // League baselines are normalised by that sport's regulation length. Unregistered sports fail boot.
    const baselines = new BaselineLoader(instance, getSportPlugin(sport));
    const provenance = resolveDatasetProvenance(dataDir, datasetInfo, getSportPlugin(sport));
    const [leagueBaselines, teamRibbonGameIds] = await Promise.all([
      baselines.loadPlayerBaselines(players),
      baselines.loadRibbonGameIds(),
    ]);

    const cacheSize = resolveQueryCacheSize(options.cacheSize, process.env['QUERY_CACHE_SIZE']);
    return new FulcrumQueryRunner(
      instance,
      players,
      teams,
      tenure,
      stats,
      coverage,
      leagueBaselines,
      teamRibbonGameIds,
      datasetInfo,
      sport,
      cacheSize,
      resolveQueryCacheMaxBytes(options.cacheMaxBytes, process.env['QUERY_CACHE_MAX_BYTES']),
      new QueryGovernor(options.governor),
      provenance,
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
   * Runs `fn` under the same slot / deadline / abort governance as the built-in endpoints (statements must go
   * through `runQueryAll`). Used by custom endpoints and by tests that need to hold a slot.
   */
  runGoverned<T>(fn: () => Promise<T>, options?: RunOptions): Promise<T> {
    return this.governor.run(fn, options);
  }

  /**
   * Cached WOWY query. The caller passes an AST that was ALREADY validated once (API edge /
   * `QueryASTSchema.parse`); the engine does not re-parse. Results are keyed by the normalized AST
   * (wowy/lineup id sets sorted + de-duplicated, key-order independent, `meta` ignored), de-duplicated
   * while in flight, executed under the concurrency/deadline governor, and returned as private clones.
   * `options.signal` is the caller's cancellation (e.g. a disconnected HTTP client): it frees a queue slot,
   * or interrupts the running statements once no other caller is waiting on the same computation.
   */
  async executeQuery(validatedAst: QueryAST, options: RunOptions = {}): Promise<QueryResult> {
    const ast = normalizeQueryAst(validatedAst);
    const result = await this.cache.getOrCompute(
      astCacheKey('query', ast),
      (signal) => this.governor.run(() => computeQuery(this.deps, ast), { signal }),
      options.signal,
    );
    // `meta` and id order are not part of the key, so echo the caller's own AST back.
    result.ast = structuredClone(validatedAst);
    return result;
  }

  async executeChemistryQuery(validatedAst: QueryAST, options: RunOptions = {}): Promise<ChemistryGraphData> {
    const ast = normalizeQueryAst(validatedAst);
    return this.cache.getOrCompute(
      astCacheKey('chemistry', ast),
      (signal) => this.governor.run(() => computeChemistry(this.deps, ast), { signal }),
      options.signal,
    );
  }

  /**
   * Cached ribbons. The key uses the RESOLVED game id: a requested id that the team's ribbon cannot
   * select (junk, other team, older than the latest 24) resolves to the default selection and shares
   * one entry, so a client cannot mint unbounded distinct keys for identical results.
   */
  async executeRibbonQuery(
    validatedAst: QueryAST,
    requestedGameId?: string,
    options: RunOptions = {},
  ): Promise<StintRibbonData> {
    const ast = normalizeQueryAst(validatedAst);
    const resolvedGameId = resolveRibbonCacheGameId(this.index, this.teamRibbonGameIds, ast, requestedGameId);
    const key = astCacheKey('ribbons', ast, { gameId: resolvedGameId });
    return this.cache.getOrCompute(
      key,
      (signal) => this.governor.run(() => computeRibbons(this.deps, ast, resolvedGameId ?? undefined), { signal }),
      options.signal,
    );
  }

  close(): void {
    this.instance.closeSync();
  }
}
