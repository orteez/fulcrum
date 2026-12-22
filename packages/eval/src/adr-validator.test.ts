import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { extractPathReferences, validateAdrs } from './adr-validator.js';

const tmpRoots: string[] = [];

afterEach(() => {
  for (const d of tmpRoots.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function adrBody(extra: string): string {
  return [
    '# ADR-0001: Test',
    '',
    '- **Status:** Accepted',
    '- **Date:** 2026-12-21',
    '- **Areas:** engine',
    '',
    '## Context',
    'c',
    '## Decision',
    extra,
    '## Consequences',
    'c',
    '## Measurables & Verification',
    'm',
    '',
  ].join('\n');
}

/** A critical-area map with one `engine` area listing `ids`. */
function areaMap(...ids: string[]): string {
  const links = ids.map((id) => `[ADR-${id}](adr/${id}-x.md)`).join(', ');
  return `# Architecture\n\n### Engine (\`engine\`)\n\n- **ADRs:** ${links}\n`;
}

/** Builds a minimal repo: one valid ADR containing `decisionText`, plus the listed files/dirs. */
function makeRepo(decisionText: string, files: string[] = [], dirs: string[] = []): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adr-paths-'));
  tmpRoots.push(root);
  const adrDir = path.join(root, 'docs', 'adr');
  fs.mkdirSync(adrDir, { recursive: true });
  fs.writeFileSync(path.join(adrDir, '0000-template.md'), '# template\n');
  fs.writeFileSync(path.join(adrDir, '0001-test.md'), adrBody(decisionText));
  fs.writeFileSync(path.join(adrDir, 'INDEX.md'), '| [0001](./0001-test.md) | Test | Accepted |\n');
  fs.writeFileSync(path.join(root, 'docs', 'ARCHITECTURE.md'), areaMap('0001'));
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), '');
  }
  for (const d of dirs) fs.mkdirSync(path.join(root, d), { recursive: true });
  return root;
}

describe('extractPathReferences', () => {
  it('finds concrete backticked packages/ and apps/ paths with their line numbers', () => {
    const refs = extractPathReferences(
      ['intro', 'See `packages/api/src/app.ts` and `apps/web/src/` here.', '`packages/core`'].join('\n'),
    );
    expect(refs).toEqual([
      { path: 'packages/api/src/app.ts', line: 2 },
      { path: 'apps/web/src/', line: 2 },
      { path: 'packages/core', line: 3 },
    ]);
  });

  it('normalizes #anchors, :line suffixes and trailing punctuation', () => {
    const refs = extractPathReferences('`packages/a/b.ts:42` `packages/a/c.ts#L10` `packages/a/d.ts.`');
    expect(refs.map((r) => r.path)).toEqual(['packages/a/b.ts', 'packages/a/c.ts', 'packages/a/d.ts']);
  });

  it('skips globs, placeholders, commands, bare filenames and non-backticked text', () => {
    const md = [
      '`packages/*` `apps/*` `packages/*/src/**/*.test.ts` `packages/{api,web}/src`',
      '`apps/<name>/src` `packages/NNNN/x.ts` `packages/foo/...` `packages/x?`',
      '`grep -rn "d3.select" apps/web/src` `app.ts` `src/packages/foo.ts`',
      'plain text packages/api/src/app.ts is not backticked',
    ].join('\n');
    expect(extractPathReferences(md)).toEqual([]);
  });

  it('skips a path on a line that says it was removed, deleted or renamed', () => {
    const md = [
      'The file `packages/engine/src/old.ts` was removed in ADR-0017.',
      'Deleted: `packages/engine/src/gone.ts`',
      'Renamed `apps/web/src/Old.tsx` to `apps/web/src/New.tsx`.',
      'Still live: `packages/engine/src/new.ts`',
    ].join('\n');
    expect(extractPathReferences(md)).toEqual([{ path: 'packages/engine/src/new.ts', line: 4 }]);
  });
});

