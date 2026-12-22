import type { SportPlugin, Stint } from '@fulcrum/core';
import { IngestError, type Game, type IngestEvent } from './types.js';

/** One play-by-play row, already parsed. `elapsedSec` counts from the start of the period. */
export interface PlayAction {
  seq: number;
  period: number;
  elapsedSec: number;
  kind: 'shot' | 'free_throw' | 'turnover' | 'rebound' | 'substitution';
  teamId: string;
  /** Actor; the player leaving the floor for a substitution. May be empty for team rebounds. */
  playerId?: string;
  /** Substitutions only: the player entering. */
  playerInId?: string;
  made?: boolean;
  /** Shot attempt value (2 or 3). */
  points?: 2 | 3;
  x?: number;
  y?: number;
}

/** In-game context flag decided from clock and margin, evaluated at stint start. Supplied by the adapter. */
export interface ClockFlagRule {
  flag: string;
  /** Applies in the last `lastSec` seconds of a period... */
  lastSec: number;
  /** ...of the final regulation period only, or of it and every overtime. */
  includeOvertime: boolean;
  matches(absScoreDiff: number): boolean;
}

export interface GameInput {
  game: Game;
  /** Lineups at the start of a period, keyed by period then team id. Missing periods carry over. */
  starters: Map<number, Map<string, string[]>>;
  actions: PlayAction[];
  clockRules: readonly ClockFlagRule[];
}

export interface BuiltGame {
  stints: Stint[];
  events: IngestEvent[];
  warnings: string[];
  /** Shots whose recorded value contradicted the coordinate zone and decided it (ADR-0029). */
  rezoned: number;
}

export function periodLengthSec(plugin: SportPlugin, period: number): number {
  return period <= plugin.regulationPeriods ? plugin.periodDurationSec : plugin.overtimePeriodDurationSec;
}

interface Segment {
  start: number;
  end: number;
  lineups: Map<string, string[]>;
  openedBy: 'period' | 'sub' | 'clock_rule';
  actions: PlayAction[];
}

interface Totals {
  possessions: number;
  points: number;
  fga: number;
  fgm: number;
  fg3a: number;
  fg3m: number;
  fta: number;
  ftm: number;
  tov: number;
  oreb: number;
}

const zero = (): Totals => ({ possessions: 0, points: 0, fga: 0, fgm: 0, fg3a: 0, fg3m: 0, fta: 0, ftm: 0, tov: 0, oreb: 0 });

const copyLineups = (m: Map<string, string[]>) => new Map([...m].map(([k, v]) => [k, [...v]]));

const sameClock = (a: PlayAction, b: PlayAction) => a.elapsedSec === b.elapsedSec;

/**
 * Cuts one period into constant-lineup segments. Substitutions at one clock time are applied as a
 * net change; a free-throw trip interrupted by substitutions stays with the lineup that was on the
 * floor when the trip was awarded.
 */
