import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Zero-dependency Prometheus text-format writer (exposition format 0.0.4). We only need counters, gauges
 * and one histogram, and owning the ~100 lines keeps label cardinality under one roof: every label value
 * here comes from a closed set (matched route allow-list, method allow-list, status class), never from
 * request text (AGENTS rule 13). `prom-client` would add a dependency tree and default collectors we do
 * not want to expose.
 */

export const METRICS_ROUTE = '/metrics';
export const UNMATCHED_ROUTE = 'unmatched';
/** Routes that are not part of the API surface (static SPA assets, SPA fallback) share ONE label value. */
export const STATIC_ROUTE = 'static';

export const LATENCY_BUCKETS_SEC = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

const KNOWN_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function labelString(labels: Readonly<Record<string, string>>): string {
  const parts = Object.entries(labels).map(([k, v]) => `${k}="${escapeLabelValue(v)}"`);
  return parts.length > 0 ? `{${parts.join(',')}}` : '';
}

function fmt(n: number): string {
  if (Number.isNaN(n)) return 'NaN';
  if (!Number.isFinite(n)) return n > 0 ? '+Inf' : '-Inf';
  return String(n);
}

/** State read at scrape time from the live runner / process (counters the engine already keeps). */
export interface MetricsSnapshot {
  governor: { active: number; queued: number; timeouts: number; rejected: number; aborted: number; maxConcurrent: number; maxQueued: number };
  cache: { hits: number; misses: number; size: number; maxSize: number; bytes: number; maxBytes: number; evictions?: number };
  dataset: { source: string; generatorVersion: string; schemaVersion: string };
  rssBytes: number;
  uptimeSec: number;
}

interface Hist {
  buckets: number[];
  sum: number;
  count: number;
}

export class MetricsRegistry {
  private readonly requests = new Map<string, number>();
  private readonly latency = new Map<string, Hist>();
  private readonly rateLimited = new Map<string, number>();

  /** `knownRoutes` is read lazily: routes are registered after the registry is created. */
  constructor(private readonly knownRoutes: () => ReadonlySet<string>) {}

  /** Maps a request's matched route (`req.routeOptions.url`, undefined when nothing matched) to a bounded label. */
  routeLabel(matched: string | undefined): string {
    if (matched === undefined) return UNMATCHED_ROUTE;
    return this.knownRoutes().has(matched) ? matched : STATIC_ROUTE;
  }

  observeRequest(matchedRoute: string | undefined, method: string, statusCode: number, seconds: number): void {
    const route = this.routeLabel(matchedRoute);
    const m = KNOWN_METHODS.has(method) ? method : 'other';
    const statusClass = `${Math.min(5, Math.max(1, Math.floor(statusCode / 100)))}xx`;
    bump(this.requests, JSON.stringify([route, m, statusClass]));
    const hk = JSON.stringify([route, m]);
    let h = this.latency.get(hk);
    if (!h) {
      h = { buckets: LATENCY_BUCKETS_SEC.map(() => 0), sum: 0, count: 0 };
      this.latency.set(hk, h);
    }
    LATENCY_BUCKETS_SEC.forEach((le, i) => {
      if (seconds <= le) h.buckets[i] = (h.buckets[i] ?? 0) + 1;
    });
    h.sum += seconds;
    h.count += 1;
    if (statusCode === 429) bump(this.rateLimited, JSON.stringify([route]));
  }

  render(s: MetricsSnapshot): string {
    const out: string[] = [];
    const meta = (name: string, type: string, help: string) => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    };
    const sample = (name: string, labels: Record<string, string>, v: number) =>
      out.push(`${name}${labelString(labels)} ${fmt(v)}`);

    meta('fulcrum_http_requests_total', 'counter', 'HTTP responses by matched route, method and status class.');
    for (const [k, v] of [...this.requests].sort()) {
      const [route, method, statusClass] = JSON.parse(k) as [string, string, string];
      sample('fulcrum_http_requests_total', { route, method, status_class: statusClass }, v);
    }

    meta('fulcrum_http_request_duration_seconds', 'histogram', 'HTTP response latency by matched route and method.');
    for (const [k, h] of [...this.latency].sort()) {
      const [route, method] = JSON.parse(k) as [string, string];
      LATENCY_BUCKETS_SEC.forEach((le, i) =>
        sample('fulcrum_http_request_duration_seconds_bucket', { route, method, le: String(le) }, h.buckets[i] ?? 0),
      );
      sample('fulcrum_http_request_duration_seconds_bucket', { route, method, le: '+Inf' }, h.count);
      sample('fulcrum_http_request_duration_seconds_sum', { route, method }, h.sum);
      sample('fulcrum_http_request_duration_seconds_count', { route, method }, h.count);
    }

