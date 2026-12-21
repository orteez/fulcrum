import { z } from 'zod';

export const EventTypeSchema = z.enum(['shot_2', 'shot_3', 'shot', 'free_throw', 'turnover', 'assist']);

export type EventType = z.infer<typeof EventTypeSchema>;

/**
 * Universal sport-agnostic Event schema.
 *
 * Captures actor-level spatial events linked to a parent stint so WOWY spatial
 * deltas and actual-vs-expected ("luck ghost") metrics evaluate on a single pass.
 */
export const SportEventSchema = z.object({
  event_id: z.string().min(1),
  stint_id: z.string().min(1),
  sport: z.string().min(1),
  game_id: z.string().min(1),
  game_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  season: z.string().min(1),
  period: z.number().int().min(1),
  team_id: z.string().min(1),
  opponent_team_id: z.string().min(1),
  actor_id: z.string().min(1),
  event_type: EventTypeSchema,
  /** Surface X coordinate (NBA half-court: -25..25 ft, 0 at hoop center). */
  x: z.number(),
  /** Surface Y coordinate (NBA half-court: 0..47 ft, 0 at baseline). */
  y: z.number(),
  /** Realized value (e.g., 0, 1, 2, or 3 points for basketball events). */
  value: z.number(),
  /** Expected value from the shot-quality / event-quality model (xPts). */
  expected_value: z.number(),
  shot_zone: z.string().min(1),
  offense_ids: z.array(z.string().min(1)).min(1),
  defense_ids: z.array(z.string().min(1)).min(1),
  score_diff: z.number().int(),
  context_flags: z.array(z.string().min(1)),
});

export type SportEvent = z.infer<typeof SportEventSchema>;
