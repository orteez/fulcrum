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

/**
 * Machine-verifies Architecture Decision Records in `docs/adr/`:
 * - Sequential 4-digit IDs (`0001..000N`) with no gaps or duplicates
 * - Required metadata (`Status`, `Date`) and required sections
 * - 100% bidirectional parity with `docs/adr/INDEX.md`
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
  }

  return {
    passed: errors.length === 0 && adrs.length > 0,
    count: adrs.length,
    adrs,
    errors,
  };
}
