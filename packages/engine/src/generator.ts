import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { DEFAULT_LEAGUE_FT_PCT, NBAPlugin, regulationDurationSec, type SportEvent, type Stint } from '@fulcrum/core';
import { NBA_PLAYERS, NBA_TEAMS, PLAYER_MAP, type PlayerSimProfile } from './roster-data.js';
import {
  DATASET_FILES,
  DATASET_SCHEMA_VERSION,
  GENERATOR_VERSION,
  MANIFEST_FILE,
  SeedAbortedError,
  clearSeedInProgress,
  fsyncDir,
  fsyncFile,
  markSeedInProgress,
  sha256File,
  writeManifest,
  type DatasetManifest,
} from './dataset.js';

/** Regulation length from the NBA plugin (2880s); the generator is the NBA dataset writer. */
const NBA_REGULATION_SEC = regulationDurationSec(NBAPlugin);

/** Deterministic Mulberry32 PRNG */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Expected-value ("xPts") model (ADR-0019, amendment). The model is estimated ONLY from information
 * that is out of sample for the shot it scores, so "luck = actual - expected" is not leaked from
 * the generator's data-generating process:
 * - the league zone make rate and each shooter's per-zone make rate come from every OTHER game
 *   (leave-one-game-out), combined as a beta-binomial posterior mean with prior strength
 *   `XPTS_PRIOR_ATTEMPTS` centred on the league zone rate;
 * - context (clutch, garbage time, playoffs, back-to-back, rest advantage, vs top-10 defence/offence) enters
 *   as additive shifts ESTIMATED from the other games' cross-fitted residuals (`XPTS_CONTEXT_PRIOR`
 *   shrinkage), exactly as a fitted xPts model would learn them. They are never the generator's constants;
 * - it never reads the generator's true talent, lineup-chemistry shifts, defender impact or the true
 *   back-to-back / clutch penalties, and there is NO fitted intercept (the old intercept was the realised
 *   mean residual of the very shots it scored, so pooled luck was zero by construction). Whatever
 *   lineup / defender effects do to make rates lands in "luck", the honest reading of a
 *   shooter-zone-context xPts model;
 * - turnovers carry 0 expected points and free throws use `fta x league FT prior`.
 * None of this consumes RNG: generated shots, makes and points are bit-identical to earlier versions;
 * only `expected_value` / `expected_points` are (re)computed after the season exists.
 */
const XPTS_PRIOR_ATTEMPTS = 20;
/** Prior strength (in shots) of the estimated context shifts (shrinks a thin flag toward 0). */
const XPTS_CONTEXT_PRIOR = 50;
const XPTS_CONTEXT_FLAGS = ['clutch', 'garbage_time', 'playoffs', 'b2b', 'rest_adv', 'vs_top10_def', 'vs_top10_off'] as const;
const CLUTCH_FG_PENALTY = 0.02;

function sampleWeightedZone(weights: Record<string, number>, rng: () => number): string {
  const entries = Object.entries(weights);
  const total = entries.reduce((sum, [, w]) => sum + Math.max(0, w), 0);
  let r = rng() * total;
  for (const [zone, w] of entries) {
    r -= Math.max(0, w);
    if (r <= 0) return zone;
  }
  return 'atb_3';
}

function sampleCoordsForZone(zoneId: string, rng: () => number): { x: number; y: number } {
  const rimY = 4.75;
  switch (zoneId) {
    case 'rim': {
      const r = 0.5 + rng() * 3.1;
      const theta = -Math.PI * 0.45 + rng() * Math.PI * 1.9;
      return {
        x: clamp(r * Math.cos(theta), -3.8, 3.8),
        y: clamp(rimY + r * Math.sin(theta) * 0.8, 1.5, 8.2),
      };
    }
    case 'paint': {
      const x = (rng() * 2 - 1) * 7.2;
      const y = 8.6 + rng() * 9.8;
      return { x, y };
    }
    case 'mid_left': {
      const r = 10.5 + rng() * 11.2;
      const angle = Math.PI * 0.56 + rng() * Math.PI * 0.42;
      const x = clamp(r * Math.cos(angle), -21.2, -8.3);
      const y = clamp(rimY + r * Math.sin(angle), 2.5, 24.5);
      return { x, y };
    }
    case 'mid_right': {
      const r = 10.5 + rng() * 11.2;
      const angle = Math.PI * 0.02 + rng() * Math.PI * 0.42;
      const x = clamp(r * Math.cos(angle), 8.3, 21.2);
      const y = clamp(rimY + r * Math.sin(angle), 2.5, 24.5);
      return { x, y };
    }
    case 'corner_3_left':
      return { x: -24.3 + rng() * 2.1, y: 1.5 + rng() * 11.5 };
    case 'corner_3_right':
      return { x: 22.2 + rng() * 2.1, y: 1.5 + rng() * 11.5 };
    default: {
      const r = 24.2 + rng() * 4.5;
      const angle = Math.PI * 0.16 + rng() * Math.PI * 0.68;
      return {
        x: clamp(r * Math.cos(angle), -23.5, 23.5),
        y: clamp(rimY + r * Math.sin(angle), 15.0, 35.5),
      };
    }
  }
}

/**
 * Generates authentic lineup chemistry modifiers so WOWY Delta Court & Split Cards
 * exhibit realistic basketball interactions:
 * - Jokic + Murray: higher efficiency, more rim/paint harmony; without Gordon -> more mid-range/ATB3
 * - Curry without Draymond: shot diet shifts away from rim & corner 3s toward harder ATB 3s
 * - Tatum + White + Holiday: elite defensive rating suppression
 * - SGA + Chet: higher rim frequency & strong rim protection
 */
