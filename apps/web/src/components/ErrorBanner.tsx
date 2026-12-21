import React from 'react';

interface ErrorBannerProps {
  message: string;
  /** `x-request-id` of the failed API call (ADR-0015), so a report can be matched to server logs. */
  requestId?: string | null;
}

export const ErrorBanner: React.FC<ErrorBannerProps> = ({ message, requestId }) => (
  <div className="error-banner" role="alert">
    <span className="banner-text">
      {message}
      {requestId && <span className="banner-ref"> (reference {requestId})</span>}
    </span>
  </div>
);
