import type { DataSource } from '@fulcrum/core';

/** Visible provenance wording (ADR-0010), shared by the header badge and the broadcast export. */
export const DATA_SOURCE_LABEL: Record<DataSource, string> = {
  synthetic: 'Synthetic data: simulated, not real statistics',
  external: 'External data: source not verified by Fulcrum',
  ingested: 'Ingested data: imported from source files',
};