function applyTeammateShotDietModifiers(
  actor: PlayerSimProfile,
  teammates: Set<string>,
  baseWeights: Record<string, number>,
  baseXfg: Record<string, number>,
): { weights: Record<string, number>; xfg: Record<string, number>; offDelta: number; defDelta: number } {
  const weights = { ...baseWeights };
  const xfg = { ...baseXfg };
  let offDelta = 0;
  let defDelta = 0;

  if (actor.id === 'nikola_jokic') {
    if (teammates.has('jamal_murray')) {
      weights['rim'] = (weights['rim'] ?? 0) + 0.08;
      weights['paint'] = (weights['paint'] ?? 0) + 0.05;
      weights['atb_3'] = Math.max(0.05, (weights['atb_3'] ?? 0) - 0.07);
      weights['mid_left'] = Math.max(0.03, (weights['mid_left'] ?? 0) - 0.03);
      weights['mid_right'] = Math.max(0.03, (weights['mid_right'] ?? 0) - 0.03);
      xfg['rim'] = (xfg['rim'] ?? 0.7) + 0.03;
      xfg['atb_3'] = (xfg['atb_3'] ?? 0.37) + 0.025;
      offDelta += 4.2;
    } else {
      weights['mid_left'] = (weights['mid_left'] ?? 0) + 0.06;
      weights['mid_right'] = (weights['mid_right'] ?? 0) + 0.05;
      weights['atb_3'] = (weights['atb_3'] ?? 0) + 0.06;
      offDelta -= 2.2;
    }
    if (teammates.has('aaron_gordon')) {
      defDelta -= 1.8;
      offDelta += 1.5;
    } else {
      // Without AG's dunker-spot gravity, Jokic takes fewer easy rim seals & more perimeter looks
      weights['rim'] = Math.max(0.10, (weights['rim'] ?? 0) - 0.06);
      weights['atb_3'] = (weights['atb_3'] ?? 0) + 0.07;
      defDelta += 1.6;
    }
  }

  if (actor.id === 'stephen_curry') {
    if (teammates.has('draymond_green')) {
      weights['rim'] = (weights['rim'] ?? 0) + 0.08;
      weights['corner_3_left'] = (weights['corner_3_left'] ?? 0) + 0.05;
      weights['corner_3_right'] = (weights['corner_3_right'] ?? 0) + 0.05;
      weights['atb_3'] = Math.max(0.18, (weights['atb_3'] ?? 0) - 0.14);
      xfg['atb_3'] = (xfg['atb_3'] ?? 0.4) + 0.03;
      xfg['rim'] = (xfg['rim'] ?? 0.64) + 0.03;
      offDelta += 4.6;
      defDelta -= 3.0;
    } else {
      weights['atb_3'] = (weights['atb_3'] ?? 0) + 0.14;
      weights['mid_right'] = (weights['mid_right'] ?? 0) + 0.04;
      weights['rim'] = Math.max(0.08, (weights['rim'] ?? 0) - 0.08);
      xfg['atb_3'] = (xfg['atb_3'] ?? 0.4) - 0.025;
      offDelta -= 2.4;
      defDelta += 2.2;
    }
  }

  if (actor.id === 'jayson_tatum') {
    if (teammates.has('derrick_white') && teammates.has('jrue_holiday')) {
      weights['corner_3_left'] = (weights['corner_3_left'] ?? 0) + 0.05;
      weights['corner_3_right'] = (weights['corner_3_right'] ?? 0) + 0.05;
      weights['rim'] = (weights['rim'] ?? 0) + 0.05;
      weights['mid_left'] = Math.max(0.04, (weights['mid_left'] ?? 0) - 0.07);
      weights['mid_right'] = Math.max(0.04, (weights['mid_right'] ?? 0) - 0.06);
      offDelta += 2.8;
      defDelta -= 4.2;
    }
    if (!teammates.has('jaylen_brown')) {
      weights['atb_3'] = (weights['atb_3'] ?? 0) + 0.08;
      weights['rim'] = Math.max(0.12, (weights['rim'] ?? 0) - 0.05);
      offDelta -= 1.2;
    }
  }

  if (actor.id === 'shai_gilgeous_alexander') {
    if (teammates.has('chet_holmgren')) {
      weights['rim'] = (weights['rim'] ?? 0) + 0.09;
      weights['paint'] = (weights['paint'] ?? 0) + 0.04;
      weights['mid_left'] = Math.max(0.05, (weights['mid_left'] ?? 0) - 0.06);
      weights['mid_right'] = Math.max(0.05, (weights['mid_right'] ?? 0) - 0.05);
      xfg['rim'] = (xfg['rim'] ?? 0.69) + 0.03;
      offDelta += 3.1;
      defDelta -= 3.8;
    } else {
      weights['mid_left'] = (weights['mid_left'] ?? 0) + 0.06;
      weights['mid_right'] = (weights['mid_right'] ?? 0) + 0.06;
      weights['rim'] = Math.max(0.18, (weights['rim'] ?? 0) - 0.07);
    }
  }

  return { weights, xfg, offDelta, defDelta };
}