describe('validateAdrs path check', () => {
  it('passes when every referenced file and directory exists', () => {
    const root = makeRepo(
      'Uses `packages/api/src/app.ts` and `apps/web/src/lib/`.',
      ['packages/api/src/app.ts'],
      ['apps/web/src/lib'],
    );
    const res = validateAdrs(root);
    expect(res.errors).toEqual([]);
    expect(res.passed).toBe(true);
    expect(res.pathsChecked).toBe(2);
  });

  it('flags a missing path with file, line and the path itself', () => {
    const root = makeRepo('Uses `packages/api/src/missing.ts`.', ['packages/api/src/app.ts']);
    const res = validateAdrs(root);
    expect(res.passed).toBe(false);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toMatch(/^0001-test\.md:10: references missing path `packages\/api\/src\/missing\.ts`/);
  });

  it('does not flag globs, placeholders or paths listed as removed', () => {
    const root = makeRepo(
      [
        'Globs `packages/*/src/**/*.test.ts` and `apps/<app>/src` are patterns.',
        'The helper `packages/engine/src/legacy.ts` was deleted.',
      ].join('\n'),
    );
    const res = validateAdrs(root);
    expect(res.errors).toEqual([]);
    expect(res.passed).toBe(true);
    expect(res.pathsChecked).toBe(0);
  });

  it('also checks paths mentioned in INDEX.md', () => {
    const root = makeRepo('ok');
    fs.appendFileSync(path.join(root, 'docs', 'adr', 'INDEX.md'), 'See `packages/core/src/nope.ts`.\n');
    const res = validateAdrs(root);
    expect(res.passed).toBe(false);
    expect(res.errors.some((e) => e.startsWith('INDEX.md:2:') && e.includes('packages/core/src/nope.ts'))).toBe(true);
  });
});

describe('validateAdrs guide-doc path check (root guides and docs/)', () => {
  it.each(['AGENTS.md', 'apps/web/AGENTS.md', 'packages/api/AGENTS.md', 'README.md', 'GEMINI.md', 'CLAUDE.md', 'CONTRIBUTING.md', 'SECURITY.md', 'docs/API.md', '.github/copilot-instructions.md'])('flags a dead path in %s with file and line', (rel) => {
    const root = makeRepo('ok', ['packages/api/src/app.ts']);
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), 'intro\nSee `packages/api/src/app.ts` and `packages/core/src/stats/simulations.ts`.\n');
    const res = validateAdrs(root);
    expect(res.passed).toBe(false);
    expect(res.errors).toEqual([expect.stringMatching(new RegExp(`^${rel.replace(/[./]/g, '\\$&')}:2: references missing path \`packages/core/src/stats/simulations\\.ts\``))]);
  });

  it('accepts live paths and skips removed-line history in guide docs', () => {
    const root = makeRepo('ok', ['packages/api/src/app.ts']);
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'See `packages/api/src/app.ts`.\nThe `packages/x/old.ts` file was removed.\n');
    expect(validateAdrs(root).passed).toBe(true);
  });
});

describe('validateAdrs status check', () => {
  /** Two records; the first has `status`, the index row shows `indexStatus`. */
  function statusErrors(status: string, indexStatus = status): string[] {
    const root = makeRepo('ok');
    const adrDir = path.join(root, 'docs', 'adr');
    fs.writeFileSync(path.join(adrDir, '0001-test.md'), adrBody('ok').replace('Accepted', status));
    fs.writeFileSync(path.join(adrDir, '0002-next.md'), adrBody('ok'));
    fs.writeFileSync(path.join(root, 'docs', 'ARCHITECTURE.md'), areaMap('0001', '0002'));
    fs.writeFileSync(
      path.join(adrDir, 'INDEX.md'),
      `| [0001](./0001-test.md) | Test | ${indexStatus} |\n| [0002](./0002-next.md) | Next | Accepted |\n`,
    );
    return validateAdrs(root).errors;
  }

  it.each(['Proposed', 'Accepted', 'Deprecated', 'Accepted (amended by ADR-0002)', 'Superseded by ADR-0002'])(
    'allows "%s"',
    (status) => {
      expect(statusErrors(status)).toEqual([]);
    },
  );

  it.each(['Approved', 'Accepted (amended)', 'Accepted (amended by 0002)', 'Superseded by ADR-XXXX'])(
    'rejects "%s"',
    (status) => {
      expect(statusErrors(status)).toEqual([`0001-test.md: unrecognised status "${status}"`]);
    },
  );

  it('rejects a reference to a missing record, in any position of the list', () => {
    expect(statusErrors('Accepted (amended by ADR-0002, ADR-0009)')).toEqual([
      '0001-test.md: status refers to missing ADR-0009',
    ]);
    expect(statusErrors('Superseded by ADR-0009')).toEqual(['0001-test.md: status refers to missing ADR-0009']);
  });

  it('rejects a record that names itself', () => {
    expect(statusErrors('Accepted (amended by ADR-0001)')).toEqual(['0001-test.md: status refers to itself (ADR-0001)']);
  });

  it('rejects an index status that differs from the file', () => {
    expect(statusErrors('Accepted (amended by ADR-0002)', 'Accepted')).toEqual([
      'INDEX.md status for 0001-test.md is "Accepted", the file says "Accepted (amended by ADR-0002)"',
    ]);
  });

  it('rejects an index row without a status cell', () => {
    const root = makeRepo('ok');
    fs.writeFileSync(path.join(root, 'docs', 'adr', 'INDEX.md'), '| [0001](./0001-test.md) | Test |\n');
    expect(validateAdrs(root).errors).toEqual([
      'INDEX.md status for 0001-test.md is "(no status cell)", the file says "Accepted"',
    ]);
  });
});

