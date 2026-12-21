import { z } from 'zod';

/**
 * Universal sport-agnostic Stint schema.
 *
 * Represents a contiguous possession-side segment with fixed active lineups
 * on both sides of play. Sport plugins map generic fields (points, possessions,
 * expected_points, context_flags) onto sport-specific terminology and ratings.
 */
export const StintSchema = z.object({
  stint_id: z.string().min(1),
  sport: z.string().min(1),
  game_id: z.string().min(1),
  game_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  season: z.string().min(1),
  period: z.number().int().min(1),
  start_sec: z.number().nonnegative(),
  duration_sec: z.number().positive(),
  offense_team_id: z.string().min(1),
  defense_team_id: z.string().min(1),
  offense_ids: z.array(z.string().min(1)).min(1),
  defense_ids: z.array(z.string().min(1)).min(1),
  possessions: z.number().nonnegative(),
  points: z.number().nonnegative(),
  expected_points: z.number().nonnegative(),
  fga: z.number().int().nonnegative(),
  fgm: z.number().int().nonnegative(),
  fg3a: z.number().int().nonnegative(),
  fg3m: z.number().int().nonnegative(),
  fta: z.number().int().nonnegative(),
  ftm: z.number().int().nonnegative(),
  tov: z.number().int().nonnegative(),
  oreb: z.number().int().nonnegative(),
  /** Score differential from the offense team's perspective at stint start (off - def). */
  score_diff: z.number().int(),
  /** Context flags from the offense team's perspective. */
  context_flags: z.array(z.string().min(1)),
  /** Context flags from the defense team's perspective (falls back to context_flags when omitted). */
  defense_context_flags: z.array(z.string().min(1)).optional(),
});

export type Stint = z.infer<typeof StintSchema>;