function pickLineup(teamPlayers: readonly PlayerSimProfile[], rng: () => number, isClutchOrPlayoffs: boolean): string[] {
  // Bias starters heavier in clutch/playoffs, rotate bench realistic minutes otherwise
  const scored = teamPlayers.map((p) => {
    const base = p.isStarter ? (isClutchOrPlayoffs ? 0.86 : 0.72) : isClutchOrPlayoffs ? 0.34 : 0.48;
    return { id: p.id, score: base + rng() * 0.62 };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 5).map((s) => s.id);
}

function formatGameDate(gameIdx: number, totalGames: number): string {
  const startMs = Date.UTC(2025, 9, 22); // 2025-10-22
  const endMs = Date.UTC(2026, 5, 10); // 2026-06-10
  const frac = gameIdx / Math.max(1, totalGames - 1);
  const d = new Date(startMs + frac * (endMs - startMs));
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/** Gaussian elimination with partial pivoting for a small dense system (the ridge keeps it non-singular). */
function solveLinearSystem(a: number[][], b: number[]): number[] {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r]![col]!) > Math.abs(m[pivot]![col]!)) pivot = r;
    [m[col], m[pivot]] = [m[pivot]!, m[col]!];
    const d = m[col]![col]!;
    if (Math.abs(d) < 1e-12) continue; // an all-zero (never observed) flag column: coefficient stays 0
    for (let r = col + 1; r < n; r++) {
      const f = m[r]![col]! / d;
      for (let c = col; c <= n; c++) m[r]![c]! -= f * m[col]![c]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let acc = m[i]![n]!;
    for (let j = i + 1; j < n; j++) acc -= m[i]![j]! * x[j]!;
    const d = m[i]![i]!;
    x[i] = Math.abs(d) < 1e-12 ? 0 : acc / d;
  }
  return x;
}

interface ShotCounts {
  zoneAtt: Map<string, number>;
  zoneMade: Map<string, number>;
  szAtt: Map<string, number>;
  szMade: Map<string, number>;
}

const newShotCounts = (): ShotCounts => ({ zoneAtt: new Map(), zoneMade: new Map(), szAtt: new Map(), szMade: new Map() });
const bumpCount = (m: Map<string, number>, k: string, by: number) => m.set(k, (m.get(k) ?? 0) + by);

/** Neutral make-probability priors for a zone with no training attempts at all (tiny datasets only). */
const NEUTRAL_MAKE_PROB = { two: 0.52, three: 0.36 };

/** Number of game folds for cross-fitting (capped by the number of games). */
const XPTS_FOLDS = 12;

/**
 * Fills `expected_value` (per shot) and `expected_points` (per stint) from out-of-sample information
 * only; see the XPTS notes above. Mutates in place and consumes no RNG.
 *
 * Cross-fitted by game fold: every shot's value is computed from data in OTHER folds only, and the
 * context regression behind it is itself fitted on residuals that were produced without that fold, so
 * no outcome of a shot's own game (or fold) reaches its expected value, even at second order.
 */
export function applyOutOfSampleExpectedValues(stints: Stint[], events: SportEvent[]): void {
  const key = (actor: string, zone: string) => `${actor}|${zone}`;
  const total = newShotCounts();
  const gameIds = [...new Set(events.map((e) => e.game_id))].sort();
  const folds = Math.max(1, Math.min(XPTS_FOLDS, gameIds.length));
  const foldOf = new Map(gameIds.map((g, i) => [g, i % folds]));
  const gameCounts = new Map<string, ShotCounts>();
  const foldCounts = Array.from({ length: folds }, newShotCounts);
  const addTo = (c: ShotCounts, zone: string, k: string, made: number) => {
    bumpCount(c.zoneAtt, zone, 1);
    bumpCount(c.zoneMade, zone, made);
    bumpCount(c.szAtt, k, 1);
    bumpCount(c.szMade, k, made);
  };
  for (const e of events) {
    const zone = e.shot_zone ?? '';
    const made = e.value > 0 ? 1 : 0;
    const k = key(e.actor_id, zone);
    let g = gameCounts.get(e.game_id);
    if (!g) {
      g = newShotCounts();
      gameCounts.set(e.game_id, g);
    }
    addTo(total, zone, k, made);
    addTo(g, zone, k, made);
    addTo(foldCounts[foldOf.get(e.game_id)!]!, zone, k, made);
  }

  /** total - sum(exclusions) for one counter; exclusions are whole folds / games that must not be seen. */
  const held = (pick: (c: ShotCounts) => Map<string, number>, k: string, exclude: readonly ShotCounts[]): number =>
    (pick(total).get(k) ?? 0) - exclude.reduce((acc, c) => acc + (pick(c).get(k) ?? 0), 0);

  const baseline = (e: SportEvent, exclude: readonly ShotCounts[]): number => {
    const zone = e.shot_zone ?? '';
    const zn = held((c) => c.zoneAtt, zone, exclude);
    const zm = held((c) => c.zoneMade, zone, exclude);
    const league = zn > 0 ? zm / zn : e.event_type === 'shot_3' ? NEUTRAL_MAKE_PROB.three : NEUTRAL_MAKE_PROB.two;
    const k = key(e.actor_id, zone);
    const n = held((c) => c.szAtt, k, exclude);
    const m = held((c) => c.szMade, k, exclude);
    return (m + XPTS_PRIOR_ATTEMPTS * league) / (n + XPTS_PRIOR_ATTEMPTS);
  };

  const P = XPTS_CONTEXT_FLAGS.length + 1;
  const design = (e: SportEvent): number[] => [1, ...XPTS_CONTEXT_FLAGS.map((f) => (e.context_flags.includes(f) ? 1 : 0))];
  const eventsByFold = Array.from({ length: folds }, () => [] as number[]);
  events.forEach((e, i) => eventsByFold[foldOf.get(e.game_id)!]!.push(i));

  const expected = new Float64Array(events.length);
  for (let f = 0; f < folds; f++) {
    const held0 = foldCounts[f]!;
    // Stage 2 inputs: residuals of the TRAINING shots, each scored with a baseline that excludes its own game AND fold f.
    const A = new Float64Array(P * P);
    const B = new Float64Array(P);
    for (let h = 0; h < folds; h++) {
      if (h === f) continue;
      for (const i of eventsByFold[h]!) {
        const e = events[i]!;
        const r = (e.value > 0 ? 1 : 0) - baseline(e, [held0, gameCounts.get(e.game_id)!]);
        const x = design(e);
        for (let u = 0; u < P; u++) {
          B[u]! += x[u]! * r;
          for (let v = 0; v < P; v++) A[u * P + v]! += x[u]! * x[v]!;
        }
      }
    }
    // Ridge on the flag coefficients only. The intercept absorbs the baseline's overall bias and is NOT applied;
    // flags are applied centred on their training means, so shifts redistribute value between contexts without
    // adding an overall level (no intercept in disguise) and overlapping flags are separated jointly.
    const a = Array.from({ length: P }, (_, u) =>
      Array.from({ length: P }, (_, v) => A[u * P + v]! + (u === v && u > 0 ? XPTS_CONTEXT_PRIOR : 0)),
    );
    const coef = solveLinearSystem(a, Array.from(B));
    const n0 = A[0]!;
    const means = Array.from({ length: P }, (_, u) => (u === 0 || n0 <= 0 ? 0 : A[u]! / n0));
    for (const i of eventsByFold[f]!) {
      const e = events[i]!;
      const x = design(e);
      let shift = 0;
      for (let u = 1; u < P; u++) shift += coef[u]! * (x[u]! - means[u]!);
      const prob = Math.min(0.98, Math.max(0.02, baseline(e, [held0]) + shift));
      expected[i] = Number((prob * (e.event_type === 'shot_3' ? 3 : 2)).toFixed(4));
    }
  }

  const stintExp = new Map<string, number>();
  events.forEach((e, i) => {
    e.expected_value = expected[i]!;
    stintExp.set(e.stint_id, (stintExp.get(e.stint_id) ?? 0) + e.expected_value);
  });
  for (const st of stints) {
    st.expected_points = Number(((stintExp.get(st.stint_id) ?? 0) + st.fta * DEFAULT_LEAGUE_FT_PCT).toFixed(4));
  }
}

