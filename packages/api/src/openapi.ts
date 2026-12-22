import { createHash } from 'node:crypto';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ZodTypeAny } from 'zod';
import { DATA_SOURCES, DELTA_METRIC_IDS, PlayerMetaSchema, QueryASTSchema, TeamMetaSchema } from '@fulcrum/core';
import { EXPORT_FORMATS, EXPORT_KINDS, NlRequestSchema } from './request-schemas.js';

/**
 * OpenAPI 3.1 document for the public API (ADR-0027).
 *
 * - Request schemas are GENERATED from the Zod schemas the routes validate with (`QueryASTSchema`,
 *   `NlRequestSchema`, roster metadata), so the contract cannot drift from validation.
 * - Result schemas are HAND-MAINTAINED (the transforms return plain TypeScript interfaces). They describe the
 *   guaranteed fields (additional properties are allowed) and are validated against real responses of every
 *   endpoint by `openapi.test.ts` and the `API Contract` eval gate, so a drift fails `pnpm check`.
 */

type Json = Record<string, unknown>;

const num: Json = { type: 'number' };
const int: Json = { type: 'integer' };
const str: Json = { type: 'string' };
const bool: Json = { type: 'boolean' };
const nullable = (s: Json): Json => ({ anyOf: [s, { type: 'null' }] });
const arr = (items: Json): Json => ({ type: 'array', items });
const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Record<string, Json>, required: string[] = Object.keys(properties), extra: Json = {}): Json => ({
  type: 'object',
  properties,
  required,
  ...extra,
});
const looseObject = (description: string): Json => ({ type: 'object', description });

/** Zod -> JSON Schema 2019-09 (a subset of 3.1's 2020-12 dialect for our schemas); `$ref`s re-rooted to components. */
function fromZod(name: string, schema: ZodTypeAny, defs: Record<string, Json>): void {
  const out = zodToJsonSchema(schema, {
    name,
    target: 'jsonSchema2019-09',
    $refStrategy: 'root',
    pipeStrategy: 'output',
    effectStrategy: 'input',
  }) as { definitions?: Record<string, Json> };
  const rewrite = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(rewrite);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v).map(([k, val]) => [
          k,
          k === '$ref' && typeof val === 'string' ? val.replace('#/definitions/', '#/components/schemas/') : rewrite(val),
        ]),
      );
    }
    return v;
  };
  for (const [k, v] of Object.entries(out.definitions ?? {})) defs[k] = rewrite(v) as Json;
}

const scopeEnum: Json = { type: 'string', enum: ['subject', 'team'] };
const dataSourceEnum: Json = { type: 'string', enum: [...DATA_SOURCES] };
const reliabilityEnum: Json = { type: 'string', enum: ['high', 'moderate', 'noisy'] };
const seMethodEnum: Json = { type: 'string', enum: ['game_cluster', 'stint_ratio', 'binomial', 'constant_sigma'] };

