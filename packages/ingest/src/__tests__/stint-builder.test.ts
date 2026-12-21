import { describe, expect, it } from 'vitest';
import { NBAPlugin } from '@fulcrum/core';
import { NBA_CLOCK_RULES, parseClock } from '../adapters/nba-csv.js';
import { applySeasonFlags } from '../context-flags.js';
import { buildGameStints, type PlayAction } from '../stint-builder.js';
import type { Game } from '../types.js';

const game: Game = { game_id: 'g1', date: '2025-11-03', season: '2025-26', game_type: 'regular', home_team_id: 'h', away_team_id: 'a' };
const five = (t: string) => [1, 2, 3, 4, 5].map((n) => `${t}${n}`);

let seq = 0;
const act = (period: number, clock: string, kind: PlayAction['kind'], teamId: string, playerId: string, extra: Partial<PlayAction> = {}): PlayAction => ({
  seq: ++seq,
  period,
  elapsedSec: parseClock(clock, period <= 4 ? 720 : 300, 0),
  kind,
  teamId,
  playerId,
  ...extra,
});
const shot = (period: number, clock: string, teamId: string, playerId: string, made: boolean, points: 2 | 3 = 2) =>
  act(period, clock, 'shot', teamId, playerId, { made, points, x: 0, y: 5 });
const sub = (period: number, clock: string, teamId: string, out: string, into: string) =>
  act(period, clock, 'substitution', teamId, out, { playerInId: into });

const build = (actions: PlayAction[]) =>
  buildGameStints(NBAPlugin, {
    game,
    starters: new Map([[1, new Map([['h', five('h')], ['a', five('a')]])]]),
    actions,
    clockRules: NBA_CLOCK_RULES,
  });

const home = (b: ReturnType<typeof build>, period: number) => b.stints.filter((s) => s.period === period && s.offense_team_id === 'h');

describe('stint builder', () => {
  it('a substitution at the period start changes the starting lineup without a zero-length stint', () => {
    const b = build([sub(1, '12:00', 'h', 'h1', 'h6'), shot(1, '11:00', 'h', 'h6', true)]);
    const q1 = home(b, 1);
    expect(q1).toHaveLength(1);
    expect(q1[0]).toMatchObject({ start_sec: 0, duration_sec: 720, points: 2, possessions: 1 });
    expect(q1[0]!.offense_ids).toContain('h6');
    expect(q1[0]!.offense_ids).not.toContain('h1');
  });

  it('applies simultaneous and chained substitutions as one net change', () => {
    const b = build([sub(1, '6:00', 'h', 'h6', 'h7'), sub(1, '6:00', 'h', 'h1', 'h6'), sub(1, '6:00', 'a', 'a1', 'a6')]);
    const [before, after] = home(b, 1);
    expect(before).toMatchObject({ start_sec: 0, duration_sec: 360 });
    expect(after).toMatchObject({ start_sec: 360, duration_sec: 360 });
    expect(after!.offense_ids.sort()).toEqual(['h2', 'h3', 'h4', 'h5', 'h7']);
    expect(after!.defense_ids).toContain('a6');
  });

  it('rejects an impossible substitution and an off-floor actor', () => {
    expect(() => build([sub(1, '6:00', 'h', 'h9', 'h6')])).toThrow(/not on the floor/);
    expect(() => build([shot(1, '6:00', 'h', 'h9', true)])).toThrow(/not on the floor/);
    expect(() => build([shot(1, '5:00', 'h', 'h1', true), shot(1, '6:00', 'h', 'h1', true)])).toThrow(/back in time/);
  });

  it('keeps dead-ball free throws with the lineup that was on the floor at the foul', () => {
    const b = build([
      act(1, '6:00', 'free_throw', 'h', 'h1', { made: true }),
      sub(1, '6:00', 'h', 'h1', 'h6'),
      act(1, '6:00', 'free_throw', 'h', 'h1', { made: true }),
    ]);
    const [before, after] = home(b, 1);
    expect(before).toMatchObject({ fta: 2, ftm: 2, points: 2, possessions: 1 });
    expect(after).toMatchObject({ fta: 0, points: 0, score_diff: 2 });
  });

  it('counts possessions: and-one, offensive rebound, defensive rebound, turnover and buzzer miss', () => {
    const b = build([
      shot(1, '11:00', 'h', 'h1', true),
      act(1, '11:00', 'free_throw', 'h', 'h1', { made: true }),
      shot(1, '10:00', 'h', 'h2', false),
      act(1, '9:58', 'rebound', 'h', 'h3'),
      shot(1, '9:50', 'h', 'h3', false),
      act(1, '9:48', 'rebound', 'a', 'a3'),
      act(1, '9:30', 'turnover', 'a', 'a1'),
      shot(1, '0:00', 'h', 'h1', false, 3),
    ]);
    const [h] = home(b, 1);
    expect(h).toMatchObject({ possessions: 3, oreb: 1, points: 3, fga: 4, fgm: 1, fg3a: 1, fta: 1 });
    expect(b.stints.find((s) => s.offense_team_id === 'a')).toMatchObject({ possessions: 1, tov: 1 });
  });

  it('handles overtime: 5-minute period, clutch from its start, lineups carried over', () => {
    const b = build([shot(5, '5:00', 'h', 'h1', true)]);
    const ot = home(b, 5);
    expect(ot).toHaveLength(1);
    expect(ot[0]).toMatchObject({ start_sec: 0, duration_sec: 300, score_diff: 0 });
    expect(ot[0]!.context_flags).toContain('clutch');
    expect(b.warnings.length).toBeGreaterThan(0);
  });

  it('cuts at the clutch mark so only the final five minutes are flagged', () => {
    const b = build([shot(4, '5:30', 'h', 'h1', true), shot(4, '4:30', 'h', 'h2', true)]);
    const q4 = home(b, 4);
    expect(q4.map((s) => [s.start_sec, s.context_flags.includes('clutch'), s.points])).toEqual([
      [0, false, 0],
      [300, false, 2],
      [420, true, 2],
    ]);
  });

  it('derives playoffs, b2b, rest_adv and vs_top10 per perspective', () => {
    const games: Game[] = [
      { ...game, game_id: 'g0', date: '2025-11-02', home_team_id: 'h', away_team_id: 'c' },
      { ...game, game_type: 'playoffs' },
    ];
    const stint = build([shot(1, '11:00', 'h', 'h1', true)]).stints;
    const def = { ...stint[0]!, game_id: 'g0', offense_team_id: 'c', defense_team_id: 'h', points: 0 };
    const all = [def, ...stint];
    applySeasonFlags(NBAPlugin, games, all, { topN: 1 });
    const homeOff = all.find((s) => s.game_id === 'g1' && s.offense_team_id === 'h')!;
    expect(homeOff.context_flags).toEqual(expect.arrayContaining(['playoffs', 'b2b']));
    expect(homeOff.context_flags).not.toContain('rest_adv');
    // The best defense (lowest points allowed) is h, so h's opponent faces a top-1 defense.
    expect(homeOff.defense_context_flags).toContain('vs_top10_def');
    expect(homeOff.context_flags).not.toContain('vs_top10_def');
    expect(applySeasonFlags(NBAPlugin, games, build([]).stints)[0]).toMatch(/omitted/);
  });
});
