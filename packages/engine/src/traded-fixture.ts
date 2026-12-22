import type { PlayerMeta, SportEvent, Stint } from '@fulcrum/core';
import { generateNbaDataset, type GenerateOptions } from './generator.js';
import { writeParquetDataset } from './parquet-writer.js';
import { NBA_PLAYERS, NBA_TEAMS } from './roster-data.js';

/**
 * A synthetic season with one simulated midseason trade (Murray, DEN to BOS), for the traded-player
 * invariants of ADR-0028 (tests and `pnpm eval`). A teammate takes the mover's old minutes and the mover
 * takes `replaced`'s new ones. Between the two cut dates the mover plays for nobody.
 */
export const TRADE = { playerId: 'jamal_murray', from: 'den', to: 'bos', replaced: 'jaylen_brown' } as const;

export interface TradedDataset {
  players: PlayerMeta[];
  stints: Stint[];
  events: SportEvent[];
  /** Last date the mover can appear for `from`, and first date for `to`. */
  lastOldDate: string;
  firstNewDate: string;
}

export function generateTradedDataset(
  options: GenerateOptions & {
    /** Where in the season's dates the mover can first appear for the new team. */
    arrival?: number;
  } = {},
): TradedDataset {
  const data = generateNbaDataset(options);
  const dates = [...new Set(data.stints.map((s) => s.game_date))].sort();
  const lastOldDate = dates[Math.floor(dates.length * 0.45)]!;
  const firstNewDate = dates[Math.floor(dates.length * (options.arrival ?? 0.6))]!;
  const bench = NBA_PLAYERS.filter((p) => p.teamId === TRADE.from && p.id !== TRADE.playerId).map((p) => p.id);

  // Per stint and team: who is swapped for whom (events follow their stint).
  const swaps = new Map<string, { out: string; in: string }>();
  for (const s of data.stints) {
    for (const [team, key] of [
      [s.offense_team_id, 'offense_ids'],
      [s.defense_team_id, 'defense_ids'],
    ] as const) {
      const ids = s[key];
      let swap: { out: string; in: string } | undefined;
      if (team === TRADE.from && s.game_date > lastOldDate && ids.includes(TRADE.playerId)) {
        swap = { out: TRADE.playerId, in: bench.find((id) => !ids.includes(id))! };
      } else if (team === TRADE.to && s.game_date >= firstNewDate && ids.includes(TRADE.replaced)) {
        swap = { out: TRADE.replaced, in: TRADE.playerId };
      }
      if (swap) swaps.set(`${s.stint_id}|${team}`, swap);
    }
  }

  const apply = <T extends { stint_id: string; offense_ids: string[]; defense_ids: string[] }>(
    row: T,
    offenseTeam: string,
    defenseTeam: string,
  ): T => {
    const off = swaps.get(`${row.stint_id}|${offenseTeam}`);
    const def = swaps.get(`${row.stint_id}|${defenseTeam}`);
    const swapped = (ids: string[], sw?: { out: string; in: string }) =>
      sw ? ids.map((id) => (id === sw.out ? sw.in : id)) : ids;
    return { ...row, offense_ids: swapped(row.offense_ids, off), defense_ids: swapped(row.defense_ids, def) };
  };

  return {
    players: NBA_PLAYERS.map((p) => (p.id === TRADE.playerId ? { ...p, teamId: TRADE.to } : p)),
    stints: data.stints.map((s) => apply(s, s.offense_team_id, s.defense_team_id)),
    events: data.events.map((e) => {
      const off = swaps.get(`${e.stint_id}|${e.team_id}`);
      const row = apply(e, e.team_id, e.opponent_team_id);
      return off && e.actor_id === off.out ? { ...row, actor_id: off.in } : row;
    }),
    lastOldDate,
    firstNewDate,
  };
}

export async function writeTradedDataset(dataDir: string, data: TradedDataset = generateTradedDataset()): Promise<TradedDataset> {
  await writeParquetDataset(dataDir, {
    seed: 0,
    games: new Set(data.stints.map((s) => s.game_id)).size,
    generate: () => ({ teams: NBA_TEAMS, players: data.players, stints: data.stints, events: data.events }),
  });
  return data;
}
