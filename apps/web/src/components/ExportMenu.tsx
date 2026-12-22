import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { QueryAST } from '@fulcrum/core';
import { ApiError, downloadExport, type ExportFormat, type ExportKind } from '../api/client';
import type { ViewTab } from '../lib/url-sync';

const KIND_BY_TAB: Record<ViewTab, ExportKind> = { wowy: 'query', chemistry: 'chemistry', ribbons: 'ribbons' };
const KIND_LABEL: Record<ExportKind, string> = { query: 'split table', chemistry: 'chemistry pairs', ribbons: 'stint ribbons' };
export const EXPORT_FORMATS: readonly { format: ExportFormat; label: string }[] = [
  { format: 'csv', label: 'CSV' },
  { format: 'json', label: 'JSON' },
  { format: 'parquet', label: 'Parquet' },
];

export const STALE_EXPORT_HINT = 'Data exports are available once the results match the current query';

export function exportErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    return `Export failed: ${err.message}${err.requestId ? ` (request ${err.requestId})` : ''}`;
  }
  return 'Export failed: network error';
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

interface ExportMenuProps {
  tab: ViewTab;
  ast: QueryAST | null;
  gameId?: string | undefined;
  /** True unless the shown result answers the query on screen (`selectExportableResult`). */
  disabled: boolean;
  /** Injected in tests; defaults to the real fetch + save. */
  onDownload?: (kind: ExportKind, format: ExportFormat, ast: QueryAST, gameId?: string) => Promise<void>;
}

/**
 * CSV / JSON / Parquet download of the numbers behind the current view. Deltas carry se, ci95Low/High,
 * distinguishable and noData columns (ADR-0027). Plain buttons in a labelled group: Tab/Enter/Space work.
 */
export const ExportMenu: React.FC<ExportMenuProps> = ({ tab, ast, gameId, disabled, onDownload }) => {
  const kind = KIND_BY_TAB[tab];
  const [busy, setBusy] = useState<ExportFormat | null>(null);
  const [message, setMessage] = useState('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(
    async (format: ExportFormat) => {
      if (!ast) return;
      setBusy(format);
      setMessage('');
      try {
        if (onDownload) await onDownload(kind, format, ast, gameId);
        else {
          const { blob, filename } = await downloadExport(kind, format, ast, { gameId });
          saveBlob(blob, filename);
        }
        if (mounted.current) setMessage(`Downloaded ${format.toUpperCase()}`);
      } catch (err) {
        if (mounted.current) setMessage(exportErrorMessage(err));
      } finally {
        if (mounted.current) setBusy(null);
      }
    },
    [ast, kind, gameId, onDownload],
  );

  const off = disabled || !ast;
  return (
    <div className="share-wrap" role="group" aria-label={`Export ${KIND_LABEL[kind]} data`}>
      {EXPORT_FORMATS.map(({ format, label }) => (
        <button
          key={format}
          id={`export-${format}-btn`}
          type="button"
          className="btn"
          disabled={off || busy !== null}
          aria-busy={busy === format}
          aria-label={`Download ${KIND_LABEL[kind]} as ${label}`}
          title={off ? STALE_EXPORT_HINT : undefined}
          onClick={() => void run(format)}
        >
          {label}
        </button>
      ))}
      <span className={`share-status ${message.startsWith('Export failed') ? 'failed' : 'copied'}`} role="status" aria-live="polite">
        {message}
      </span>
    </div>
  );
};