function resultSchemas(): Record<string, Json> {
  const cohortMetrics = obj(
    {
      label: str,
      cohortEmpty: bool,
      noData: obj({ offense: bool, defense: bool, shots: bool, zoneShots: bool }),
      possessions: num, defPossessions: num, durationSec: num,
      offRtg: num, defRtg: num, netRtg: num, xOffRtg: num, xDefRtg: num, xNetRtg: num,
      pace: num, tsPct: num, xTsPct: num, efgPct: num, xEfgPct: num, threeFreq: num, rimFreq: num,
      luckOffDelta: num, luckNetDelta: num,
      reliability: reliabilityEnum,
      halos: { type: 'object', additionalProperties: ref('ConfidenceHalo') },
      customMetrics: { type: 'object', additionalProperties: num },
    },
    undefined,
  );
  const rawTotals = obj(
    Object.fromEntries(
      ['possessions', 'durationSec', 'points', 'expectedPoints', 'fga', 'fgm', 'fg3a', 'fg3m', 'fta', 'ftm', 'tov', 'oreb'].map((k) => [k, num]),
    ),
  );
  const metricIds: Json = { type: 'string', enum: [...DELTA_METRIC_IDS] };
  return {
    ErrorResponse: obj({ error: str, issues: arr(obj({ path: str, message: str })), requestId: str }, ['error'], {
      description: 'Every non-2xx body. `issues` has at most 10 entries; `requestId` is set on 5xx.',
    }),
    ConfidenceHalo: obj({
      actual: num, expected: nullable(num), luckDelta: nullable(num), ciHalfWidth: num, ciLow: num, ciHigh: num, se: num,
      seMethod: seMethodEnum, reliability: reliabilityEnum,
    }),
    CohortMetrics: cohortMetrics,
    RawTeamTotals: rawTotals,
    DeltaInference: obj(
      {
        metric: metricIds, delta: num, se: num, ciLow: num, ciHigh: num, z: num, p: num, pAdj: num,
        distinguishable: bool, seMethod: seMethodEnum, scope: scopeEnum, noData: bool, uncalibrated: bool, df: nullable(num),
      },
      undefined,
      { description: 'A-B delta with SE, 95% interval and BH flag (ADR-0019). When `noData` the numbers are placeholders.' },
    ),
    InferenceSummary: obj(
      {
        looks: int, familySize: int, method: { const: 'benjamini-hochberg' }, fdrQ: num, discoveries: int,
        uncorrectedDiscoveries: int, uncorrectedFlagsLikely: bool, excludedNoData: arr(metricIds), excludedUncalibrated: arr(metricIds), tooFewGames: bool,
        gamesInCohort: obj({ a: nullable(num), b: nullable(num) }), emptyCohorts: obj({ a: bool, b: bool }), note: str,
      },
      ['looks', 'familySize', 'method', 'fdrQ', 'discoveries', 'excludedNoData', 'excludedUncalibrated', 'tooFewGames', 'emptyCohorts', 'note'],
    ),
    InferenceBasis: obj(
      {
        calibration: { type: 'string', enum: ['built_in', 'measured', 'uncalibrated'] },
        calibrationNote: str,
        shotModel: obj({ name: nullable(str), basis: { type: 'string', enum: ['shooter_adjusted', 'league_average', 'unknown'] } }),
      },
      undefined,
      { description: 'What the constant-sigma intervals and expected points rest on (ADR-0019 Amendment B, ADR-0024 Amendment A).' },
    ),
    QueryResult: obj(
      {
        ast: ref('QueryAST'),
        subject: ref('PlayerMeta'),
        team: ref('TeamMeta'),
        cohortA: ref('CohortMetrics'),
        cohortB: ref('CohortMetrics'),
        deltas: obj({ netRtg: num, xNetRtg: num, offRtg: num, xOffRtg: num, defRtg: num, xDefRtg: num, pace: num, tsPct: num, efgPct: num, threeFreq: num, rimFreq: num, customMetrics: { type: 'object', additionalProperties: num } }),
        deltaHalos: obj(Object.fromEntries(DELTA_METRIC_IDS.map((m) => [m, ref('DeltaInference')]))),
        inference: ref('InferenceSummary'),
        inferenceBasis: ref('InferenceBasis'),
        reliability: reliabilityEnum,
        metricScopes: obj(Object.fromEntries(DELTA_METRIC_IDS.map((m) => [m, scopeEnum]))),
        balance: looseObject('Context-balance diagnostics (covariates, flagged, imbalanced).'),
        rawTotals: obj({
          cohortA: obj({ off: ref('RawTeamTotals'), def: ref('RawTeamTotals') }),
          cohortB: obj({ off: ref('RawTeamTotals'), def: ref('RawTeamTotals') }),
        }),
        warnings: arr(str),
        deltaCourt: looseObject('Delta Court zone data.'),
        fingerprint: looseObject('Outlier fingerprint (optional).'),
        lowSampleWarning: bool,
        dateRange: obj({ start: nullable(str), end: nullable(str) }),
        gamesCount: num,
        queryTimeMs: num,
        sqlPreview: obj({ cohortAWhere: str, cohortBWhere: str }),
        footnote: str,
      },
      ['ast', 'subject', 'team', 'cohortA', 'cohortB', 'deltas', 'deltaHalos', 'inference', 'inferenceBasis', 'reliability', 'metricScopes', 'balance', 'rawTotals', 'warnings', 'deltaCourt', 'lowSampleWarning', 'dateRange', 'gamesCount', 'queryTimeMs', 'footnote'],
    ),
    ChemistryGraphData: obj(
      {
        team: ref('TeamMeta'), subjectPlayerId: str, teamBaselineNetRtg: num, teamBaselineOffRtg: num, teamBaselineDefRtg: num,
        nodes: arr(
          obj(
            {
              playerId: str, name: str, shortName: str, position: str, jersey: num,
              role: { type: 'string', enum: ['subject', 'with', 'without', 'neutral'] },
              possessions: num, offRtg: nullable(num), defRtg: nullable(num), netRtg: nullable(num),
              shotShare: num, usageRipplePct: num, netRtgRipple: nullable(num),
            },
            ['playerId', 'name', 'role', 'possessions', 'offRtg', 'defRtg', 'netRtg', 'shotShare', 'netRtgRipple'],
          ),
        ),
        edges: arr(
          obj(
            {
              source: str, target: str, sharedPossessions: num, sharedDefPossessions: num,
              offRtg: nullable(num), defRtg: nullable(num), netRtg: nullable(num), netRtgDelta: nullable(num),
              netRtgDeltaSE: nullable(num), lowSample: bool, isSubjectEdge: bool, netRtgDeltaP: nullable(num),
              distinguishable: bool, exploratory: bool, uncalibrated: bool, seMethod: { const: 'constant_sigma' },
            },
            ['source', 'target', 'sharedPossessions', 'sharedDefPossessions', 'offRtg', 'defRtg', 'netRtg', 'netRtgDelta', 'netRtgDeltaSE', 'lowSample', 'isSubjectEdge'],
          ),
        ),
        inference: obj({ method: { const: 'benjamini-hochberg' }, fdrQ: num, familySize: int, discoveries: int, exploratory: { const: true }, note: str }),
        minEdgePossessions: num, queryTimeMs: num, footnote: str, inferenceBasis: ref('InferenceBasis'),
      },
      ['team', 'subjectPlayerId', 'teamBaselineNetRtg', 'teamBaselineOffRtg', 'teamBaselineDefRtg', 'nodes', 'edges', 'minEdgePossessions', 'queryTimeMs', 'footnote'],
    ),
    StintRibbonData: obj(
      {
        team: ref('TeamMeta'), subjectPlayerId: str, selectedGameId: nullable(str),
        availableGames: arr(ref('SeasonRibbonGame')),
        gameSegments: arr(
          obj(
            {
              stintId: str, gameId: str, gameDate: str, period: num, startSec: num, endSec: num, durationSec: num,
              possessions: num, defPossessions: num, pace: num, offRtg: num, defRtg: nullable(num), netRtg: nullable(num),
              scoreDiff: num, lineupIds: arr(str), matchesCohortA: bool, contextFlags: arr(str),
            },
          ),
        ),
        continuityBands: arr(obj({ playerId: str, shortName: str, position: str, spans: arr(obj({ startSec: num, endSec: num, matchesCohortA: bool })), totalSec: num })),
        seasonGames: arr(ref('SeasonRibbonGame')),
        queryTimeMs: num, footnote: str,
      },
      ['team', 'subjectPlayerId', 'selectedGameId', 'availableGames', 'gameSegments', 'continuityBands', 'seasonGames', 'queryTimeMs', 'footnote'],
    ),
    SeasonRibbonGame: obj(
      { gameId: str, gameDate: str, opponentAbbr: str, isPlayoffs: bool, possessions: num, pace: num, netRtg: num, cohortAPoss: num, cohortANetRtg: nullable(num) },
    ),
    MetaResponse: obj({
      dataSource: dataSourceEnum,
      sport: obj({ id: str, name: str, shortName: str, teamSize: num, periodLabel: str, surface: looseObject('Court geometry.'), zones: arr(looseObject('Shot zone.')), contextFlags: arr(looseObject('Context flag.')), metrics: arr(looseObject('Metric definition.')) }),
      teams: arr(ref('TeamMeta')),
      players: arr(ref('PlayerMeta')),
      presets: arr(obj({ id: str, label: str, description: str, nlQuery: str, ast: ref('QueryAST') })),
      dataset: obj({ stints: num, events: num, dateMin: str, dateMax: str }),
    }),
    HealthResponse: obj(
      {
        status: { type: 'string', enum: ['ok', 'degraded'] },
        dataset: obj({ source: dataSourceEnum }, ['source']),
        engine: str, duckdb: str, uptimeSec: num, llmCompilerEnabled: bool,
        cache: looseObject('Result cache counters (HEALTH_DETAIL=1 and ?detail=1).'),
        queries: looseObject('Governor counters (HEALTH_DETAIL=1 and ?detail=1).'),
        nlCache: looseObject('NL compile cache size.'),
      },
      ['status', 'dataset'],
      { description: 'Minimal body by default; the extra fields need HEALTH_DETAIL=1 and ?detail=1.' },
    ),
    NlCompileResponse: obj(
      {
        ast: nullable(ref('QueryAST')),
        state: { type: 'string', enum: ['clear', 'check_parse', 'needs_input'] },
        needs: nullable({ type: 'string', enum: ['needs_subject', 'ambiguous_player'] }),
        matchedTokens: arr(str), warnings: arr(str),
        mode: { type: 'string', enum: ['deterministic', 'llm'] },
        words: arr(obj({ text: str, status: { type: 'string', enum: ['matched', 'glue', 'unmatched'] }, role: str }, ['text', 'status'])),
        unmatched: arr(str),
        suggestions: arr(obj({ kind: { type: 'string', enum: ['ambiguous_alias', 'possible_typo'] }, text: str, candidates: arr(obj({ playerId: str, name: str, shortName: str, teamId: str })) })),
        defaultsUsed: arr(str), assumptions: arr(str), compileTimeMs: num,
      },
      ['ast', 'state', 'needs', 'matchedTokens', 'warnings', 'mode', 'words', 'unmatched', 'suggestions', 'defaultsUsed', 'assumptions', 'compileTimeMs'],
    ),
  };
}

