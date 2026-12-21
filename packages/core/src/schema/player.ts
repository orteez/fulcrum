import { z } from 'zod';

/**
 * Universal sport-agnostic team metadata.
 */
export const TeamMetaSchema = z.object({
  id: z.string().min(1),
  sport: z.string().min(1),
  abbr: z.string().min(2).max(5),
  name: z.string().min(1),
  city: z.string().min(1),
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  secondaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
});

export type TeamMeta = z.infer<typeof TeamMetaSchema>;

/**
 * Universal sport-agnostic player metadata with alias resolution for NL queries.
 */
export const PlayerMetaSchema = z.object({
  id: z.string().min(1),
  sport: z.string().min(1),
  name: z.string().min(1),
  shortName: z.string().min(1),
  teamId: z.string().min(1),
  position: z.string().min(1),
  jersey: z.number().int().min(0).max(99),
  aliases: z.array(z.string().min(1)).default([]),
  archetype: z.string().min(1),
});

export type PlayerMeta = z.infer<typeof PlayerMetaSchema>;
