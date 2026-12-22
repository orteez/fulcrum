import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { DuckDBInstance } from '@duckdb/node-api';
import {
  cohortHasDataFor,
  DELTA_METRIC_IDS,
  summarizeZodIssues,
  type ChemistryGraphData,
  type DataSource,
  type QueryAST,
  type QueryResult,
  type StintRibbonData,
} from '@fulcrum/core';
import { astCacheKey, runQueryAll, type FulcrumQueryRunner } from '@fulcrum/engine';
import { ApiError, BadRequestError } from './errors.js';
import { ExportSelectorSchema, type ExportFormat, type ExportKind } from './request-schemas.js';

/**
 * Tabular exports of /api/query, /api/chemistry and /api/ribbons (ADR-0027).
 *
 * Layout: ONE rectangular table per export (CSV header row + data rows, a Parquet file with the same typed
 * columns, or JSON `{columns, rows, ...}`), so every consumer parses it with a stock reader. Result-level
 * caveats travel in a `warnings` column on every row (joined with " | ") and, for JSON, as a `warnings`
 * array. Provenance travels the same way in a `dataSource` column (ADR-0010). Rules 15/16: every A-B delta row carries `se`, `ci95Low`, `ci95High`, `distinguishable` and
 * `noData`; when `noData` is true the cohort values, delta, se, interval, z and p are EMPTY (null), never 0.
 */

export const DEFAULT_EXPORT_MAX_ROWS = 10_000;

type Cell = string | number | boolean | null;
type ColType = 'text' | 'double' | 'bigint' | 'boolean';
export interface ExportColumn {
  name: string;
  type: ColType;
}
export interface ExportTable {
  columns: ExportColumn[];
  rows: Cell[][];
}
export interface ExportDoc {
  kind: ExportKind;
  ast: QueryAST;
  dataSource: DataSource;
  table: ExportTable;
  warnings: string[];
  footnote: string;
  /** Kind-specific extras echoed into the JSON format only. */
  extra: Record<string, unknown>;
}

const t = (name: string): ExportColumn => ({ name, type: 'text' });
const d = (name: string): ExportColumn => ({ name, type: 'double' });
const i = (name: string): ExportColumn => ({ name, type: 'bigint' });
const b = (name: string): ExportColumn => ({ name, type: 'boolean' });

const WARN_SEP = ' | ';
/** A non-finite number is "no value", never serialised as `NaN`/`Infinity`. */
const num = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const QUERY_COLUMNS: ExportColumn[] = [
  t('metric'), t('scope'), d('cohortA'), d('cohortB'), d('delta'), d('se'), d('ci95Low'), d('ci95High'),
  d('z'), d('p'), d('pAdj'), b('distinguishable'), b('noData'), b('uncalibrated'), t('seMethod'), d('df'),
  i('cohortAPossessions'), i('cohortBPossessions'), t('reliability'), t('warnings'), t('dataSource'),
];

export function queryToDoc(result: QueryResult, dataSource: DataSource): ExportDoc {
  const rows: Cell[][] = DELTA_METRIC_IDS.map((metric) => {
    const h = result.deltaHalos[metric];
    const noData = h.noData;
    const aOk = cohortHasDataFor(metric, result.cohortA);
    const bOk = cohortHasDataFor(metric, result.cohortB);
    const empty = <T>(v: T): T | null => (noData ? null : v);
    // Rule 26: an uncalibrated delta keeps its number and interval but carries no test statistics.
    const untested = <T>(v: T): T | null => (noData || h.uncalibrated ? null : v);
    return [
      metric,
      h.scope,
      aOk ? num(result.cohortA[metric]) : null,
      bOk ? num(result.cohortB[metric]) : null,
      empty(num(h.delta)),
      empty(num(h.se)),
      empty(num(h.ciLow)),
      empty(num(h.ciHigh)),
      untested(num(h.z)),
      untested(num(h.p)),
      untested(num(h.pAdj)),
      noData ? false : h.distinguishable,
      noData,
      h.uncalibrated,
      h.seMethod,
      h.df,
      Math.round(result.cohortA.possessions),
      Math.round(result.cohortB.possessions),
      result.reliability,
      result.warnings.join(WARN_SEP),
      dataSource,
    ];
  });
  return {
    kind: 'query',
    ast: result.ast,
    dataSource,
    table: { columns: QUERY_COLUMNS, rows },
    warnings: result.warnings,
    footnote: result.footnote,
    extra: { metricScopes: result.metricScopes, inference: result.inference, reliability: result.reliability, inferenceBasis: result.inferenceBasis },
  };
}