const errorRef = (description: string, headers?: Json): Json => ({
  description,
  ...(headers ? { headers } : {}),
  content: { 'application/json': { schema: ref('ErrorResponse') } },
});

const requestIdHeader: Json = {
  description: 'Correlation id (a sane caller-supplied `x-request-id` is echoed, otherwise a UUID is minted).',
  schema: str,
};
const retryAfterHeader: Json = { description: 'Seconds to wait before retrying.', schema: int };

export interface OpenApiOptions {
  version?: string;
  /** `/metrics` is only a route (and only documented) when METRICS_ENABLED=1. */
  metricsEnabled?: boolean;
}

export function buildOpenApiDocument(options: OpenApiOptions = {}): Json {
  const schemas: Record<string, Json> = { ...resultSchemas() };
  fromZod('QueryAST', QueryASTSchema, schemas);
  fromZod('NlRequest', NlRequestSchema, schemas);
  fromZod('PlayerMeta', PlayerMetaSchema, schemas);
  fromZod('TeamMeta', TeamMetaSchema, schemas);

  const ok = (schemaName: string, description: string): Json => ({
    description,
    headers: { 'x-request-id': requestIdHeader },
    content: { 'application/json': { schema: ref(schemaName) } },
  });
  const failures = (...codes: number[]): Json =>
    Object.fromEntries(codes.map((c) => [String(c), { $ref: `#/components/responses/Error${c}` }]));
  const astParam: Json = {
    name: 'ast', in: 'query', required: true,
    description: 'base64url-encoded QueryAST JSON (ADR-0008). Repeated or bracketed parameters are a 400.',
    schema: str,
  };
  const gameIdParam: Json = { name: 'gameId', in: 'query', required: false, description: 'Ribbons only: game to select; unknown ids resolve to the default selection.', schema: str };
  const astBody = (required = true): Json => ({ required, content: { 'application/json': { schema: ref('QueryAST') } } });
  const common = [400, 413, 429, 500, 503, 504];

  const paths: Record<string, Json> = {
    '/api/health': {
      get: {
        operationId: 'getHealth', summary: 'Liveness and dataset source (exempt from rate limiting)',
        parameters: [{ name: 'detail', in: 'query', required: false, schema: { const: '1' }, description: 'Needs HEALTH_DETAIL=1 on the server.' }],
        responses: { '200': ok('HealthResponse', 'DuckDB is reachable'), '503': { ...ok('HealthResponse', 'DuckDB is unreachable (status `degraded`)') }, ...failures(500) },
      },
    },
    '/api/meta': {
      get: {
        operationId: 'getMeta', summary: 'Sport plugin metadata, roster, presets and dataset stats',
        parameters: [{ name: 'sport', in: 'query', required: false, schema: { type: 'string', maxLength: 32 } }],
        responses: { '200': ok('MetaResponse', 'Metadata'), ...failures(400, 429, 500) },
      },
    },
    '/api/nl-to-ast': {
      get: {
        operationId: 'compileNlGet', summary: 'Compile natural language to a QueryAST (strict rate limit)',
        parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 300 } }, { name: 'sport', in: 'query', required: false, schema: { type: 'string', maxLength: 32 } }],
        responses: { '200': ok('NlCompileResponse', 'Parse result; `ast` is null when `state` is `needs_input`'), ...failures(400, 429, 500) },
      },
      post: {
        operationId: 'compileNlPost', summary: 'Compile natural language to a QueryAST (strict rate limit)',
        requestBody: { required: true, content: { 'application/json': { schema: ref('NlRequest') } } },
        responses: { '200': ok('NlCompileResponse', 'Parse result'), ...failures(400, 413, 429, 500) },
      },
    },
    '/api/query': {
      get: { operationId: 'queryGet', summary: 'WOWY split result', parameters: [astParam], responses: { '200': ok('QueryResult', 'Result with delta intervals'), ...failures(...common) } },
      post: { operationId: 'queryPost', summary: 'WOWY split result', requestBody: astBody(), responses: { '200': ok('QueryResult', 'Result with delta intervals'), ...failures(...common) } },
    },
    '/api/chemistry': {
      get: { operationId: 'chemistryGet', summary: 'Chemistry graph', parameters: [astParam], responses: { '200': ok('ChemistryGraphData', 'Nodes and pair edges'), ...failures(...common) } },
      post: { operationId: 'chemistryPost', summary: 'Chemistry graph', requestBody: astBody(), responses: { '200': ok('ChemistryGraphData', 'Nodes and pair edges'), ...failures(...common) } },
    },
    '/api/ribbons': {
      get: { operationId: 'ribbonsGet', summary: 'Stint ribbons', parameters: [astParam, gameIdParam], responses: { '200': ok('StintRibbonData', 'Segments and continuity bands'), ...failures(...common) } },
      post: {
        operationId: 'ribbonsPost', summary: 'Stint ribbons',
        requestBody: { required: true, content: { 'application/json': { schema: { oneOf: [ref('QueryAST'), obj({ ast: ref('QueryAST'), gameId: str }, ['ast'])] } } } },
        responses: { '200': ok('StintRibbonData', 'Segments and continuity bands'), ...failures(...common) },
      },
    },
    '/api/openapi.json': {
      get: {
        operationId: 'getOpenApi', summary: 'This document (cacheable; ETag / If-None-Match supported)',
        responses: { '200': { description: 'OpenAPI 3.1 document', headers: { 'x-request-id': requestIdHeader, etag: { schema: str } }, content: { 'application/json': { schema: { type: 'object' } } } }, '304': { description: 'Not modified' }, ...failures(429, 500) },
      },
    },
  };

  const exportResponses: Json = {
    '200': {
      description:
        'One rectangular table. CSV: header + rows (CRLF, RFC 4180); empty cell = no data. JSON: `{kind, ast, dataSource, warnings, footnote, extra, columns, rows[]}`. Parquet: the same typed columns. A `warnings` column repeats result-level warnings on every row (joined with " | "), and a `dataSource` column names the provenance.',
      headers: { 'x-request-id': requestIdHeader, 'content-disposition': { schema: str }, 'x-export-rows': { schema: int } },
      content: { 'text/csv': { schema: str }, 'application/json': { schema: ref('ExportJson') }, 'application/vnd.apache.parquet': { schema: { type: 'string', format: 'binary' } } },
    },
    ...failures(...common),
  };
  const selectorParams: Json[] = [
    { name: 'kind', in: 'query', required: true, schema: { type: 'string', enum: [...EXPORT_KINDS] } },
    { name: 'format', in: 'query', required: false, schema: { type: 'string', enum: [...EXPORT_FORMATS], default: 'csv' } },
  ];
  paths['/api/export'] = {
    get: { operationId: 'exportGet', summary: 'Export a result as CSV, JSON or Parquet (strict rate limit, row cap EXPORT_MAX_ROWS)', parameters: [...selectorParams, astParam, gameIdParam], responses: exportResponses },
    post: {
      operationId: 'exportPost', summary: 'Export a result as CSV, JSON or Parquet (strict rate limit, row cap EXPORT_MAX_ROWS)', parameters: selectorParams,
      requestBody: { required: true, content: { 'application/json': { schema: { oneOf: [ref('QueryAST'), obj({ ast: ref('QueryAST'), gameId: str }, ['ast'])] } } } },
      responses: exportResponses,
    },
  };
  schemas['ExportJson'] = obj(
    {
      kind: { type: 'string', enum: [...EXPORT_KINDS] }, ast: ref('QueryAST'), dataSource: dataSourceEnum, warnings: arr(str), footnote: str,
      extra: { type: 'object' }, columns: arr(obj({ name: str, type: { type: 'string', enum: ['text', 'double', 'bigint', 'boolean'] } })),
      rows: arr({ type: 'object' }),
    },
  );
  if (options.metricsEnabled) {
    paths['/metrics'] = {
      get: {
        operationId: 'getMetrics', summary: 'Prometheus exposition (METRICS_ENABLED=1; Bearer METRICS_TOKEN when set)',
        security: [{ metricsBearer: [] }, {}],
        responses: { '200': { description: 'Prometheus text format 0.0.4', content: { 'text/plain': { schema: str } } }, '401': errorRef('Missing or wrong bearer token') },
      },
    };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Fulcrum API', version: options.version ?? '0.1.0',
      description: 'Stateless WOWY / chemistry / ribbons analytics. Every A-B delta carries an interval, a BH flag and a noData flag (ADR-0019).',
    },
    paths,
    components: {
      schemas,
      securitySchemes: { metricsBearer: { type: 'http', scheme: 'bearer' } },
      responses: {
        Error400: errorRef('Invalid input (bad AST, unknown player or sport, malformed body); `issues` is bounded.', { 'x-request-id': requestIdHeader }),
        Error413: errorRef('Body or export too large.', { 'x-request-id': requestIdHeader }),
        Error429: errorRef('Rate limited.', { 'x-request-id': requestIdHeader, 'retry-after': retryAfterHeader }),
        Error500: errorRef('Unexpected server fault; generic message plus `requestId`.', { 'x-request-id': requestIdHeader }),
        Error503: errorRef('Governor queue full or waited too long.', { 'x-request-id': requestIdHeader, 'retry-after': retryAfterHeader }),
        Error504: errorRef('Query exceeded its deadline.', { 'x-request-id': requestIdHeader }),
      },
    },
  };
}

/** Serialised once at boot; `etag` is a content hash for conditional GETs. */
export function renderOpenApi(options: OpenApiOptions = {}): { body: string; etag: string } {
  const body = JSON.stringify(buildOpenApiDocument(options));
  return { body, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"` };
}