describe('validateAdrs critical-area map (ADR-0030)', () => {
  /** Errors for one record whose `Areas` line is `areasLine`, against `map` (null: no map file). */
  function areaErrors(areasLine: string, map: string | null): string[] {
    const root = makeRepo('ok');
    const file = path.join(root, 'docs', 'adr', '0001-test.md');
    fs.writeFileSync(file, adrBody('ok').replace('- **Areas:** engine\n', areasLine));
    const mapFile = path.join(root, 'docs', 'ARCHITECTURE.md');
    if (map === null) fs.rmSync(mapFile);
    else fs.writeFileSync(mapFile, map);
    return validateAdrs(root).errors;
  }
  const engine = '- **Areas:** engine\n';
  const web = '\n### Web (`web`)\n\n- **ADRs:** ';

  it('accepts a record listed under each area it declares', () => {
    const map = `${areaMap('0001')}${web}[ADR-0001](adr/0001-test.md)\n`;
    expect(areaErrors('- **Areas:** engine, web\n', map)).toEqual([]);
  });

  it('requires the map and the Areas line', () => {
    expect(areaErrors(engine, null)).toEqual(['Missing docs/ARCHITECTURE.md (critical-area map)']);
    expect(areaErrors('', areaMap())).toEqual(['0001-test.md: missing "- **Areas:** ..." metadata']);
  });

  it('rejects an area the map does not define', () => {
    expect(areaErrors('- **Areas:** engine, nope\n', areaMap('0001'))).toEqual([
      '0001-test.md: unknown area "nope" (not in docs/ARCHITECTURE.md)',
    ]);
  });

  it('rejects a disagreement in either direction', () => {
    expect(areaErrors(engine, areaMap())).toEqual([
      'docs/ARCHITECTURE.md: area "engine" does not list ADR-0001, which declares it',
    ]);
    expect(areaErrors(engine, `${areaMap('0001')}${web}[ADR-0001](adr/0001-test.md)\n`)).toEqual([
      'docs/ARCHITECTURE.md: area "web" lists ADR-0001, which does not declare it',
    ]);
    expect(areaErrors(engine, areaMap('0001', '0009'))).toEqual([
      'docs/ARCHITECTURE.md: area "engine" lists missing ADR-0009',
    ]);
  });

  it('ignores ADR links outside an area section', () => {
    const map = `${areaMap('0001')}\n## Later\n\n- **ADRs:** [ADR-0009](adr/x.md)\n`;
    expect(areaErrors(engine, map)).toEqual([]);
  });
});

describe('validateAdrs on this repository', () => {
  it('passes every check', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    expect(validateAdrs(repoRoot).errors).toEqual([]);
  });

  it('every concrete path mentioned in docs/adr exists', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const res = validateAdrs(repoRoot);
    // Only path errors are asserted here; ID sequencing/index parity are enforced by `pnpm adr:check`.
    expect(res.errors.filter((e) => e.includes('references missing path'))).toEqual([]);
    expect(res.pathsChecked).toBeGreaterThan(10);
  });
});
