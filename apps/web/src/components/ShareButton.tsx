import React, { useCallback, useEffect, useRef, useState } from 'react';
import { copyToClipboard, SHARE_FEEDBACK_MS, shareMessage, type ShareStatus } from '../lib/share';

interface ShareButtonProps {
  /** Returns the current full share URL (ast + tab + game). */
  getUrl: () => string;
  disabled?: boolean;
}

/** Top-level Share action with visible success/failure feedback; the feedback timer never outlives the component. */
export const ShareButton: React.FC<ShareButtonProps> = ({ getUrl, disabled }) => {
  const [status, setStatus] = useState<ShareStatus>('idle');
  const [url, setUrl] = useState('');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const onClick = useCallback(async () => {
    const next = getUrl();
    const ok = await copyToClipboard(next);
    if (!mountedRef.current) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    setUrl(next);
    setStatus(ok ? 'copied' : 'failed');
    if (ok) {
      timerRef.current = setTimeout(() => {
        if (mountedRef.current) setStatus('idle');
      }, SHARE_FEEDBACK_MS);
    }
  }, [getUrl]);

  return (
    <div className="share-wrap">
      <button id="share-btn" type="button" className="btn" onClick={() => void onClick()} disabled={disabled}>
        Share link
      </button>
      <span className={`share-status ${status}`} role="status" aria-live="polite">
        {shareMessage(status)}
      </span>
      {status === 'failed' && (
        <input
          className="share-fallback"
          readOnly
          value={url}
          aria-label="Share link (select and copy)"
          onFocus={(e) => e.currentTarget.select()}
        />
      )}
    </div>
  );
};
