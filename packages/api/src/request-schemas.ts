import { z } from 'zod';
import { DEFAULT_SPORT_ID } from '@fulcrum/core';

/** Body / query of `POST|GET /api/nl-to-ast` (single definition: the route and the OpenAPI spec share it). */
export const NlRequestSchema = z.object({
  query: z.string().min(1).max(300),
  sport: z.string().max(32).default(DEFAULT_SPORT_ID),
});

export const EXPORT_KINDS = ['query', 'chemistry', 'ribbons'] as const;
export const EXPORT_FORMATS = ['csv', 'json', 'parquet'] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** `?kind=&format=` of `/api/export`; `format` defaults to `csv`. */
export const ExportSelectorSchema = z.object({
  kind: z.enum(EXPORT_KINDS),
  format: z.enum(EXPORT_FORMATS).default('csv'),
});