export interface ExpectedValueDiagnostics {
  shooters: Array<{
    playerId: string;
    shots: number;
    /** Mean (value - expected_value) per shot, in points. */
    meanResidual: number;
    se: number;
    /** The shooter's TRUE expected points per shot from the generator profile (zone mix x zone xFG). */
    trueSkill: number;
  }>;
  /** Pooled mean residual per shot and its z-score (not circular: no fitted intercept). */
  pooledMean: number;
  pooledZ: number;
  /** Shot-weighted regression of mean residual on (trueSkill - league mean): ~0 when nothing leaks. */
  skillSlope: number;
  skillSlopeSe: number;
  /** The same slope for a zone-only control model (league zone rate, no shooter talent): ~1, so the check has power. */
  controlSkillSlope: number;
  /** Mean shooter z^2 of the residual (chi-square / df ~ 1 when only sampling noise remains). */
  meanShooterZ2: number;
  /** Shot-level regression slope of points on expected points: ~1 for a calibrated model. */
  calibrationSlope: number;
}

/**
 * Leakage / calibration diagnostics for `expected_value`. The generator's TRUE talent is used here only
 * to verify its absence from the expected values (tests and `pnpm eval`), never to build them.
 */
export function diagnoseExpectedValues(events: readonly SportEvent[]): ExpectedValueDiagnostics {
  const trueSkillOf = (id: string): number => {
    const p = PLAYER_MAP.get(id);
    if (!p) return 0;
    let wsum = 0;
    let acc = 0;
    for (const [zone, w] of Object.entries(p.zoneWeights)) {
      const isThree = NBAPlugin.getZoneById(zone)?.isThree ?? false;
      wsum += w;
      acc += w * (p.zoneXfg[zone] ?? 0) * (isThree ? 3 : 2);
    }
    return wsum > 0 ? acc / wsum : 0;
  };

  // League zone points per shot (full season) for the zone-only control.
  const zoneSum = new Map<string, { n: number; pts: number }>();
  for (const e of events) {
    const z = zoneSum.get(e.shot_zone ?? '') ?? { n: 0, pts: 0 };
    z.n++;
    z.pts += e.value;
    zoneSum.set(e.shot_zone ?? '', z);
  }
  const acc = new Map<string, { n: number; sum: number; sumSq: number; ctrlSum: number }>();
  let sx = 0;
  let sy = 0;
  let sxx2 = 0;
  let sxy2 = 0;
  let n = 0;
  let sum = 0;
  let sumSq = 0;
  for (const e of events) {
    const r = e.value - e.expected_value;
    const z = zoneSum.get(e.shot_zone ?? '')!;
    const ctrl = e.value - z.pts / z.n;
    const a = acc.get(e.actor_id) ?? { n: 0, sum: 0, sumSq: 0, ctrlSum: 0 };
    a.n++;
    a.sum += r;
    a.sumSq += r * r;
    a.ctrlSum += ctrl;
    acc.set(e.actor_id, a);
    n++;
    sum += r;
    sumSq += r * r;
    sx += e.expected_value;
    sy += e.value;
    sxx2 += e.expected_value * e.expected_value;
    sxy2 += e.expected_value * e.value;
  }
  const calibrationSlope = (sxy2 - (sx * sy) / n) / Math.max(sxx2 - (sx * sx) / n, 1e-12);
  const shooters = [...acc.entries()].map(([playerId, a]) => {
    const mean = a.sum / a.n;
    const variance = Math.max(a.sumSq / a.n - mean * mean, 1e-12);
    return { playerId, shots: a.n, meanResidual: mean, se: Math.sqrt(variance / a.n), trueSkill: trueSkillOf(playerId), ctrl: a.ctrlSum / a.n };
  });
  const totalShots = shooters.reduce((s2, x) => s2 + x.shots, 0);
  const meanSkill = shooters.reduce((s2, x) => s2 + x.shots * x.trueSkill, 0) / totalShots;
  const slopeOf = (ys: number[]) => {
    let sxy = 0;
    let sxx = 0;
    shooters.forEach((x, i) => {
      const dx = x.trueSkill - meanSkill;
      sxy += x.shots * dx * ys[i]!;
      sxx += x.shots * dx * dx;
    });
    return sxx > 0 ? sxy / sxx : 0;
  };
  const skillSlope = slopeOf(shooters.map((x) => x.meanResidual));
  const controlSkillSlope = slopeOf(shooters.map((x) => x.ctrl));
  // Slope SE from the WLS residual variance of the per-shooter means.
  let sxx = 0;
  shooters.forEach((x) => {
    sxx += x.shots * (x.trueSkill - meanSkill) ** 2;
  });
  let ssr = 0;
  shooters.forEach((x) => {
    const e = x.meanResidual - skillSlope * (x.trueSkill - meanSkill);
    ssr += x.shots * e * e;
  });
  const skillSlopeSe = sxx > 0 ? Math.sqrt(ssr / Math.max(shooters.length - 2, 1) / sxx) : 0;
  const pooledMean = sum / n;
  const pooledZ = pooledMean / Math.sqrt(Math.max(sumSq / n - pooledMean * pooledMean, 1e-12) / n);
  const meanShooterZ2 = shooters.reduce((s2, x) => s2 + (x.meanResidual / x.se) ** 2, 0) / shooters.length;
  return {
    shooters: shooters.map(({ ctrl: _ctrl, ...rest }) => rest),
    pooledMean,
    pooledZ,
    skillSlope,
    skillSlopeSe,
    controlSkillSlope,
    meanShooterZ2,
    calibrationSlope,
  };
}