    meta('fulcrum_rate_limit_rejections_total', 'counter', 'Requests rejected with 429 by the rate limiter, by matched route.');
    for (const [k, v] of [...this.rateLimited].sort()) {
      const [route] = JSON.parse(k) as [string];
      sample('fulcrum_rate_limit_rejections_total', { route }, v);
    }

    const g = s.governor;
    meta('fulcrum_governor_in_flight', 'gauge', 'Queries currently holding a governor slot.');
    sample('fulcrum_governor_in_flight', {}, g.active);
    meta('fulcrum_governor_queued', 'gauge', 'Queries waiting for a governor slot.');
    sample('fulcrum_governor_queued', {}, g.queued);
    meta('fulcrum_governor_max_concurrent', 'gauge', 'Configured concurrent query slots.');
    sample('fulcrum_governor_max_concurrent', {}, g.maxConcurrent);
    meta('fulcrum_governor_max_queued', 'gauge', 'Configured queue capacity.');
    sample('fulcrum_governor_max_queued', {}, g.maxQueued);
    meta('fulcrum_governor_shed_total', 'counter', 'Queries shed with 503 (queue full or waited too long).');
    sample('fulcrum_governor_shed_total', {}, g.rejected);
    meta('fulcrum_governor_timeouts_total', 'counter', 'Queries that exceeded the deadline (504).');
    sample('fulcrum_governor_timeouts_total', {}, g.timeouts);
    meta('fulcrum_governor_aborted_total', 'counter', 'Queries cancelled by a disconnecting client.');
    sample('fulcrum_governor_aborted_total', {}, g.aborted);

    const c = s.cache;
    meta('fulcrum_cache_hits_total', 'counter', 'Result cache hits (including joins of an in-flight request).');
    sample('fulcrum_cache_hits_total', {}, c.hits);
    meta('fulcrum_cache_misses_total', 'counter', 'Result cache misses (DuckDB work executed).');
    sample('fulcrum_cache_misses_total', {}, c.misses);
    meta('fulcrum_cache_entries', 'gauge', 'Completed entries held by the result cache.');
    sample('fulcrum_cache_entries', {}, c.size);
    meta('fulcrum_cache_max_entries', 'gauge', 'Configured result cache capacity (0 = disabled).');
    sample('fulcrum_cache_max_entries', {}, c.maxSize);
    meta('fulcrum_cache_bytes', 'gauge', 'Approximate bytes held by the result cache.');
    sample('fulcrum_cache_bytes', {}, c.bytes);
    meta('fulcrum_cache_max_bytes', 'gauge', 'Configured result cache byte budget.');
    sample('fulcrum_cache_max_bytes', {}, c.maxBytes);
    if (typeof c.evictions === 'number') {
      meta('fulcrum_cache_evictions_total', 'counter', 'Result cache evictions.');
      sample('fulcrum_cache_evictions_total', {}, c.evictions);
    }

    meta('fulcrum_dataset_info', 'gauge', 'Loaded dataset identity (value is always 1).');
    sample(
      'fulcrum_dataset_info',
      { source: s.dataset.source, generator_version: s.dataset.generatorVersion, schema_version: s.dataset.schemaVersion },
      1,
    );
    meta('process_resident_memory_bytes', 'gauge', 'Resident set size of the API process.');
    sample('process_resident_memory_bytes', {}, s.rssBytes);
    meta('fulcrum_uptime_seconds', 'gauge', 'Seconds since the server booted.');
    sample('fulcrum_uptime_seconds', {}, s.uptimeSec);
    return `${out.join('\n')}\n`;
  }
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** Constant-time `Authorization: Bearer <token>` check (digests are compared, so lengths never leak). */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  if (!m) return false;
  const a = createHash('sha256').update(m[1] as string).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b);
}

export interface ParsedSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/** Minimal exposition-format parser (tests and the eval gate): throws on any malformed line. */
export function parseExposition(text: string): ParsedSample[] {
  const samples: ParsedSample[] = [];
  const re = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(?:[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\.)*"(?:,|(?=\})))*\})? (-?[0-9.eE+-]+|NaN|\+Inf|-Inf)$/;
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const m = re.exec(line);
    if (!m) throw new Error(`Malformed exposition line: ${line}`);
    const labels: Record<string, string> = {};
    for (const lm of (m[2] ?? '').matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\\n]|\\.)*)"/g)) {
      labels[lm[1] as string] = (lm[2] as string).replace(/\\(.)/g, (_, ch: string) => (ch === 'n' ? '\n' : ch));
    }
    const raw = m[3] as string;
    samples.push({ name: m[1] as string, labels, value: raw === '+Inf' ? Infinity : raw === '-Inf' ? -Infinity : Number(raw) });
  }
  return samples;
}
