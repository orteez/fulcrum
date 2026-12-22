# HTTP API

Decisions: [ADR-0012](adr/0012-stateless-fastify-api-contract.md), [ADR-0015](adr/0015-api-error-semantics-and-edge-hardening.md), [ADR-0027](adr/0027-public-api-contract-export-and-observability.md). Limits and environment variables: [OPERATIONS.md](OPERATIONS.md).

The machine-readable contract is `GET /api/openapi.json` (OpenAPI 3.1; request schemas are generated from the Zod schemas, result schemas are validated against real responses in CI). Every response carries `x-request-id`; `429`/`503` carry `Retry-After`.

| Endpoint | Methods | Input | Notes |
| --- | --- | --- | --- |
| `/api/health` | GET | `?detail=1` (needs `HEALTH_DETAIL=1`) | Exempt from rate limiting; `503` when DuckDB is unreachable |
| `/api/meta` | GET | `?sport=` | Roster, presets, sport plugin |
| `/api/nl-to-ast` | GET, POST | `?q=` / `{query, sport}` | Strict rate-limit bucket; deterministic fallback when no LLM is configured |
| `/api/query`, `/api/chemistry` | GET, POST | `?ast=` / `QueryAST` | Cached, governed |
| `/api/ribbons` | GET, POST | `?ast=&gameId=` / `QueryAST` or `{ast, gameId}` | Cached, governed |
| `/api/export` | GET, POST | `?kind=query\|chemistry\|ribbons&format=csv\|json\|parquet` plus the inputs above | Strict rate-limit bucket, `EXPORT_MAX_ROWS` cap (`413`), `Content-Disposition: attachment` |
| `/api/openapi.json` | GET | - | Cacheable (`ETag`), rate-limited like other routes |
| `/metrics` | GET | - | Only with `METRICS_ENABLED=1`; `Authorization: Bearer $METRICS_TOKEN` when set |

**Export layout.** One rectangular table per export. `query` has one row per delta metric with `metric, scope, cohortA, cohortB, delta, se, ci95Low, ci95High, z, p, pAdj, distinguishable, noData, seMethod, df, ..., warnings`; `chemistry` has one row per pair edge with the same interval columns; `ribbons` has one row per stint segment. A cohort or delta with no data is an **empty cell** (null in JSON/Parquet) with `noData=true` and `distinguishable=false`, never `0`. Result warnings repeat in the `warnings` column (joined with ` | `) and in the JSON `warnings` array.
