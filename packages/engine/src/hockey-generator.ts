import {
  HOCKEY_PLAYERS,
  HOCKEY_TEAMS,
  HOCKEY_ZONES,
  type PlayerMeta,
  type SportEvent,
  type Stint,
} from '@fulcrum/core';
import { writeParquetDataset, type WriteParquetResult } from './parquet-writer.js';
import { createSeededRng } from './random-ast.js';
import type { GenerateOptions, GeneratedDataset, WriteParquetOptions } from './generator.js';

/**
 * Seeded synthetic ice hockey league (ADR-0025): fictional teams and players, 5 skaters + goalie per
 * side, three 20-minute periods plus sudden-death overtime. It writes the canonical stint/event schema:
 * `points` = goals, `fga`/`fgm` = shot attempts / goals, `tov` = giveaways, `oreb` = rebounds, the
 * 3-point and free-throw columns are 0, and `expected_points` is cross-fitted xG.
 */
export const HOCKEY_DEFAULT_GAMES = 60;
export const HOCKEY_DEFAULT_SEED = 31_070_219;

const SEGMENT_SEC = 50;
const SEGMENTS_PER_PERIOD = 24;
const OT_SEGMENTS = 6;
/** Attacking-zone possessions per team per 60 minutes. */
const PACE_PER_60 = 100;
const XG_PRIOR_ATTEMPTS = 20;
const XG_FOLDS = 12;
const STRONG_DEFENCE: ReadonlySet<string> = new Set(['nfx', 'crm']);
const STRONG_OFFENCE: ReadonlySet<string> = new Set(['hcg', 'crm']);

/** True goal probability by zone for an average shooter against an average goalie. */
const ZONE_GOAL_PROB: Record<string, number> = {
  inner_slot: 0.16,
  high_slot: 0.085,
  left_circle: 0.06,
  right_circle: 0.06,
  left_point: 0.028,
  right_point: 0.028,
};

interface Skater extends PlayerMeta {
  usage: number;
  finishing: number;
  /** Multiplier applied to opponents' goal probability (< 1 = better). */
  suppression: number;
}

function roster(teamId: string): Skater[] {
  return HOCKEY_PLAYERS.filter((p) => p.teamId === teamId).map((p, i): Skater => {
    // Deterministic talent spread by roster slot (no RNG, so it never shifts the outcome stream).
    const k = (i * 7 + teamId.charCodeAt(0)) % 11;
    return {
      ...p,
      usage: p.position === 'D' ? 0.12 : p.position === 'G' ? 0 : i < 3 ? 0.28 : 0.2,
      finishing: 0.85 + k * 0.03 + (i === 1 ? 0.15 : 0),
      suppression: 0.96 + ((k * 3) % 11) * 0.008,
    };
  });
}

/** Zone mix by position, with planted teammate effects (the WOWY ground truth). */
function zoneWeights(shooter: Skater, onIce: ReadonlySet<string>): { weights: number[]; boost: number } {
  const order = ['inner_slot', 'high_slot', 'left_circle', 'right_circle', 'left_point', 'right_point'];
  const base = shooter.position === 'D' ? [0.04, 0.12, 0.1, 0.1, 0.32, 0.32] : [0.27, 0.24, 0.21, 0.21, 0.035, 0.035];
  const weights = order.map((_, i) => base[i]!);
  let boost = 1;
  if (shooter.id === 'tavio_brennholt') {
    if (onIce.has('oren_kastelvik')) {
      weights[0]! += 0.22;
      boost = 1.2;
    } else {
      weights[2]! += 0.08;
      weights[3]! += 0.08;
      boost = 0.9;
    }
  }
  if (shooter.id === 'joren_ashgrove' && !onIce.has('viggo_thornquist')) {
    weights[4]! += 0.15;
    weights[5]! += 0.15;
    boost = 0.85;
  }
  return { weights, boost };
}

function pickZone(weights: readonly number[], rng: () => number): string {
  let r = rng() * weights.reduce((a, w) => a + w, 0);
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i]!;
    if (r <= 0) return HOCKEY_ZONES[i]!.id;
  }
  return HOCKEY_ZONES[weights.length - 1]!.id;
}

/** Uniform point strictly inside the zone rectangle, so `classifyZone` agrees. */
function samplePoint(zoneId: string, rng: () => number): { x: number; y: number } {
  const box: Record<string, [number, number, number, number]> = {
    inner_slot: [-10.8, 1, 10.8, 19.8],
    high_slot: [-10.8, 20.2, 10.8, 39.8],
    left_circle: [-32, 4, -11.2, 39.8],
    right_circle: [11.2, 4, 32, 39.8],
    left_point: [-36, 40.2, -0.2, 62],
    right_point: [0.2, 40.2, 36, 62],
  };
  const [x0, y0, x1, y1] = box[zoneId]!;
  return { x: Number((x0 + rng() * (x1 - x0)).toFixed(2)), y: Number((y0 + rng() * (y1 - y0)).toFixed(2)) };
}

