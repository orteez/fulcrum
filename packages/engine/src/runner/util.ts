/** Coercion helpers for DuckDB row objects (BIGINT -> number, NULL -> 0 / ''). */

export function num(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'bigint') return Number(v);
  const parsed = Number(v ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v : String(v ?? '');
}

export function sqlEscape(value: string): string {
  return value.replace(/'/g, "''");
}

/** DuckDB LIST columns arrive as arrays or `{ items: [...] }` depending on the reader path. */
export function parseStringList(val: unknown): string[] {
  return Array.isArray(val)
    ? val.map(str)
    : val && typeof val === 'object' && 'items' in val
      ? ((val as { items: unknown[] }).items ?? []).map(str)
      : [];
}
