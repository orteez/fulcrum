import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { IngestError } from '../types.js';

export interface CsvRow {
  get(column: string): string;
  line: number;
}

/** Incremental RFC 4180 tokenizer: quoted fields, doubled quotes, CRLF. Chunks may split anywhere. */
function csvTokenizer(file: string, onRecord: (cells: string[]) => void) {
  let record: string[] = [];
  let field = '';
  let quoted = false;
  /** A quote seen inside a quoted field: the next character decides whether it was doubled. */
  let quoteSeen = false;
  let started = false;
  const endRecord = () => {
    record.push(field.replace(/\r$/, ''));
    onRecord(record);
    record = [];
    field = '';
  };
  return {
    push(chunk: string) {
      let i = 0;
      if (!started && chunk.length > 0) {
        started = true;
        if (chunk.charCodeAt(0) === 0xfeff) i = 1;
      }
      for (; i < chunk.length; i++) {
        const c = chunk[i]!;
        if (quoteSeen) {
          quoteSeen = false;
          if (c === '"') {
            field += c;
            continue;
          }
          quoted = false;
        }
        if (quoted) {
          if (c === '"') quoteSeen = true;
          else field += c;
        } else if (c === '"' && field === '') quoted = true;
        else if (c === ',') {
          record.push(field);
          field = '';
        } else if (c === '\n') endRecord();
        else field += c;
      }
    },
    end() {
      if (quoted && !quoteSeen) throw new IngestError(`${file}: unterminated quoted field`);
      if (field !== '' || record.length > 0) endRecord();
    },
  };
}

/** Turns records into rows: the first is the required header, blank records are dropped. */
function rowReader(file: string, required: readonly string[], onRow: (row: CsvRow) => void) {
  let index: Map<string, number> | undefined;
  let line = 0;
  const tokenizer = csvTokenizer(file, (cells) => {
    line += 1;
    if (!index) {
      index = new Map(cells.map((h, i) => [h.trim(), i]));
      const missing = required.filter((c) => !index!.has(c));
      if (missing.length > 0) throw new IngestError(`${file}: missing column(s) ${missing.join(', ')}`);
      return;
    }
    if (!cells.some((c) => c.trim() !== '')) return;
    const columns = index;
    onRow({ line, get: (column: string) => cells[columns.get(column) ?? -1]?.trim() ?? '' });
  });
  return {
    push: tokenizer.push,
    end() {
      tokenizer.end();
      if (!index) throw new IngestError(`${file} is empty`);
    },
  };
}

/** Minimal CSV reader with a required header row. */
export function parseCsv(text: string, file: string, required: readonly string[]): CsvRow[] {
  const rows: CsvRow[] = [];
  const reader = rowReader(file, required, (row) => rows.push(row));
  reader.push(text);
  reader.end();
  return rows;
}

export function readCsv(file: string, required: readonly string[]): CsvRow[] {
  if (!fs.existsSync(file)) throw new IngestError(`Missing source file ${file}`);
  return parseCsv(fs.readFileSync(file, 'utf8'), file, required);
}

/** Like `readCsv` for large files: reads in chunks and keeps no row the caller does not keep. */
export function forEachCsvRow(file: string, required: readonly string[], onRow: (row: CsvRow) => void, chunkBytes = 1 << 20): void {
  if (!fs.existsSync(file)) throw new IngestError(`Missing source file ${file}`);
  const reader = rowReader(file, required, onRow);
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.alloc(chunkBytes);
  const fd = fs.openSync(file, 'r');
  try {
    for (let n = fs.readSync(fd, buffer); n > 0; n = fs.readSync(fd, buffer)) reader.push(decoder.write(buffer.subarray(0, n)));
  } finally {
    fs.closeSync(fd);
  }
  reader.push(decoder.end());
  reader.end();
}
