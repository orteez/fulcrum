import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Oracle independence guard (AGENTS.md Testing 8, ADR-0002/0019). The reference oracle and its textbook
 * cross-check (`oracle-helpers.ts`) are only evidence if they share NO code with what they audit. This is an
 * import-graph test in the style of `sport-boundary.test.ts`: it fails when either file starts importing the SQL
 * compiler, a runner module, DuckDB, the cohort SQL builder, or any runtime value from the metric layer.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_SRC = path.resolve(here, '..');

const strip = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

interface ImportRef {
  source: string;
  typeOnly: boolean;
  names: string[];
}

function importsOf(file: string): ImportRef[] {
  const code = strip(fs.readFileSync(file, 'utf8'));
  const refs: ImportRef[] = [];
  const re = /\b(?:import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m[3]) {
      const clause = m[2] ?? '';
      const names = clause
        .replace(/[{}]/g, ' ')
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean);
      // `import { type A, type B }` is type-only per name; `import type { A }` is type-only wholesale.
      const allInlineTypes = names.length > 0 && names.every((n) => n.startsWith('type '));
      refs.push({ source: m[3], typeOnly: Boolean(m[1]) || allInlineTypes, names: names.map((n) => n.replace(/^type\s+/, '')) });
    } else {
      refs.push({ source: (m[4] ?? m[5] ?? m[6])!, typeOnly: false, names: [] });
    }
  }
  return refs;
}

const FORBIDDEN_SOURCE = [
  /sql-compiler/,
  /cohort-sql/,
  /(^|\/)runner(\/|$)/,
  /query-runner/,
  /governor/,
  /result-cache/,
  /random-ast/, // the generator of the inputs is not the oracle
  /duckdb/i,
];
/** Metric-layer runtime exports the oracle must never call (a type import is fine). */
const FORBIDDEN_NAMES = ['buildCohortMetrics', 'computeDeltaInference', 'computeDeltaCourtData', 'ratingPer100', 'paceFromTotals', 'compileFilterNodeToSql', 'compileQueryAstToSql'];

describe('oracle independence (import-graph guard)', () => {
  const targets = [
    { label: 'reference-oracle.ts', file: path.join(ENGINE_SRC, 'reference-oracle.ts'), allowed: [/^@fulcrum\/core$/] },
    { label: 'oracle-helpers.ts', file: path.join(ENGINE_SRC, '__tests__', 'oracle-helpers.ts'), allowed: [/^vitest$/, /^@fulcrum\/core$/, /^\.\.\/reference-oracle\.js$/] },
  ];

  for (const t of targets) {
    describe(t.label, () => {
      const refs = importsOf(t.file);

      it('is found and has imports to police', () => {
        expect(refs.length).toBeGreaterThan(0);
      });

      it('imports only from its allowlist', () => {
        for (const r of refs) {
          expect(t.allowed.some((a) => a.test(r.source)), `${t.label} imports '${r.source}'`).toBe(true);
        }
      });

      it('imports nothing from the SQL compiler, runner modules, DuckDB or the cohort SQL builder', () => {
        for (const r of refs) {
          for (const bad of FORBIDDEN_SOURCE) expect(r.source, `${t.label} imports '${r.source}'`).not.toMatch(bad);
        }
      });

      it('takes only TYPES from @fulcrum/core (no runtime value, so no shared metric layer)', () => {
        for (const r of refs.filter((x) => x.source === '@fulcrum/core')) {
          expect(r.typeOnly, `${t.label} imports runtime values {${r.names.join(', ')}} from @fulcrum/core`).toBe(true);
        }
      });

      it('never references the metric layer or SQL compilers by name', () => {
        const code = strip(fs.readFileSync(t.file, 'utf8'));
        for (const name of FORBIDDEN_NAMES) expect(code, `${t.label} references ${name}`).not.toContain(name);
      });
    });
  }

  it('the guard itself detects violations (self-test on synthetic sources)', () => {
    const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oracle-guard-')), 'x.ts');
    try {
      fs.writeFileSync(tmp, "import { buildCohortMetrics } from '@fulcrum/core';\nimport { compileQueryAstToSql } from './sql-compiler.js';\nimport type { Stint } from '@fulcrum/core';\n");
      const refs = importsOf(tmp);
      expect(refs.map((r) => [r.source, r.typeOnly])).toEqual([
        ['@fulcrum/core', false],
        ['./sql-compiler.js', false],
        ['@fulcrum/core', true],
      ]);
      expect(FORBIDDEN_SOURCE.some((re) => re.test('./sql-compiler.js'))).toBe(true);
    } finally {
      fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
    }
  });
});
