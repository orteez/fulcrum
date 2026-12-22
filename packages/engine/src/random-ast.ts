import {
  DEFAULT_SPORT_ID,
  getSportPlugin,
  QueryASTSchema,
  type FilterNode,
  type PlayerMeta,
  type QueryAST,
  type SportPlugin,
} from '@fulcrum/core';

/** Small deterministic PRNG (mulberry32) so property tests and eval gates are reproducible. */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RANGE_FIELDS = ['score_diff', 'period', 'duration_sec', 'possessions'] as const;
const DATES = ['2025-11-15', '2025-12-31', '2026-02-01', '2026-03-15', '2026-04-20'] as const;

/** Mostly includes the generators' season, sometimes one a single-season dataset does not have. */
const SEASON_SETS = [['2025-26'], ['2024-25', '2025-26'], ['2025-26', '2026-27'], ['2024-25']] as const;

function pick<T>(items: readonly T[], rng: () => number): T {
  return items[Math.floor(rng() * items.length)]!;
}

function shuffled<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function randomLeaf(players: readonly PlayerMeta[], rng: () => number, plugin: SportPlugin): FilterNode {
  const fuzz = plugin.fuzz;
  const kind = Math.floor(rng() * 5);
  if (kind === 0) {
    return { type: 'context', flag: pick(fuzz.contextFlags, rng), value: rng() < 0.6 };
  }
  if (kind === 1) {
    const field = pick(RANGE_FIELDS, rng);
    const base =
      field === 'score_diff'
        ? Math.round((rng() - 0.5) * fuzz.scoreDiff.spread)
        : field === 'period'
          ? 1 + Math.floor(rng() * plugin.regulationPeriods)
          : field === 'duration_sec'
            ? fuzz.durationSec.min + Math.floor(rng() * fuzz.durationSec.spread)
            : 1 + Math.floor(rng() * fuzz.possessions.spread);
    const span =
      field === 'score_diff'
        ? fuzz.scoreDiff.span
        : field === 'period'
          ? 2
          : field === 'duration_sec'
            ? fuzz.durationSec.span
            : fuzz.possessions.span;
    const mode = Math.floor(rng() * 3);
    return {
      type: 'range',
      field,
      ...(mode !== 1 ? { min: base } : {}),
      ...(mode !== 0 ? { max: base + span } : {}),
    };
  }
  if (kind === 4) {
    return { type: 'season', seasons: [...pick(SEASON_SETS, rng)] };
  }
  if (kind === 2) {
    const n = 1 + Math.floor(rng() * 2);
    return {
      type: 'lineup',
      side: rng() < 0.5 ? 'team' : 'opponent',
      op: pick(['has_all', 'has_any', 'not_has_any'] as const, rng),
      playerIds: shuffled(players, rng).slice(0, n).map((p) => p.id),
    };
  }
  const a = pick(DATES, rng);
  const b = pick(DATES, rng);
  const [start, end] = a <= b ? [a, b] : [b, a];
  const mode = Math.floor(rng() * 3);
  return { type: 'date_range', ...(mode !== 1 ? { start } : {}), ...(mode !== 0 ? { end } : {}) };
}

function randomFilter(
  players: readonly PlayerMeta[],
  rng: () => number,
  depth: number,
  plugin: SportPlugin,
): FilterNode {
  if (depth <= 0 || rng() < 0.35) return randomLeaf(players, rng, plugin);
  if (rng() < 0.25) return { type: 'not', child: randomFilter(players, rng, depth - 1, plugin) };
  const n = 1 + Math.floor(rng() * 3);
  return {
    type: 'group',
    op: rng() < 0.5 ? 'AND' : 'OR',
    children: Array.from({ length: n }, () => randomFilter(players, rng, depth - 1, plugin)),
  };
}

/** Deterministic random valid QueryASTs (random subject, WOWY sets, nested AND/OR/NOT filter trees). */
export function generateRandomAsts(seed: number, count: number, players: readonly PlayerMeta[]): QueryAST[] {
  // The roster's sport decides the flag vocabulary and value ranges.
  const plugin = getSportPlugin(players[0]?.sport ?? DEFAULT_SPORT_ID);
  const rng = createSeededRng(seed);
  const asts: QueryAST[] = [];
  for (let i = 0; i < count; i++) {
    const subject = pick(players, rng);
    const mates = shuffled(
      players.filter((p) => p.teamId === subject.teamId && p.id !== subject.id),
      rng,
    );
    const nWith = Math.floor(rng() * 3);
    const nWithout = Math.floor(rng() * 3);
    const withIds = mates.slice(0, nWith).map((p) => p.id);
    const withoutIds = mates.slice(nWith, nWith + nWithout).map((p) => p.id);
    asts.push(
      QueryASTSchema.parse({
        version: 1,
        sport: plugin.id,
        subjectPlayerId: subject.id,
        wowy: { withIds, withoutIds },
        filter: rng() < 0.85 ? randomFilter(players, rng, 2, plugin) : undefined,
        minPossessions: 10,
        customMetrics: [],
      }),
    );
  }
  return asts;
}