const CHEM_COLUMNS: ExportColumn[] = [
  t('source'), t('target'), t('scope'), i('sharedPossessions'), i('sharedDefPossessions'),
  d('offRtg'), d('defRtg'), d('netRtg'), d('netRtgDelta'), d('se'), d('ci95Low'), d('ci95High'), d('p'),
  b('distinguishable'), b('noData'), b('lowSample'), b('exploratory'), b('uncalibrated'), t('seMethod'), d('df'),
  b('isSubjectEdge'), d('teamBaselineNetRtg'), t('warnings'), t('dataSource'),
];

/** Z for a two-sided 95% normal interval (the chemistry SE is a constant-sigma, normal approximation). */
const Z95 = 1.959963984540054;

export function chemistryToDoc(ast: QueryAST, graph: ChemistryGraphData, dataSource: DataSource): ExportDoc {
  const warnings = [graph.inference?.note, graph.footnote].filter((w): w is string => Boolean(w));
  const rows: Cell[][] = graph.edges.map((e) => {
    const delta = num(e.netRtgDelta);
    const se = num(e.netRtgDeltaSE);
    const noData = delta === null || se === null;
    return [
      e.source,
      e.target,
      'team',
      Math.round(e.sharedPossessions),
      Math.round(e.sharedDefPossessions),
      num(e.offRtg),
      num(e.defRtg),
      num(e.netRtg),
      noData ? null : delta,
      noData ? null : se,
      noData ? null : delta - Z95 * se,
      noData ? null : delta + Z95 * se,
      noData ? null : num(e.netRtgDeltaP),
      noData ? false : e.distinguishable === true,
      noData,
      e.lowSample,
      e.exploratory === true,
      e.uncalibrated === true,
      e.seMethod ?? 'constant_sigma',
      null,
      e.isSubjectEdge,
      num(graph.teamBaselineNetRtg),
      warnings.join(WARN_SEP),
      dataSource,
    ];
  });
  return {
    kind: 'chemistry',
    ast,
    dataSource,
    table: { columns: CHEM_COLUMNS, rows },
    warnings,
    footnote: graph.footnote,
    extra: { inferenceBasis: graph.inferenceBasis ?? null, inference: graph.inference ?? null, minEdgePossessions: graph.minEdgePossessions, subjectPlayerId: graph.subjectPlayerId },
  };
}

const RIBBON_COLUMNS: ExportColumn[] = [
  t('stintId'), t('gameId'), t('gameDate'), i('period'), d('startSec'), d('endSec'), d('durationSec'),
  i('possessions'), i('defPossessions'), d('pace'), d('offRtg'), d('defRtg'), d('netRtg'), d('scoreDiff'),
  b('matchesCohortA'), t('lineupIds'), t('contextFlags'), t('warnings'), t('dataSource'),
];

export function ribbonsToDoc(ast: QueryAST, data: StintRibbonData, dataSource: DataSource): ExportDoc {
  const warnings = [data.footnote].filter(Boolean);
  const rows: Cell[][] = data.gameSegments.map((s) => [
    s.stintId, s.gameId, s.gameDate, s.period, num(s.startSec), num(s.endSec), num(s.durationSec),
    Math.round(s.possessions), Math.round(s.defPossessions), num(s.pace), num(s.offRtg),
    // Null (no defensive possessions) stays an empty cell, never 0.
    num(s.defRtg), num(s.netRtg), num(s.scoreDiff), s.matchesCohortA,
    s.lineupIds.join(';'), s.contextFlags.join(';'), warnings.join(WARN_SEP), dataSource,
  ]);
  return {
    kind: 'ribbons',
    ast,
    dataSource,
    table: { columns: RIBBON_COLUMNS, rows },
    warnings,
    footnote: data.footnote,
    extra: { selectedGameId: data.selectedGameId, subjectPlayerId: data.subjectPlayerId },
  };
}