/** One of two lines / pairs, with an occasional swap so teammates appear with and without each other. */
function pickUnit(players: readonly Skater[], size: number, rng: () => number): Skater[] {
  const first = rng() < 0.55;
  const unit = (first ? players.slice(0, size) : players.slice(size)).slice();
  const other = first ? players.slice(size) : players.slice(0, size);
  if (rng() < 0.35) unit[Math.floor(rng() * size)] = other[Math.floor(rng() * size)]!;
  return unit;
}

function gameDate(gameIdx: number, totalGames: number): string {
  const start = Date.UTC(2025, 9, 8);
  const end = Date.UTC(2026, 3, 15);
  return new Date(start + (gameIdx / Math.max(1, totalGames - 1)) * (end - start)).toISOString().slice(0, 10);
}

/**
 * xG per shot and `expected_points` per stint, cross-fitted by game fold: the league zone rate and the
 * shooter's zone rate come from OTHER folds only (beta-binomial posterior mean). No RNG, no true talent,
 * no fitted intercept, so goaltending, defence and linemate effects land in actual-minus-expected.
 */
function applyExpectedGoals(stints: Stint[], events: SportEvent[]): void {
  const gameIds = [...new Set(events.map((e) => e.game_id))].sort();
  const folds = Math.max(1, Math.min(XG_FOLDS, gameIds.length));
  const foldOf = new Map(gameIds.map((g, i) => [g, i % folds]));
  type Counts = Map<string, { n: number; goals: number }>;
  const total: Counts = new Map();
  const byFold: Counts[] = Array.from({ length: folds }, () => new Map());
  const bump = (c: Counts, k: string, goal: number) => {
    const v = c.get(k) ?? { n: 0, goals: 0 };
    v.n += 1;
    v.goals += goal;
    c.set(k, v);
  };
  for (const e of events) {
    for (const k of [e.shot_zone, `${e.actor_id}|${e.shot_zone}`]) {
      bump(total, k, e.value);
      bump(byFold[foldOf.get(e.game_id)!]!, k, e.value);
    }
  }
  const held = (k: string, fold: number) => {
    const all = total.get(k) ?? { n: 0, goals: 0 };
    const own = byFold[fold]!.get(k) ?? { n: 0, goals: 0 };
    return { n: all.n - own.n, goals: all.goals - own.goals };
  };
  const perStint = new Map<string, number>();
  for (const e of events) {
    const fold = foldOf.get(e.game_id)!;
    const zone = held(e.shot_zone, fold);
    const league = zone.n > 0 ? zone.goals / zone.n : 0.07;
    const own = held(`${e.actor_id}|${e.shot_zone}`, fold);
    e.expected_value = Number(((own.goals + XG_PRIOR_ATTEMPTS * league) / (own.n + XG_PRIOR_ATTEMPTS)).toFixed(4));
    perStint.set(e.stint_id, (perStint.get(e.stint_id) ?? 0) + e.expected_value);
  }
  for (const s of stints) s.expected_points = Number((perStint.get(s.stint_id) ?? 0).toFixed(4));
}

