import React from 'react';
import type { DataSource } from '@fulcrum/core';
import { DATA_SOURCE_LABEL } from '../lib/data-source';

/** Always-visible text (never colour or hover only): player and team names may be real, numbers may not be. */
export const DataSourceBadge: React.FC<{ source: DataSource }> = ({ source }) => (
  <span className="data-source-badge" data-source={source}>
    {DATA_SOURCE_LABEL[source]}
  </span>
);