/* ------------------------------- serialisers ------------------------------ */

function csvCell(v: Cell, type: ColType): string {
  if (v === null) return '';
  if (type === 'text') {
    let s = String(v);
    // Spreadsheet formula injection guard for text cells (numbers are never text).
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  return String(v);
}

export function* csvChunks(table: ExportTable): Generator<string> {
  yield `${table.columns.map((c) => c.name).join(',')}\r\n`;
  for (const row of table.rows) {
    yield `${row.map((v, k) => csvCell(v, (table.columns[k] as ExportColumn).type)).join(',')}\r\n`;
  }
}

export function* jsonChunks(doc: ExportDoc): Generator<string> {
  const { columns, rows } = doc.table;
  yield `{"kind":${JSON.stringify(doc.kind)},"ast":${JSON.stringify(doc.ast)},"dataSource":${JSON.stringify(doc.dataSource)},"warnings":${JSON.stringify(doc.warnings)},`;
  yield `"footnote":${JSON.stringify(doc.footnote)},"extra":${JSON.stringify(doc.extra)},`;
  yield `"columns":${JSON.stringify(columns)},"rows":[`;
  let first = true;
  for (const row of rows) {
    const obj: Record<string, Cell> = {};
    columns.forEach((c, k) => {
      obj[c.name] = row[k] ?? null;
    });
    yield `${first ? '' : ','}${JSON.stringify(obj)}`;
    first = false;
  }
  yield ']}';
}

const DUCK_TYPES: Record<ColType, string> = { text: 'VARCHAR', double: 'DOUBLE', bigint: 'BIGINT', boolean: 'BOOLEAN' };
const sqlStr = (s: string) => `'${s.replace(/'/g, "''")}'`;

export interface ExportEngine {
  /** Writes `table` as Parquet inside the governed scope; returns the file path (caller deletes its directory). */
  writeParquet(table: ExportTable, signal?: AbortSignal): Promise<{ file: string; dir: string }>;
  close(): void;
}

/**
 * Parquet writer: rows go to an NDJSON temp file, then ONE governed `runQueryAll` call builds a typed
 * in-memory table and `COPY`s it to Parquet on the same connection. Running inside `runner.runGoverned`
 * gives it a slot, the deadline and abort interruption like every other DuckDB statement (AGENTS rule 12/24).
 * Uses a private in-memory DuckDB instance so the dataset instance is never touched.
 */
export function createExportEngine(runner: FulcrumQueryRunner): ExportEngine {
  let instance: Promise<DuckDBInstance> | undefined;
  const getInstance = () =>
    (instance ??= DuckDBInstance.create(':memory:', { memory_limit: '256MB', threads: '1' }));
  return {
    async writeParquet(table, signal) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-export-'));
      try {
        const ndjson = path.join(dir, 'rows.ndjson');
        const out = path.join(dir, 'export.parquet');
        const lines: string[] = [];
        for (const row of table.rows) {
          const obj: Record<string, Cell> = {};
          table.columns.forEach((c, k) => {
            obj[c.name] = row[k] ?? null;
          });
          lines.push(JSON.stringify(obj));
        }
        fs.writeFileSync(ndjson, lines.length > 0 ? `${lines.join('\n')}\n` : '');
        const defs = table.columns.map((c) => `"${c.name}" ${DUCK_TYPES[c.type]}`).join(', ');
        const cols = table.columns.map((c) => `${sqlStr(c.name)}: ${sqlStr(DUCK_TYPES[c.type])}`).join(', ');
        const inst = await getInstance();
        await runner.runGoverned(
          () =>
            runQueryAll(
              inst,
              `CREATE TEMP TABLE export_rows (${defs});` +
                `INSERT INTO export_rows SELECT * FROM read_json(${sqlStr(ndjson)}, format='newline_delimited', columns={${cols}});` +
                `COPY export_rows TO ${sqlStr(out)} (FORMAT PARQUET, COMPRESSION ZSTD);`,
            ),
          { signal },
        );
        return { file: out, dir };
      } catch (err) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw err;
      }
    },
    close() {
      void instance?.then((inst) => inst.closeSync()).catch(() => undefined);
    },
  };
}

