import { z } from 'zod';
import type { PlayerMeta, SportEvent, SportPlugin, Stint, TeamMeta } from '@fulcrum/core';

/** Schedule row: the source of dates, game type (playoffs) and rest-day context. */
export const GameSchema = z.object({
  game_id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((d) => {
      const t = Date.parse(`${d}T00:00:00Z`);
      return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
    }, 'not a calendar date'),
  season: z.string().min(1).max(16),
  game_type: z.enum(['regular', 'playoffs']),
  home_team_id: z.string().min(1),
  away_team_id: z.string().min(1),
});
export type Game = z.infer<typeof GameSchema>;

/** A shot event as ingested: the core schema plus its elapsed second in the period (validator window check). */
export type IngestEvent = SportEvent & { event_sec: number };

export interface AdapterOutput {
  teams: TeamMeta[];
  players: PlayerMeta[];
  games: Game[];
  /** `expected_points` / `expected_value` are placeholders; the shot-quality model fills them. */
  stints: Stint[];
  events: IngestEvent[];
  /** Operator-facing caveats (assumptions the adapter had to make). */
  warnings: string[];
}

export interface DatasetAdapter {
  name: string;
  version: string;
  description: string;
  /** Sport this layout describes; must equal the plugin passed to `load`. */
  sport: string;
  /** Every file the output depends on (digested into the manifest). */
  sourceFiles(sourcePath: string): string[];
  load(sourcePath: string, plugin: SportPlugin): AdapterOutput | Promise<AdapterOutput>;
}

export class IngestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IngestError';
  }
}
