import { describe, expect, it } from 'vitest';
import { generateNbaDataset } from '@fulcrum/engine';
import { generateLeagueDataset, LEAGUE_ROSTER_SIZE, LEAGUE_TEAMS } from './scale-league.js';

describe('league-shaped scale dataset', () => {
  const league = generateLeagueDataset(240);
  const rosterOf = new Map<string, Set<string>>();
  for (const p of league.players) rosterOf.set(p.teamId, (rosterOf.get(p.teamId) ?? new Set()).add(p.id));

  it('has 30 teams of 17, and every rostered player gets on court', () => {
    expect(league.teams).toHaveLength(LEAGUE_TEAMS);
    expect(rosterOf.size).toBe(LEAGUE_TEAMS);
    for (const roster of rosterOf.values()) expect(roster.size).toBe(LEAGUE_ROSTER_SIZE);
    expect(new Set(league.stints.flatMap((s) => s.offense_ids)).size).toBe(LEAGUE_TEAMS * LEAGUE_ROSTER_SIZE);
  });

  it('keeps lineups, shots and the two sides of a window consistent', () => {
    const byWindow = new Map<string, (typeof league.stints)[number]>();
    for (const s of league.stints) {
      expect(new Set(s.offense_ids).size).toBe(5);
      expect(s.offense_ids.every((id) => rosterOf.get(s.offense_team_id)!.has(id))).toBe(true);
      expect(s.defense_ids.every((id) => rosterOf.get(s.defense_team_id)!.has(id))).toBe(true);
      const key = `${s.game_id}|${s.period}|${s.start_sec}`;
      const other = byWindow.get(key);
      if (other) expect([other.offense_ids, other.defense_ids]).toEqual([s.defense_ids, s.offense_ids]);
      byWindow.set(key, s);
    }
    for (const e of league.events) {
      expect(e.offense_ids).toContain(e.actor_id);
      expect(rosterOf.get(e.team_id)!.has(e.actor_id)).toBe(true);
    }
  });

  it('re-labels the generator output without changing any box score number', () => {
    const base = generateNbaDataset({ games: 240 });
    const numbers = (rows: typeof base.stints) => rows.map((s) => [s.stint_id, s.points, s.possessions, s.expected_points, s.fga]);
    expect(numbers(league.stints)).toEqual(numbers(base.stints));
    expect(league.events.map((e) => e.expected_value)).toEqual(base.events.map((e) => e.expected_value));
  });
});