function segmentPeriod(
  plugin: SportPlugin,
  gameId: string,
  period: number,
  start: Map<string, string[]>,
  actions: readonly PlayAction[],
  clockRules: readonly ClockFlagRule[],
): Segment[] {
  const length = periodLengthSec(plugin, period);
  const where = `game ${gameId} period ${period}`;
  const boundaries = [
    ...new Set(
      clockRules
        .filter((r) => (r.includeOvertime ? period >= plugin.regulationPeriods : period === plugin.regulationPeriods))
        .map((r) => length - r.lastSec)
        .filter((t) => t > 0 && t < length),
    ),
  ].sort((a, b) => a - b);

  const segments: Segment[] = [{ start: 0, end: length, lineups: copyLineups(start), openedBy: 'period', actions: [] }];
  const current = () => segments[segments.length - 1]!;
  const cut = (at: number, openedBy: Segment['openedBy']) => {
    const prev = current();
    prev.end = at;
    segments.push({ start: at, end: length, lineups: copyLineups(prev.lineups), openedBy, actions: [] });
  };
  const advanceTo = (t: number) => {
    while (boundaries.length > 0 && boundaries[0]! <= t) {
      const b = boundaries.shift()!;
      if (b > current().start) cut(b, 'clock_rule');
    }
  };

  let last = 0;
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i]!;
    if (a.elapsedSec < 0 || a.elapsedSec > length) throw new IngestError(`${where}: seq ${a.seq} clock is outside the period`);
    if (a.elapsedSec < last) throw new IngestError(`${where}: seq ${a.seq} goes back in time`);
    last = a.elapsedSec;
    advanceTo(a.elapsedSec);

    if (a.kind !== 'substitution') {
      const seg = current();
      const previous = segments[segments.length - 2];
      const deadBall =
        a.kind === 'free_throw' &&
        seg.openedBy === 'sub' &&
        seg.start === a.elapsedSec &&
        previous?.lineups.get(a.teamId)?.includes(a.playerId ?? '') === true;
      (deadBall ? previous : seg).actions.push(a);
      continue;
    }

    // Gather every consecutive substitution at this clock and apply the net change.
    const batch = [a];
    while (actions[i + 1]?.kind === 'substitution' && sameClock(actions[i + 1]!, a)) batch.push(actions[++i]!);
    if (a.elapsedSec > current().start) cut(a.elapsedSec, 'sub');
    const seg = current();
    // Rows already credited to this (so far zero-length) segment belong to the lineup before the change.
    if (seg.actions.length > 0) {
      const previous = segments[segments.length - 2];
      for (const act of seg.actions) {
        if (!previous?.lineups.get(act.teamId)?.includes(act.playerId ?? '') && act.kind !== 'rebound') {
          throw new IngestError(`${where}: seq ${act.seq} happens between two substitutions at the same clock`);
        }
        previous?.actions.push(act);
      }
      seg.actions = [];
    }
    if (seg.openedBy !== 'period') seg.openedBy = 'sub';

    for (const teamId of new Set(batch.map((s) => s.teamId))) {
      const lineup = seg.lineups.get(teamId);
      if (!lineup) throw new IngestError(`${where}: substitution for unknown team ${teamId}`);
      const net = new Map<string, number>();
      for (const s of batch.filter((b) => b.teamId === teamId)) {
        if (!s.playerId || !s.playerInId) throw new IngestError(`${where}: seq ${s.seq} substitution needs both players`);
        net.set(s.playerId, (net.get(s.playerId) ?? 0) - 1);
        net.set(s.playerInId, (net.get(s.playerInId) ?? 0) + 1);
      }
      let next = [...lineup];
      for (const [player, delta] of net) {
        if (delta === 0) continue;
        const on = lineup.includes(player);
        if (delta === -1 && on) next = next.filter((p) => p !== player);
        else if (delta === 1 && !on) next.push(player);
        else throw new IngestError(`${where}: substitution at ${a.elapsedSec}s is impossible for ${player} (${on ? 'already on' : 'not on'} the floor)`);
      }
      seg.lineups.set(teamId, next);
    }
  }
  advanceTo(length);

  // A zero-length tail (substitution at the buzzer) cannot be a stint.
  const tail = current();
  if (tail.start >= length && segments.length > 1) {
    const previous = segments[segments.length - 2]!;
    for (const act of tail.actions) {
      if (!previous.lineups.get(act.teamId)?.includes(act.playerId ?? '') && act.kind !== 'rebound') {
        throw new IngestError(`${where}: seq ${act.seq} is credited to a lineup that played no time`);
      }
      previous.actions.push(act);
    }
    segments.pop();
  }
  return segments;
}

/**
 * Credits box-score totals and possessions to segments. A possession is counted where it ends: a
 * turnover, a made shot without an and-one, a made last free throw, or a miss not rebounded by the
 * shooting team (defensive rebound, other team's next play, or period end).
 */
function accumulate(segments: readonly Segment[], teams: readonly string[]): Array<Map<string, Totals>> {
  const totals = segments.map(() => new Map(teams.map((t) => [t, zero()])));
  const flat = segments
    .flatMap((s, segment) => s.actions.map((action) => ({ action, segment })))
    .sort((a, b) => a.action.seq - b.action.seq);

  for (let i = 0; i < flat.length; i++) {
    const { action: a, segment } = flat[i]!;
    if (a.kind === 'rebound' || a.kind === 'substitution') continue;
    const t = totals[segment]!.get(a.teamId)!;
    const next = flat[i + 1]?.action;
    const tripContinues = next?.kind === 'free_throw' && next.teamId === a.teamId && sameClock(next, a);
    const missEnds = (): boolean => {
      if (!next) return true;
      if (next.kind === 'rebound') {
        if (next.teamId === a.teamId) {
          t.oreb += 1;
          return false;
        }
        return true;
      }
      // Without a rebound row, a further play by the same team means it kept the ball.
      return next.teamId !== a.teamId;
    };

    if (a.kind === 'turnover') {
      t.tov += 1;
      t.possessions += 1;
    } else if (a.kind === 'shot') {
      t.fga += 1;
      if (a.points === 3) t.fg3a += 1;
      if (a.made) {
        t.fgm += 1;
        if (a.points === 3) t.fg3m += 1;
        t.points += a.points ?? 2;
        if (!tripContinues) t.possessions += 1;
      } else if (!tripContinues && missEnds()) t.possessions += 1;
    } else {
      t.fta += 1;
      if (a.made) {
        t.ftm += 1;
        t.points += 1;
      }
      if (!tripContinues && (a.made || missEnds())) t.possessions += 1;
    }
  }
  return totals;
}