export function generateHockeyDataset(options: GenerateOptions = {}): GeneratedDataset {
  const totalGames = options.games ?? HOCKEY_DEFAULT_GAMES;
  const rng = createSeededRng(options.seed ?? HOCKEY_DEFAULT_SEED);
  const rosters = new Map(HOCKEY_TEAMS.map((t) => [t.id, roster(t.id)]));
  const pairings: Array<[number, number]> = [[0, 1], [2, 3], [0, 2], [1, 3], [0, 3], [1, 2]];
  const stints: Stint[] = [];
  const events: SportEvent[] = [];

  for (let g = 0; g < totalGames; g++) {
    const gameId = `hky_2526_${String(g + 1).padStart(4, '0')}`;
    const date = gameDate(g, totalGames);
    const playoffs = g >= Math.floor(totalGames * 0.8);
    const [a, b] = pairings[g % pairings.length]!;
    const swap = Math.floor(g / pairings.length) % 2 === 1;
    const home = HOCKEY_TEAMS[swap ? b : a]!;
    const away = HOCKEY_TEAMS[swap ? a : b]!;
    const b2b = { [home.id]: !playoffs && rng() < 0.15, [away.id]: !playoffs && rng() < 0.15 };
    const goalie = new Map(
      [home.id, away.id].map((id) => [id, rosters.get(id)!.filter((p) => p.position === 'G')[rng() < 0.7 ? 0 : 1]!]),
    );
    const score: Record<string, number> = { [home.id]: 0, [away.id]: 0 };

    for (let period = 1; period <= 4; period++) {
      if (period === 4 && score[home.id] !== score[away.id]) break;
      const segments = period === 4 ? OT_SEGMENTS : SEGMENTS_PER_PERIOD;
      for (let seg = 0; seg < segments; seg++) {
        const startSec = seg * SEGMENT_SEC;
        const durationSec = 38 + Math.floor(rng() * 13);
        const lineups = new Map(
          [home.id, away.id].map((id) => {
            const players = rosters.get(id)!;
            const forwards = players.filter((p) => p.position !== 'D' && p.position !== 'G');
            const defence = players.filter((p) => p.position === 'D');
            return [id, [...pickUnit(forwards, 3, rng), ...pickUnit(defence, 2, rng), goalie.get(id)!]];
          }),
        );
        const startScore = { ...score };
        const flagsFor = (teamId: string, oppId: string): string[] => {
          const diff = Math.abs(startScore[teamId]! - startScore[oppId]!);
          const flags: string[] = [];
          if (period === 3 && diff >= 3) flags.push('blowout');
          if (diff <= 1 && (period === 4 || (period === 3 && startSec >= 900))) flags.push('late_close');
          if (diff <= 1) flags.push('close_game');
          if (playoffs) flags.push('playoffs');
          if (b2b[teamId]) flags.push('b2b');
          if (!b2b[teamId] && b2b[oppId]) flags.push('rest_adv');
          if (teamId === home.id) flags.push('home');
          if (STRONG_DEFENCE.has(oppId)) flags.push('vs_strong_def');
          if (STRONG_OFFENCE.has(oppId)) flags.push('vs_strong_off');
          return flags;
        };

        let scored = false;
        for (const [offId, defId] of [[home.id, away.id], [away.id, home.id]] as const) {
          const offence = lineups.get(offId)!;
          const defence = lineups.get(defId)!;
          const offIds = offence.map((p) => p.id);
          const defIds = defence.map((p) => p.id);
          const onIce = new Set(offIds);
          const flags = flagsFor(offId, defId);
          const scoreDiff = startScore[offId]! - startScore[defId]!;
          const stintId = `hk_st_${String(stints.length + 1).padStart(6, '0')}`;

          const expectedPoss = (durationSec / 3600) * PACE_PER_60;
          const possessions = Math.max(1, Math.floor(expectedPoss) + (rng() < expectedPoss % 1 ? 1 : 0));
          const suppression = defence.reduce((acc, p) => acc * p.suppression, 1);
          const usage = offence.reduce((acc, p) => acc + p.usage, 0);
          let goals = 0;
          let shots = 0;
          let giveaways = 0;
          let rebounds = 0;

          for (let p = 0; p < possessions; p++) {
            if (rng() < 0.42) {
              giveaways++;
              continue;
            }
            let ur = rng() * usage;
            let shooter = offence[0]!;
            for (const cand of offence) {
              ur -= cand.usage;
              if (ur <= 0) {
                shooter = cand;
                break;
              }
            }
            const mix = zoneWeights(shooter, onIce);
            const zoneId = pickZone(mix.weights, rng);
            const point = samplePoint(zoneId, rng);
            const goalProb = Math.min(0.6, ZONE_GOAL_PROB[zoneId]! * shooter.finishing * suppression * mix.boost);
            const goal = rng() < goalProb ? 1 : 0;
            shots++;
            goals += goal;
            if (!goal && rng() < 0.1) rebounds++;
            events.push({
              event_id: `hk_ev_${String(events.length + 1).padStart(7, '0')}`,
              stint_id: stintId,
              sport: 'hockey',
              game_id: gameId,
              game_date: date,
              season: '2025-26',
              period,
              team_id: offId,
              opponent_team_id: defId,
              actor_id: shooter.id,
              event_type: 'shot',
              x: point.x,
              y: point.y,
              value: goal,
              expected_value: 0, // filled by applyExpectedGoals once the season exists
              shot_zone: zoneId,
              offense_ids: offIds,
              defense_ids: defIds,
              score_diff: scoreDiff,
              context_flags: flags,
            });
          }

          score[offId] = score[offId]! + goals;
          scored ||= goals > 0;
          stints.push({
            stint_id: stintId,
            sport: 'hockey',
            game_id: gameId,
            game_date: date,
            season: '2025-26',
            period,
            start_sec: startSec,
            duration_sec: durationSec,
            offense_team_id: offId,
            defense_team_id: defId,
            offense_ids: offIds,
            defense_ids: defIds,
            possessions,
            points: goals,
            expected_points: 0,
            fga: shots,
            fgm: goals,
            fg3a: 0,
            fg3m: 0,
            fta: 0,
            ftm: 0,
            tov: giveaways,
            oreb: rebounds,
            score_diff: scoreDiff,
            context_flags: flags,
            defense_context_flags: flagsFor(defId, offId),
          });
        }
        if (period === 4 && scored) break;
      }
    }
  }

  applyExpectedGoals(stints, events);
  return { stints, events };
}

/** Generates the hockey league and persists it atomically, recording `sport: 'hockey'` in the manifest. */
export async function writeHockeyDatasetToParquet(
  dataDir: string,
  options: WriteParquetOptions = {},
): Promise<WriteParquetResult> {
  return writeParquetDataset(
    dataDir,
    {
      seed: options.seed ?? HOCKEY_DEFAULT_SEED,
      games: options.games ?? HOCKEY_DEFAULT_GAMES,
      sport: 'hockey',
      generate: () => ({ teams: HOCKEY_TEAMS, players: HOCKEY_PLAYERS, ...generateHockeyDataset(options) }),
    },
    options.signal,
  );
}
