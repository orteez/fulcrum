import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  DEFAULT_LEAGUE_FT_PCT,
  PlayerMetaSchema,
  SportEventSchema,
  StintSchema,
  TeamMetaSchema,
  type SportPlugin,
} from '@fulcrum/core';
import { sha256File } from '@fulcrum/engine';
import { leagueZonePrior, type ShotQualityModel } from './shot-quality.js';
import { GameSchema, IngestError, type AdapterOutput, type DatasetAdapter } from './types.js';

export interface IngestedDataset extends AdapterOutput {
  sport: string;
  adapter: { name: string; version: string };
  model: { name: string; version: string };
  sourceDigest: string;
}

/** sha256 over (file name, file sha256) pairs, independent of where the source directory lives. */
export function digestSources(files: readonly string[]): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => path.basename(a).localeCompare(path.basename(b)))) {
    hash.update(`${path.basename(file)}\0${sha256File(file)}\n`);
  }
  return hash.digest('hex');
}

function parseAll<T>(what: string, schema: { safeParse(v: unknown): { success: boolean; error?: { issues: Array<{ path: Array<string | number>; message: string }> } } }, rows: T[]): void {
  rows.forEach((row, index) => {
    const res = schema.safeParse(row);
    if (res.success) return;
    const issue = res.error!.issues[0];
    throw new IngestError(`${what}[${index}] ${issue?.path.join('.')}: ${issue?.message}`);
  });
}

/** Adapter output -> canonical, schema-checked dataset with expected values filled. */
export async function buildDataset(
  adapter: DatasetAdapter,
  sourcePath: string,
  plugin: SportPlugin,
  options: { model?: ShotQualityModel } = {},
): Promise<IngestedDataset> {
  if (adapter.sport !== plugin.id) throw new IngestError(`Adapter ${adapter.name} is for "${adapter.sport}", not "${plugin.id}"`);
  const model = options.model ?? leagueZonePrior;
  const sourceDigest = digestSources(adapter.sourceFiles(sourcePath));
  const out = await adapter.load(sourcePath, plugin);

  const values = model.estimate(
    out.events.map((e) => ({
      gameId: e.game_id,
      actorId: e.actor_id,
      zone: e.shot_zone,
      attemptValue: e.event_type === 'shot_3' ? 3 : 2,
      made: e.value > 0,
    })),
  );
  if (values.length !== out.events.length) throw new IngestError(`Shot quality model ${model.name} returned ${values.length} values for ${out.events.length} shots`);
  const perStint = new Map<string, number>();
  out.events.forEach((e, i) => {
    e.expected_value = values[i]!;
    perStint.set(e.stint_id, (perStint.get(e.stint_id) ?? 0) + e.expected_value);
  });
  for (const s of out.stints) {
    s.expected_points = Number(((perStint.get(s.stint_id) ?? 0) + s.fta * DEFAULT_LEAGUE_FT_PCT).toFixed(4));
  }

  parseAll('teams', TeamMetaSchema, out.teams);
  parseAll('players', PlayerMetaSchema, out.players);
  parseAll('games', GameSchema, out.games);
  parseAll('stints', StintSchema, out.stints);
  parseAll('events', SportEventSchema, out.events);

  return {
    ...out,
    sport: plugin.id,
    adapter: { name: adapter.name, version: adapter.version },
    model: { name: model.name, version: model.version },
    sourceDigest,
  };
}