/* --------------------------------- routes --------------------------------- */

export interface ExportRouteDeps {
  runner: FulcrumQueryRunner;
  maxRows: number;
  engine: ExportEngine;
  parseAstBody: (body: unknown) => QueryAST;
  parseAstParam: (raw: unknown) => QueryAST;
  abortSignal: (reply: FastifyReply) => AbortSignal;
}

const CONTENT_TYPES: Record<ExportFormat, string> = {
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
  parquet: 'application/vnd.apache.parquet',
};

function readSelector(req: FastifyRequest) {
  const q = req.query as Record<string, unknown> | undefined;
  const parsed = ExportSelectorSchema.safeParse({ kind: q?.['kind'], format: q?.['format'] });
  if (!parsed.success) throw new BadRequestError('Invalid export selector', summarizeZodIssues(parsed.error));
  return parsed.data;
}

export function registerExportRoutes(app: FastifyInstance, deps: ExportRouteDeps): void {
  const build = async (req: FastifyRequest, reply: FastifyReply): Promise<{ doc: ExportDoc; format: ExportFormat }> => {
    const { kind, format } = readSelector(req);
    const signal = deps.abortSignal(reply);
    let ast: QueryAST;
    let gameId: string | undefined;
    if (req.method === 'POST') {
      const body = req.body;
      const isObj = body !== null && typeof body === 'object';
      if (kind === 'ribbons') {
        ast = deps.parseAstBody(isObj && 'ast' in body ? (body as { ast?: unknown }).ast : body);
        const g = isObj ? (body as { gameId?: unknown }).gameId : undefined;
        gameId = typeof g === 'string' ? g : undefined;
      } else {
        ast = deps.parseAstBody(body);
      }
    } else {
      const q = req.query as { ast?: unknown; gameId?: unknown };
      if (q.gameId !== undefined && typeof q.gameId !== 'string') throw new BadRequestError('Invalid "gameId" query parameter');
      ast = deps.parseAstParam(q.ast);
      gameId = q.gameId;
    }
    const { source } = deps.runner.datasetInfo;
    let doc: ExportDoc;
    if (kind === 'query') doc = queryToDoc(await deps.runner.executeQuery(ast, { signal }), source);
    else if (kind === 'chemistry') doc = chemistryToDoc(ast, await deps.runner.executeChemistryQuery(ast, { signal }), source);
    else doc = ribbonsToDoc(ast, await deps.runner.executeRibbonQuery(ast, gameId, { signal }), source);
    if (doc.table.rows.length > deps.maxRows) {
      throw new ApiError(413, `Export exceeds the ${deps.maxRows}-row cap (EXPORT_MAX_ROWS); narrow the query`);
    }
    return { doc, format };
  };

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const { doc, format } = await build(req, reply);
    const digest = astCacheKey(doc.kind, doc.ast).split(':')[1]?.slice(0, 8) ?? 'export';
    // Filename parts are schema-validated ([a-z0-9_-]) or constants: never caller free text.
    const name = `fulcrum-${doc.kind}-${doc.ast.subjectPlayerId.replace(/[^A-Za-z0-9_-]/g, '')}-${digest}.${format}`;
    reply
      .header('content-type', CONTENT_TYPES[format])
      .header('content-disposition', `attachment; filename="${name}"`)
      .header('cache-control', 'no-store')
      .header('x-export-rows', String(doc.table.rows.length));
    if (format === 'csv') return reply.send(Readable.from(csvChunks(doc.table)));
    if (format === 'json') return reply.send(Readable.from(jsonChunks(doc)));
    const { file, dir } = await deps.engine.writeParquet(doc.table, deps.abortSignal(reply));
    const stream = fs.createReadStream(file);
    const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
    stream.once('close', cleanup);
    stream.once('error', cleanup);
    return reply.send(stream);
  };

  app.get('/api/export', handler);
  app.post('/api/export', handler);
}
