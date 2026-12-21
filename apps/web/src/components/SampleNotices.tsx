import React from 'react';
import type { SampleNotice } from '../lib/sample-notice';

/** Low-sample / empty-cohort banners that NAME the cohort, its possession count and reliability tier. */
export const SampleNotices: React.FC<{ notices: readonly SampleNotice[] }> = ({ notices }) => {
  if (notices.length === 0) return null;
  return (
    <div className="sample-notices" role="status">
      {notices.map((n) => (
        <div key={`${n.kind}:${n.subject}`} className={`warning-banner sample-${n.kind}`}>
          <span className="banner-text">
            <strong>{n.kind === 'empty' ? 'No data: ' : 'Small sample: '}</strong>
            {n.text}
          </span>
        </div>
      ))}
    </div>
  );
};
