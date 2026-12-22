import { createHash } from 'node:crypto';
import type { GeneratedDataset } from './generator.js';

/**
 * Canonical content digest of a generated dataset (ADR-0010). Row order is fixed by sorting on the primary key,
 * object keys are sorted, integers print as-is and every other number is rounded to 1e-9 (so a harmless
 * last-bit libm difference between platforms does not flip the hash, while any real change to the generator,
 * the RNG call order or the out-of-sample expected values does).
 *
 * Why it exists: manifest checksums prove a file matches ITS OWN manifest, and oracle parity proves SQL matches the
 * reference over WHATEVER was generated; neither notices the generator silently producing different numbers
 * (e.g. `XPTS_FOLDS` 12 -> 3 changed every `expected_value` and passed every other check).
 */
export function canonicalValue(v: unknown): string {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(9);
  if (Array.isArray(v)) return `[${v.map(canonicalValue).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${k}:${canonicalValue(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export function datasetContentDigest(data: GeneratedDataset): string {
  const h = createHash('sha256');
  const feed = (tag: string, rows: ReadonlyArray<object>, key: string) => {
    const sorted = [...rows].sort((a, b) => {
      const x = String((a as Record<string, unknown>)[key]);
      const y = String((b as Record<string, unknown>)[key]);
      return x < y ? -1 : x > y ? 1 : 0;
    });
    h.update(`${tag}:${sorted.length}\n`);
    for (const r of sorted) h.update(`${canonicalValue(r)}\n`);
  };
  feed('stints', data.stints, 'stint_id');
  feed('events', data.events, 'event_id');
  return h.digest('hex');
}

/** Games / seed of the canonical dataset every environment boots with (`generateNbaDataset()` defaults). */
export const GOLDEN_DATASET = { games: 168, seed: 20260421 } as const;
/**
 * Golden digest of `generateNbaDataset(GOLDEN_DATASET)` at `GENERATOR_VERSION` below. To change it INTENTIONALLY
 * (new generator feature, RNG order, `XPTS_FOLDS`, roster edit): bump `GENERATOR_VERSION` in `dataset.ts`, run
 * `pnpm vitest run packages/engine/src/__tests__/dataset-golden.test.ts` (its failure message prints the new
 * digest), then update `GOLDEN_DATASET_DIGEST` and `GOLDEN_DATASET_GENERATOR_VERSION` together and say why in
 * the commit (ADR-0010). The unit test and the `pnpm eval` "Dataset Content Golden" gate pin the pair.
 */
export const GOLDEN_DATASET_DIGEST = '2d6519cac842abb25a1982b47e7cc20cde2b705252e708e3d3c95b8bae65826f';
export const GOLDEN_DATASET_GENERATOR_VERSION = '1.2.0';