export interface GeneratedDataset {
  stints: Stint[];
  events: SportEvent[];
}

const DEFAULT_GAMES = 168;
const DEFAULT_SEED = 20260421;

export interface GenerateOptions {
  games?: number;
  seed?: number;
}

export interface WriteParquetOptions extends GenerateOptions {
  /** Cancels the seed between phases; temp files are removed and `SeedAbortedError` is thrown. */
  signal?: AbortSignal;
}

/**
 * Generates a realistic, seeded synthetic NBA season + playoffs dataset
 * suitable for sub-100ms DuckDB WOWY queries, Delta Courts, and Luck Halos.
 */
export function generateNbaDataset(options: GenerateOptions = {}): GeneratedDataset {
  const totalGames = options.games ?? DEFAULT_GAMES;
  const rng = createRng(options.seed ?? DEFAULT_SEED);

  const rosterByTeam = new Map<string, PlayerSimProfile[]>();
  for (const team of NBA_TEAMS) {
    rosterByTeam.set(
      team.id,
      NBA_PLAYERS.filter((p) => p.teamId === team.id),
    );
  }

  const teamBaseDefTier = new Map<string, { top10Def: boolean; top10Off: boolean }>([
    ['den', { top10Def: false, top10Off: true }],
    ['bos', { top10Def: true, top10Off: true }],
    ['gsw', { top10Def: false, top10Off: true }],
    ['okc', { top10Def: true, top10Off: true }],
  ]);

  const stints: Stint[] = [];
  const events: SportEvent[] = [];

  let stintCounter = 0;
  let eventCounter = 0;

  for (let g = 0; g < totalGames; g++) {
    const gameId = `nba_2526_${String(g + 1).padStart(4, '0')}`;
    const gameDate = formatGameDate(g, totalGames);
    const isPlayoffs = g >= Math.floor(totalGames * 0.78);

    const homeTeam = NBA_TEAMS[g % NBA_TEAMS.length]!;
    const awayOffset = 1 + (Math.floor(g / NBA_TEAMS.length) % (NBA_TEAMS.length - 1));
    const awayTeam = NBA_TEAMS[(g + awayOffset) % NBA_TEAMS.length]!;

    const homeRoster = rosterByTeam.get(homeTeam.id)!;
    const awayRoster = rosterByTeam.get(awayTeam.id)!;

    const homeB2b = !isPlayoffs && rng() < 0.16;
    const awayB2b = !isPlayoffs && rng() < 0.16;
    const homeRestAdv = !isPlayoffs && !homeB2b && awayB2b;
    const awayRestAdv = !isPlayoffs && !awayB2b && homeB2b;

    const homeTier = teamBaseDefTier.get(homeTeam.id)!;
    const awayTier = teamBaseDefTier.get(awayTeam.id)!;

    let homeScore = 0;
    let awayScore = 0;

    // 4 quarters × ~9 two-lineup stint pairs (~72 stints/game -> ~12,100 stints across 168 games)
    for (let period = 1; period <= 4; period++) {
      const segments = 9;
      for (let seg = 0; seg < segments; seg++) {
        const startSec = seg * 80;
        const durationSec = 70 + Math.floor(rng() * 25);
        const absDiff = Math.abs(homeScore - awayScore);
        const isClutch = period === 4 && startSec >= 420 && absDiff <= 5;
        const isGarbage = period === 4 && startSec >= 300 && absDiff >= 18;

        const homeLineup = pickLineup(homeRoster, rng, isClutch || isPlayoffs);
        const awayLineup = pickLineup(awayRoster, rng, isClutch || isPlayoffs);

        const sides: Array<{
          offTeamId: string;
          defTeamId: string;
          offIds: string[];
          defIds: string[];
          isHome: boolean;
          scoreDiff: number;
          b2b: boolean;
          restAdv: boolean;
          vsTop10Def: boolean;
          vsTop10Off: boolean;
          defB2b: boolean;
          defRestAdv: boolean;
          defVsTop10Def: boolean;
          defVsTop10Off: boolean;
        }> = [
          {
            offTeamId: homeTeam.id,
            defTeamId: awayTeam.id,
            offIds: homeLineup,
            defIds: awayLineup,
            isHome: true,
            scoreDiff: homeScore - awayScore,
            b2b: homeB2b,
            restAdv: homeRestAdv,
            vsTop10Def: awayTier.top10Def,
            vsTop10Off: awayTier.top10Off,
            defB2b: awayB2b,
            defRestAdv: awayRestAdv,
            defVsTop10Def: homeTier.top10Def,
            defVsTop10Off: homeTier.top10Off,
          },
          {
            offTeamId: awayTeam.id,
            defTeamId: homeTeam.id,
            offIds: awayLineup,
            defIds: homeLineup,
            isHome: false,
            scoreDiff: awayScore - homeScore,
            b2b: awayB2b,
            restAdv: awayRestAdv,
            vsTop10Def: homeTier.top10Def,
            vsTop10Off: homeTier.top10Off,
            defB2b: homeB2b,
            defRestAdv: homeRestAdv,
            defVsTop10Def: awayTier.top10Def,
            defVsTop10Off: awayTier.top10Off,
          },
        ];

        for (const side of sides) {
          stintCounter++;
          const stintId = `st_${String(stintCounter).padStart(6, '0')}`;

          const contextFlags: string[] = [];
          if (isPlayoffs) contextFlags.push('playoffs');
          if (isClutch) contextFlags.push('clutch');
          if (isGarbage) contextFlags.push('garbage_time');
          if (side.b2b) contextFlags.push('b2b');
          if (side.restAdv) contextFlags.push('rest_adv');
          if (side.vsTop10Def) contextFlags.push('vs_top10_def');
          if (side.vsTop10Off) contextFlags.push('vs_top10_off');

          const defenseContextFlags: string[] = [];
          if (isPlayoffs) defenseContextFlags.push('playoffs');
          if (isClutch) defenseContextFlags.push('clutch');
          if (isGarbage) defenseContextFlags.push('garbage_time');
          if (side.defB2b) defenseContextFlags.push('b2b');
          if (side.defRestAdv) defenseContextFlags.push('rest_adv');
          if (side.defVsTop10Def) defenseContextFlags.push('vs_top10_def');
          if (side.defVsTop10Off) defenseContextFlags.push('vs_top10_off');

          const offSet = new Set(side.offIds);
          const offProfiles = side.offIds
            .map((id) => PLAYER_MAP.get(id))
            .filter((p): p is PlayerSimProfile => p !== undefined);
          const defProfiles = side.defIds
            .map((id) => PLAYER_MAP.get(id))
            .filter((p): p is PlayerSimProfile => p !== undefined);

          // Lineup pace calibrated near 96-103 poss/48m
          const paceBase = isPlayoffs ? 95.5 : isClutch ? 94.0 : 99.5;
          const paceNoise = (rng() - 0.5) * 8;
          const possFloat = (durationSec / NBA_REGULATION_SEC) * (paceBase + paceNoise);
          const possessions = Math.max(1, Math.round(possFloat));

          // Team-level defensive suppression from defenders on court
          const defRatingShift = defProfiles.reduce((acc, p) => acc + p.defImpact * 0.42, 0);
          const offRatingShift = offProfiles.reduce((acc, p) => acc + p.offImpact * 0.35, 0);
          const ctxPenalty = (side.b2b ? -1.4 : 0) + (side.restAdv ? 1.2 : 0) + (side.vsTop10Def ? -2.1 : 0);

          let stintPts = 0;
          let fga = 0;
          let fgm = 0;
          let fg3a = 0;
          let fg3m = 0;
          let fta = 0;
          let ftm = 0;
          let tov = 0;
          let oreb = 0;

          const totalUsage = offProfiles.reduce((acc, p) => acc + p.usage, 0);

          for (let p = 0; p < possessions; p++) {
            const roll = rng();
            if (roll < 0.125) {
              // A turnover scores 0 and is expected to score 0 (no phantom expected points).
              tov++;
              continue;
            }
            // Pick shooter weighted by usage
            let ur = rng() * totalUsage;
            let shooter = offProfiles[0]!;
            for (const cand of offProfiles) {
              ur -= cand.usage;
              if (ur <= 0) {
                shooter = cand;
                break;
              }
            }

            const mod = applyTeammateShotDietModifiers(
              shooter,
              offSet,
              shooter.zoneWeights,
              shooter.zoneXfg,
            );

            // Free-throw trip (~11% of non-TOV possessions)
            if (rng() < 0.115) {
              fta += 2;
              const ftPct = 0.78 + (shooter.offImpact > 4 ? 0.06 : 0);
              const makes = (rng() < ftPct ? 1 : 0) + (rng() < ftPct ? 1 : 0);
              ftm += makes;
              stintPts += makes;
              continue;
            }

            const zoneId = sampleWeightedZone(mod.weights, rng);
            const zoneDef = NBAPlugin.getZoneById(zoneId);
            const isThree = zoneDef?.isThree ?? false;
            const coords = sampleCoordsForZone(zoneId, rng);

            const baseZoneXfg = mod.xfg[zoneId] ?? (isThree ? 0.36 : 0.48);
            const envAdj = (offRatingShift + defRatingShift + ctxPenalty + mod.offDelta) * 0.0022;
            // True make probability (drives outcomes; unchanged so the RNG stream is identical).
            const trueFgProb = clamp(baseZoneXfg + envAdj, 0.22, 0.80);
            const actualFgProb = clamp(trueFgProb + shooter.luckBias + (isClutch ? -CLUTCH_FG_PENALTY : 0), 0.18, 0.84);

            const made = rng() < actualFgProb;
            const pts = made ? (isThree ? 3 : 2) : 0;

            fga++;
            if (made) fgm++;
            if (isThree) {
              fg3a++;
              if (made) fg3m++;
            }
            if (!made && rng() < 0.24) {
              oreb++;
            }

            stintPts += pts;

            eventCounter++;
            events.push({
              event_id: `ev_${String(eventCounter).padStart(7, '0')}`,
              stint_id: stintId,
              sport: 'nba',
              game_id: gameId,
              game_date: gameDate,
              season: '2025-26',
              period,
              team_id: side.offTeamId,
              opponent_team_id: side.defTeamId,
              actor_id: shooter.id,
              event_type: isThree ? 'shot_3' : 'shot_2',
              x: Number(coords.x.toFixed(2)),
              y: Number(coords.y.toFixed(2)),
              value: pts,
              expected_value: 0, // filled by applyOutOfSampleExpectedValues once the season exists
              shot_zone: zoneId,
              offense_ids: side.offIds,
              defense_ids: side.defIds,
              score_diff: side.scoreDiff,
              context_flags: contextFlags,
            });
          }

          if (side.isHome) homeScore += stintPts;
          else awayScore += stintPts;

          stints.push({
            stint_id: stintId,
            sport: 'nba',
            game_id: gameId,
            game_date: gameDate,
            season: '2025-26',
            period,
            start_sec: startSec,
            duration_sec: durationSec,
            offense_team_id: side.offTeamId,
            defense_team_id: side.defTeamId,
            offense_ids: side.offIds,
            defense_ids: side.defIds,
            possessions,
            points: stintPts,
            expected_points: 0, // filled by applyOutOfSampleExpectedValues

            fga,
            fgm,
            fg3a,
            fg3m,
            fta,
            ftm,
            tov,
            oreb,
            score_diff: side.scoreDiff,
            context_flags: contextFlags,
            defense_context_flags: defenseContextFlags,
          });
        }
      }
    }
  }

  applyOutOfSampleExpectedValues(stints, events);

  return { stints, events };
}

