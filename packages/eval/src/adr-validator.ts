import fs from 'node:fs';
import path from 'node:path';

export interface AdrRecordInfo {
  id: string;
  filename: string;
  status: string;
  date: string;
}

export interface AdrValidationResult {
  passed: boolean;
  count: number;
  adrs: AdrRecordInfo[];
  errors: string[];
  /** Number of distinct repo paths (`packages/...`, `apps/...`) that ADRs reference and that were verified to exist. */
  pathsChecked: number;
}

const REQUIRED_SECTIONS = [
  '## Context',
  '## Decision',
  '## Consequences',
  '## Measurables & Verification',
] as const;

const ADR_FILE_RE = /^(\d{4})-[a-z0-9-]+\.md$/;
const STATUS_RE = /^- \*\*Status:\*\*\s*(.+)$/m;
const DATE_RE = /^- \*\*Date:\*\*\s*(\d{4}-\d{2}-\d{2})\s*$/m;
const INDEX_LINK_RE = /\[(\d{4})\]\(\.\/([^)]+\.md)\)/g;
/** An index table row: `| [0001](./0001-x.md) | Decision | Status | ...`. */
const INDEX_ROW_RE = /^\|\s*\[\d{4}\]\(\.\/([^)]+\.md)\)\s*\|[^|]*\|([^|]*)\|/gm;
const SIMPLE_STATUSES: ReadonlySet<string> = new Set(['Proposed', 'Accepted', 'Deprecated']);
const AMENDED_RE = /^Accepted \(amended by (ADR-\d{4}(?:, ADR-\d{4})*)\)$/;
const SUPERSEDED_RE = /^Superseded by (ADR-\d{4})$/;

/** ADR ids a status names, or `null` when the status is not one of the allowed forms. */
function statusReferences(status: string): string[] | null {
  if (SIMPLE_STATUSES.has(status)) return [];
  const list = (AMENDED_RE.exec(status) ?? SUPERSEDED_RE.exec(status))?.[1];
  return list === undefined ? null : list.split(', ').map((ref) => ref.slice('ADR-'.length));
}

/**
 * Contributor-facing docs whose concrete `packages/...` / `apps/...` mentions are verified like ADR mentions
 * (repo-root relative; a file that does not exist is skipped, so the validator also works on fixture trees).
 */
export const GUIDE_DOCS = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'README.md', '.github/copilot-instructions.md'] as const;

const BACKTICK_RE = /`([^`\n]+)`/g;
/** A path mention is only checked when it is a concrete `packages/...` / `apps/...` path. */
const REPO_PATH_RE = /^(?:packages|apps)\/[A-Za-z0-9_.@/-]+$/;
/** Globs and placeholders are patterns, not files: `packages/*`, `apps/<name>`, `packages/{a,b}`, `$DIR/...`. */
const PATTERN_CHARS_RE = /[*?[\]{}<>$|\s]|\.\.\.|…|\bNNNN\b|\bXXXX?\b/;
/** A line that says the file is gone (e.g. "removed `packages/x.ts`") is history, not a live reference. */
const REMOVED_LINE_RE = /\b(?:removed|deleted|renamed|formerly|no longer)\b/i;

export interface PathReference {
  /** Normalized path (anchors, `:line` suffixes and trailing punctuation stripped). */
  path: string;
  /** 1-based line number of the mention. */
  line: number;
}

/**
 * Extracts concrete backticked repo paths (`packages/...` or `apps/...`) from markdown. Skips globs,
 * placeholders and any path mentioned on a line that says it was removed/deleted/renamed.
 */
export function extractPathReferences(markdown: string): PathReference[] {
  const refs: PathReference[] = [];
  const lines = markdown.split('\n');
  lines.forEach((text, idx) => {
    if (REMOVED_LINE_RE.test(text)) return;
    BACKTICK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = BACKTICK_RE.exec(text)) !== null) {
      const raw = m[1];
      if (!raw || PATTERN_CHARS_RE.test(raw.trim())) continue;
      const cleaned = raw
        .trim()
        .replace(/#.*$/, '')
        .replace(/:\d+(?:-\d+)?$/, '')
        .replace(/[.,;:]+$/, '');
      if (!REPO_PATH_RE.test(cleaned) || PATTERN_CHARS_RE.test(cleaned)) continue;
      refs.push({ path: cleaned, line: idx + 1 });
    }
  });
  return refs;
}

/**
 * Machine-verifies Architecture Decision Records in `docs/adr/`:
 * - Sequential 4-digit IDs (`0001..000N`) with no gaps or duplicates
 * - Required metadata (`Status`, `Date`) and required sections
 * - 100% bidirectional parity with `docs/adr/INDEX.md`, including each row's Status column
 * - `Status` is `Proposed`, `Accepted`, `Accepted (amended by ADR-XXXX, ...)`, `Deprecated` or
 *   `Superseded by ADR-XXXX`, and every record it names exists and is another record
 * - Every concrete backticked `packages/...` / `apps/...` path mentioned in an ADR, the index, AGENTS.md, README.md,
 *   CLAUDE.md, GEMINI.md or the Copilot instructions exists
 *   (globs/placeholders and lines that say a file was removed/deleted are skipped)
 */
