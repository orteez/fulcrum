import fs from 'node:fs';
import { IngestError } from '../types.js';

export interface CsvRow {
  get(column: string): string;
  line: number;
}

/** Minimal RFC 4180 reader (quoted fields, doubled quotes, CRLF) with a required header row. */
export function parseCsv(text: string, file: string, required: readonly string[]): CsvRow[] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (src[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') {
      record.push(field);
      field = '';
    } else if (c === '\n') {
      record.push(field.replace(/\r$/, ''));
      records.push(record);
      record = [];
      field = '';
    } else field += c;
  }
  if (quoted) throw new IngestError(`${file}: unterminated quoted field`);
  if (field !== '' || record.length > 0) records.push([...record, field.replace(/\r$/, '')]);

  const [header, ...body] = records;
  if (!header) throw new IngestError(`${file} is empty`);
  const index = new Map(header.map((h, i) => [h.trim(), i]));
  const missing = required.filter((c) => !index.has(c));
  if (missing.length > 0) throw new IngestError(`${file}: missing column(s) ${missing.join(', ')}`);
  return body
    .map((cells, i) => ({ cells, line: i + 2 }))
    .filter(({ cells }) => cells.some((c) => c.trim() !== ''))
    .map(({ cells, line }) => ({
      line,
      get: (column: string) => cells[index.get(column) ?? -1]?.trim() ?? '',
    }));
}

export function readCsv(file: string, required: readonly string[]): CsvRow[] {
  if (!fs.existsSync(file)) throw new IngestError(`Missing source file ${file}`);
  return parseCsv(fs.readFileSync(file, 'utf8'), file, required);
}