function sqlEscape(value: string): string {
  return value.replace(/'/g, "''");
}

function sqlStringArray(arr: readonly string[]): string {
  return `[${arr.map((v) => `'${sqlEscape(v)}'`).join(', ')}]`;
}

export interface WriteParquetResult {
  dataDir: string;
  stintsCount: number;
  eventsCount: number;
  playersCount: number;
  teamsCount: number;
  files: Record<string, number>;
  manifest: DatasetManifest;
}

/**
 * Generates synthetic NBA data and persists it as native Parquet files via DuckDB.
 *
 * Crash-safe (ADR-0017): every file is first written into a private `.seed-<pid>-*` temp dir inside
 * `dataDir`, then renamed into place, and `MANIFEST.json` (sizes + sha256) is written LAST. A kill at
 * any point leaves either the previous valid dataset or no manifest, never a torn `events.parquet`
 * that looks valid.
 */
export async function writeDatasetToParquet(
  dataDir: string,
  options: WriteParquetOptions = {},
): Promise<WriteParquetResult> {
  const { signal } = options;
  const checkAbort = () => {
    if (signal?.aborted) throw new SeedAbortedError();
  };
  fs.mkdirSync(dataDir, { recursive: true });
  checkAbort();
  const tmpDir = path.join(dataDir, `.seed-${process.pid}-${randomBytes(4).toString('hex')}`);
  fs.mkdirSync(tmpDir);
  // Everything after the temp dir exists (including DuckDB startup) lives inside the try so the dir is always removed.
  let instance: DuckDBInstance | undefined;
  let conn: DuckDBConnection | undefined;

  try {
    const { stints, events } = generateNbaDataset(options);
    checkAbort();
    instance = await DuckDBInstance.create(':memory:');
    conn = await instance.connect();
    await conn.run(`
      CREATE TABLE teams (
        id VARCHAR, sport VARCHAR, abbr VARCHAR, name VARCHAR, city VARCHAR,
        primaryColor VARCHAR, secondaryColor VARCHAR
      );
      CREATE TABLE players (
        id VARCHAR, sport VARCHAR, name VARCHAR, shortName VARCHAR, teamId VARCHAR,
        position VARCHAR, jersey INTEGER, aliases VARCHAR[], archetype VARCHAR
      );
      CREATE TABLE stints (
        stint_id VARCHAR, sport VARCHAR, game_id VARCHAR, game_date VARCHAR, season VARCHAR,
        period INTEGER, start_sec DOUBLE, duration_sec DOUBLE,
        offense_team_id VARCHAR, defense_team_id VARCHAR,
        offense_ids VARCHAR[], defense_ids VARCHAR[],
        possessions DOUBLE, points DOUBLE, expected_points DOUBLE,
        fga INTEGER, fgm INTEGER, fg3a INTEGER, fg3m INTEGER,
        fta INTEGER, ftm INTEGER, tov INTEGER, oreb INTEGER,
        score_diff INTEGER, context_flags VARCHAR[], defense_context_flags VARCHAR[]
      );
      CREATE TABLE events (
        event_id VARCHAR, stint_id VARCHAR, sport VARCHAR, game_id VARCHAR, game_date VARCHAR,
        season VARCHAR, period INTEGER, team_id VARCHAR, opponent_team_id VARCHAR,
        actor_id VARCHAR, event_type VARCHAR,
        x DOUBLE, y DOUBLE, value DOUBLE, expected_value DOUBLE,
        shot_zone VARCHAR, offense_ids VARCHAR[], defense_ids VARCHAR[],
        score_diff INTEGER, context_flags VARCHAR[]
      );
    `);

    const teamValues = NBA_TEAMS.map(
      (t) =>
        `('${sqlEscape(t.id)}','${sqlEscape(t.sport)}','${sqlEscape(t.abbr)}','${sqlEscape(t.name)}','${sqlEscape(t.city)}','${sqlEscape(t.primaryColor)}','${sqlEscape(t.secondaryColor)}')`,
    ).join(',');
    await conn.run(`INSERT INTO teams VALUES ${teamValues}`);

    const playerValues = NBA_PLAYERS.map(
      (p) =>
        `('${sqlEscape(p.id)}','${sqlEscape(p.sport)}','${sqlEscape(p.name)}','${sqlEscape(p.shortName)}','${sqlEscape(p.teamId)}','${sqlEscape(p.position)}',${p.jersey},${sqlStringArray(p.aliases)},'${sqlEscape(p.archetype)}')`,
    ).join(',');
    await conn.run(`INSERT INTO players VALUES ${playerValues}`);

    const BATCH = 500;
    for (let i = 0; i < stints.length; i += BATCH) {
      checkAbort();
      const slice = stints.slice(i, i + BATCH);
      const rows = slice
        .map(
          (s) =>
            `('${s.stint_id}','${s.sport}','${s.game_id}','${s.game_date}','${s.season}',${s.period},${s.start_sec},${s.duration_sec},'${s.offense_team_id}','${s.defense_team_id}',${sqlStringArray(s.offense_ids)},${sqlStringArray(s.defense_ids)},${s.possessions},${s.points},${s.expected_points},${s.fga},${s.fgm},${s.fg3a},${s.fg3m},${s.fta},${s.ftm},${s.tov},${s.oreb},${s.score_diff},${sqlStringArray(s.context_flags)},${sqlStringArray(s.defense_context_flags ?? s.context_flags)})`,
        )
        .join(',');
      await conn.run(`INSERT INTO stints VALUES ${rows}`);
    }

    for (let i = 0; i < events.length; i += BATCH) {
      checkAbort();
      const slice = events.slice(i, i + BATCH);
      const rows = slice
        .map(
          (e) =>
            `('${e.event_id}','${e.stint_id}','${e.sport}','${e.game_id}','${e.game_date}','${e.season}',${e.period},'${e.team_id}','${e.opponent_team_id}','${e.actor_id}','${e.event_type}',${e.x},${e.y},${e.value},${e.expected_value},'${e.shot_zone}',${sqlStringArray(e.offense_ids)},${sqlStringArray(e.defense_ids)},${e.score_diff},${sqlStringArray(e.context_flags)})`,
        )
        .join(',');
      await conn.run(`INSERT INTO events VALUES ${rows}`);
    }

    const files: Record<string, number> = {};
    const hashes: Record<string, { bytes: number; sha256: string }> = {};
    for (const name of DATASET_FILES) {
      checkAbort();
      const table = name.replace('.parquet', '');
      const tmpFile = path.join(tmpDir, name);
      await conn.run(`COPY ${table} TO '${sqlEscape(tmpFile)}' (FORMAT PARQUET, COMPRESSION ZSTD)`);
      fsyncFile(tmpFile);
      const bytes = fs.statSync(tmpFile).size;
      files[name] = bytes;
      hashes[name] = { bytes, sha256: sha256File(tmpFile) };
    }
    checkAbort();

    const manifest: DatasetManifest = {
      schemaVersion: DATASET_SCHEMA_VERSION,
      generatorVersion: GENERATOR_VERSION,
      source: 'synthetic',
      seed: options.seed ?? DEFAULT_SEED,
      games: options.games ?? DEFAULT_GAMES,
      createdAt: new Date().toISOString(),
      counts: {
        teams: NBA_TEAMS.length,
        players: NBA_PLAYERS.length,
        stints: stints.length,
        events: events.length,
      },
      files: hashes,
    };

    // Commit phase (synchronous: no await, so no abort point can interleave and tear it).
    // Marker first so a crash in here is recognisable as "our own interrupted seed" and auto-recovered.
    markSeedInProgress(dataDir);
    fs.rmSync(path.join(dataDir, MANIFEST_FILE), { force: true });
    for (const name of DATASET_FILES) {
      fs.renameSync(path.join(tmpDir, name), path.join(dataDir, name));
    }
    // Persist the renames BEFORE the manifest names them (and the manifest write fsyncs the dir again).
    fsyncDir(dataDir);
    writeManifest(dataDir, manifest);
    clearSeedInProgress(dataDir);

    return {
      dataDir,
      stintsCount: stints.length,
      eventsCount: events.length,
      playersCount: NBA_PLAYERS.length,
      teamsCount: NBA_TEAMS.length,
      files,
      manifest,
    };
  } finally {
    conn?.closeSync();
    instance?.closeSync();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