export function validateAdrs(repoRoot: string): AdrValidationResult {
  const adrDir = path.join(repoRoot, 'docs', 'adr');
  const errors: string[] = [];
  const adrs: AdrRecordInfo[] = [];

  if (!fs.existsSync(adrDir)) {
    return {
      passed: false,
      count: 0,
      adrs,
      errors: [`ADR directory missing: ${adrDir}`],
      pathsChecked: 0,
    };
  }

  const indexPath = path.join(adrDir, 'INDEX.md');
  const templatePath = path.join(adrDir, '0000-template.md');
  if (!fs.existsSync(indexPath)) {
    errors.push('Missing docs/adr/INDEX.md');
  }
  if (!fs.existsSync(templatePath)) {
    errors.push('Missing docs/adr/0000-template.md');
  }

  const files = fs
    .readdirSync(adrDir)
    .filter((f) => f.endsWith('.md') && f !== 'INDEX.md' && f !== '0000-template.md')
    .sort();

  const seenIds = new Set<string>();
  const fileSet = new Set(files);

  for (const filename of files) {
    const m = filename.match(ADR_FILE_RE);
    if (!m || !m[1]) {
      errors.push(`Invalid ADR filename format: ${filename} (expected NNNN-slug.md)`);
      continue;
    }
    const id = m[1];
    if (seenIds.has(id)) {
      errors.push(`Duplicate ADR ID: ${id} (${filename})`);
    }
    seenIds.add(id);

    const content = fs.readFileSync(path.join(adrDir, filename), 'utf8');
    const statusMatch = content.match(STATUS_RE);
    const dateMatch = content.match(DATE_RE);

    if (!statusMatch || !statusMatch[1]) {
      errors.push(`${filename}: missing "- **Status:** ..." metadata`);
    }
    if (!dateMatch || !dateMatch[1]) {
      errors.push(`${filename}: missing "- **Date:** YYYY-MM-DD" metadata`);
    }
    for (const heading of REQUIRED_SECTIONS) {
      if (!content.includes(heading)) {
        errors.push(`${filename}: missing required section "${heading}"`);
      }
    }

    adrs.push({
      id,
      filename,
      status: statusMatch?.[1]?.trim() ?? 'UNKNOWN',
      date: dateMatch?.[1]?.trim() ?? 'UNKNOWN',
    });
  }

  // Verify sequential IDs 0001..000N
  const sortedIds = Array.from(seenIds).sort();
  for (let i = 0; i < sortedIds.length; i++) {
    const expected = String(i + 1).padStart(4, '0');
    if (sortedIds[i] !== expected) {
      errors.push(`Non-sequential ADR ID at position ${i + 1}: expected ${expected}, found ${sortedIds[i]}`);
      break;
    }
  }

  // Verify status forms and the records they name
  for (const adr of adrs) {
    if (adr.status === 'UNKNOWN') continue;
    const refs = statusReferences(adr.status);
    if (refs === null) {
      errors.push(`${adr.filename}: unrecognised status "${adr.status}"`);
      continue;
    }
    for (const ref of refs) {
      if (ref === adr.id) errors.push(`${adr.filename}: status refers to itself (ADR-${ref})`);
      else if (!seenIds.has(ref)) errors.push(`${adr.filename}: status refers to missing ADR-${ref}`);
    }
  }

  // Verify bidirectional parity with INDEX.md
  if (fs.existsSync(indexPath)) {
    const indexContent = fs.readFileSync(indexPath, 'utf8');
    const indexedFiles = new Set<string>();
    let linkMatch: RegExpExecArray | null;
    INDEX_LINK_RE.lastIndex = 0;
    while ((linkMatch = INDEX_LINK_RE.exec(indexContent)) !== null) {
      const linkId = linkMatch[1];
      const targetFile = linkMatch[2];
      if (!linkId || !targetFile) continue;
      indexedFiles.add(targetFile);
      if (!fileSet.has(targetFile)) {
        errors.push(`INDEX.md references missing ADR file: ${targetFile}`);
      } else if (!targetFile.startsWith(`${linkId}-`)) {
        errors.push(`INDEX.md ID mismatch: [${linkId}] links to ${targetFile}`);
      }
    }
    for (const file of files) {
      if (!indexedFiles.has(file)) {
        errors.push(`ADR file not listed in INDEX.md: ${file}`);
      }
    }
    const indexStatus = new Map<string, string>();
    for (const row of indexContent.matchAll(INDEX_ROW_RE)) {
      indexStatus.set(row[1] ?? '', (row[2] ?? '').trim());
    }
    for (const adr of adrs) {
      if (adr.status === 'UNKNOWN' || !indexedFiles.has(adr.filename)) continue;
      const listed = indexStatus.get(adr.filename);
      if (listed !== adr.status) {
        errors.push(`INDEX.md status for ${adr.filename} is "${listed ?? '(no status cell)'}", the file says "${adr.status}"`);
      }
    }
  }

  // Verify that concrete file/dir paths mentioned in the records still exist.
  const checkedPaths = new Set<string>();
  const docsToScan = fs.existsSync(indexPath) ? [...files, 'INDEX.md'] : files;
  for (const filename of docsToScan) {
    const content = fs.readFileSync(path.join(adrDir, filename), 'utf8');
    for (const ref of extractPathReferences(content)) {
      checkedPaths.add(ref.path);
      if (!fs.existsSync(path.join(repoRoot, ref.path))) {
        errors.push(
          `${filename}:${ref.line}: references missing path \`${ref.path}\` (fix the path, or say it was removed on that line)`,
        );
      }
    }
  }

  // The same check for AGENTS.md / README.md / GEMINI.md / Copilot instructions: agents follow these paths literally.
  for (const rel of GUIDE_DOCS) {
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full)) continue;
    for (const ref of extractPathReferences(fs.readFileSync(full, 'utf8'))) {
      checkedPaths.add(ref.path);
      if (!fs.existsSync(path.join(repoRoot, ref.path))) {
        errors.push(`${rel}:${ref.line}: references missing path \`${ref.path}\` (fix the path, or say it was removed on that line)`);
      }
    }
  }

  return {
    passed: errors.length === 0 && adrs.length > 0,
    count: adrs.length,
    adrs,
    errors,
    pathsChecked: checkedPaths.size,
  };
}