/** Builds paired (home offense, away offense) stints and shot events for one game. */
export function buildGameStints(plugin: SportPlugin, input: GameInput): BuiltGame {
  const { game, clockRules } = input;
  const teams = [game.home_team_id, game.away_team_id] as const;
  const warnings: string[] = [];
  let rezoned = 0;
  const stints: Stint[] = [];
  const events: IngestEvent[] = [];
  const actions = [...input.actions].sort((a, b) => a.period - b.period || a.seq - b.seq);
  for (const a of actions) {
    if (!teams.includes(a.teamId)) throw new IngestError(`game ${game.game_id}: seq ${a.seq} names team ${a.teamId}, which is not playing`);
  }
  const lastPeriod = Math.max(plugin.regulationPeriods, ...actions.map((a) => a.period), ...input.starters.keys());
  const score = new Map<string, number>(teams.map((t) => [t, 0]));
  let lineups = new Map<string, string[]>();
  const knownFlags = new Set(plugin.contextFlags.map((f) => f.id));

  const assertLineup = (ids: readonly string[] | undefined, teamId: string, where: string) => {
    if (!ids || ids.length !== plugin.teamSize || new Set(ids).size !== ids.length) {
      throw new IngestError(`${where}: team ${teamId} needs ${plugin.teamSize} distinct players on the floor`);
    }
  };

  for (let period = 1; period <= lastPeriod; period++) {
    const listed = input.starters.get(period);
    const start = new Map(teams.map((t) => [t, [...(listed?.get(t) ?? lineups.get(t) ?? [])]]));
    const where = `game ${game.game_id} period ${period}`;
    for (const t of teams) {
      assertLineup(start.get(t), t, `${where} start`);
      if (period > 1 && !listed?.get(t)) warnings.push(`${where}: no starters for ${t}; carried over the previous lineup`);
    }
    const segments = segmentPeriod(plugin, game.game_id, period, start, actions.filter((a) => a.period === period), clockRules);
    lineups = segments[segments.length - 1]!.lineups;
    const totals = accumulate(segments, teams);

    segments.forEach((seg, index) => {
      const duration = seg.end - seg.start;
      if (duration <= 0) {
        if (seg.actions.length > 0) throw new IngestError(`${where}: plays credited to a lineup that played no time`);
        return;
      }
      const margin = Math.abs(score.get(teams[0])! - score.get(teams[1])!);
      const flags = clockRules
        .filter(
          (r) =>
            knownFlags.has(r.flag) &&
            (r.includeOvertime ? period >= plugin.regulationPeriods : period === plugin.regulationPeriods) &&
            seg.start >= periodLengthSec(plugin, period) - r.lastSec &&
            r.matches(margin),
        )
        .map((r) => r.flag);

      for (const [side, offense] of teams.entries()) {
        const defense = teams[1 - side]!;
        const offIds = seg.lineups.get(offense)!;
        const defIds = seg.lineups.get(defense)!;
        assertLineup(offIds, offense, where);
        const stintId = `st_${game.game_id}_${period}_${index}_${side === 0 ? 'h' : 'a'}`;
        const scoreDiff = score.get(offense)! - score.get(defense)!;
        stints.push({
          stint_id: stintId,
          sport: plugin.id,
          game_id: game.game_id,
          game_date: game.date,
          season: game.season,
          period,
          start_sec: seg.start,
          duration_sec: duration,
          offense_team_id: offense,
          defense_team_id: defense,
          offense_ids: [...offIds],
          defense_ids: [...defIds],
          ...totals[index]!.get(offense)!,
          expected_points: 0,
          score_diff: scoreDiff,
          context_flags: [...flags],
          defense_context_flags: [...flags],
        });
        for (const a of seg.actions) {
          if (a.teamId !== offense || a.kind === 'rebound') continue;
          if (!a.playerId || !offIds.includes(a.playerId)) {
            throw new IngestError(`${where}: seq ${a.seq} player ${a.playerId || '(none)'} is not on the floor for ${offense}`);
          }
          if (a.kind !== 'shot') continue;
          if (a.x === undefined || a.y === undefined || a.points === undefined) {
            throw new IngestError(`${where}: seq ${a.seq} shot needs x, y and points`);
          }
          const fromCoordinates = plugin.classifyZone(a.x, a.y);
          if (plugin.getZoneById(fromCoordinates)?.isThree !== (a.points === 3)) rezoned += 1;
          events.push({
            event_id: `ev_${game.game_id}_${a.seq}`,
            stint_id: stintId,
            sport: plugin.id,
            game_id: game.game_id,
            game_date: game.date,
            season: game.season,
            period,
            team_id: offense,
            opponent_team_id: defense,
            actor_id: a.playerId,
            event_type: a.points === 3 ? 'shot_3' : 'shot_2',
            x: a.x,
            y: a.y,
            value: a.made ? a.points : 0,
            expected_value: 0,
            // The recorded value settles the two/three question; the coordinates only place the shot.
            shot_zone: plugin.classifyZone(a.x, a.y, a.points === 3),
            offense_ids: [...offIds],
            defense_ids: [...defIds],
            score_diff: scoreDiff,
            context_flags: [...flags],
            // Dead-ball rows at a segment edge are clamped so the event stays inside its stint window.
            event_sec: Math.min(seg.end, Math.max(seg.start, a.elapsedSec)),
          });
        }
      }
      // Score moves after both sides are written: score_diff is the margin at stint start.
      for (const t of teams) score.set(t, score.get(t)! + totals[index]!.get(t)!.points);
    });
  }
  return { stints, events, warnings, rezoned };
}
