export interface ShotInput {
  gameId: string;
  actorId: string;
  zone: string;
  /** Points the attempt is worth (2 or 3). */
  attemptValue: number;
  made: boolean;
}

/**
 * Expected points per shot. Contract (ADR-0019 rule 25): the value of a shot may use only
 * information that is out of sample for it, never its own outcome or a generator's truth.
 */
export interface ShotQualityModel {
  name: string;
  version: string;
  /**
   * Whether an expected value knows who is shooting. False means actual minus expected includes shooting
   * talent and is never called "luck" (ADR-0024 Amendment A).
   */
  shooterTalent: boolean;
  estimate(shots: readonly ShotInput[]): number[];
}

/** Prior strength in shots, and the neutral make probabilities it centres on. */
const PRIOR_ATTEMPTS = 20;
const NEUTRAL: Record<number, number> = { 2: 0.52, 3: 0.36 };
const MAX_FOLDS = 10;

/**
 * Default model: league make rate per (zone, attempt value), cross-fitted by game fold and shrunk to
 * a fixed neutral prior. No shooter talent and no context, so both land in "luck".
 */
export const leagueZonePrior: ShotQualityModel = {
  name: 'league-zone-prior',
  version: '1.0.0',
  shooterTalent: false,
  estimate(shots) {
    const games = [...new Set(shots.map((s) => s.gameId))].sort();
    const folds = Math.max(1, Math.min(MAX_FOLDS, games.length));
    const foldOf = new Map(games.map((g, i) => [g, i % folds]));
    const key = (s: ShotInput) => `${s.zone}|${s.attemptValue}`;
    type Counts = Map<string, [made: number, attempts: number]>;
    const total: Counts = new Map();
    const perFold: Counts[] = Array.from({ length: folds }, () => new Map());
    for (const s of shots) {
      for (const m of [total, perFold[foldOf.get(s.gameId)!]!]) {
        const [made, att] = m.get(key(s)) ?? [0, 0];
        m.set(key(s), [made + (s.made ? 1 : 0), att + 1]);
      }
    }
    return shots.map((s) => {
      const [allMade, allAtt] = total.get(key(s))!;
      const [ownMade, ownAtt] = perFold[foldOf.get(s.gameId)!]!.get(key(s))!;
      const prior = NEUTRAL[s.attemptValue] ?? 0.45;
      const p = (allMade - ownMade + PRIOR_ATTEMPTS * prior) / (allAtt - ownAtt + PRIOR_ATTEMPTS);
      return Number((p * s.attemptValue).toFixed(4));
    });
  },
};
