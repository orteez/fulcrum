import { describe, expect, it } from 'vitest';
import {
  CalibrationError,
  computeChemistryGraphData,
  computeDeltaInference,
  computeOutlierFingerprint,
  buildCohortMetrics,
  estimateSigmas,
  luckWording,
  NBAPlugin,
  QueryASTSchema,
  simulateSigmaRecovery,
  SYNTHETIC_BASIS,
  type InferenceBasis,
  type PlayerLeagueBaseline,
  type RawTeamTotals,
} from '../index.js';

const UNCALIBRATED: InferenceBasis = { ...SYNTHETIC_BASIS, calibration: 'uncalibrated', calibrationNote: 'not measured here.' };

describe('estimateSigmas (ADR-0019 Amendment B)', () => {
  it('recovers a known per-possession truth, and only the measured sigma holds the 5% level', () => {
    const r = simulateSigmaRecovery({ seed: 11 });
    expect(Math.abs(r.errors.rating)).toBeLessThan(0.03);
    expect(Math.abs(r.errors.xRating)).toBeLessThan(0.03);
    expect(Math.abs(r.errors.pace)).toBeLessThan(0.04);
    expect(r.estimate.sigmas.netRating).toBeCloseTo(Math.SQRT2 * r.estimate.sigmas.rating, 10);
    expect(r.estimate.sigmas.xNetRating).toBeCloseTo(Math.SQRT2 * r.estimate.sigmas.xRating, 10);
    expect(r.falseFlagRateMeasured).toBeGreaterThan(0.03);
    expect(r.falseFlagRateMeasured).toBeLessThan(0.07);
    // Control: the synthetic constant on wider-spread data flags far too often.
    expect(r.falseFlagRateBuiltIn).toBeGreaterThan(0.1);
  });

  it('is deterministic and refuses too little data', () => {
    expect(simulateSigmaRecovery({ seed: 3, pairs: 10 }).estimate).toEqual(simulateSigmaRecovery({ seed: 3, pairs: 10 }).estimate);
    const stint = { gameId: 'g', period: 1, startSec: 0, durationSec: 30, possessions: 2, points: 2, expectedPoints: 2 };
    expect(() => estimateSigmas([stint], { regulationSec: 2880 })).toThrow(CalibrationError);
  });
});

const totals = (possessions: number, ptsPer100: number): RawTeamTotals => ({
  possessions,
  durationSec: possessions * 14,
  points: (possessions * ptsPer100) / 100,
  expectedPoints: possessions * 1.1,
  fga: possessions,
  fgm: possessions / 2,
  fg3a: possessions / 3,
  fg3m: possessions / 9,
  fta: possessions / 5,
  ftm: possessions / 7,
  tov: possessions / 8,
  oreb: possessions / 10,
});
const cohort = (poss: number, off: number, def: number) =>
  buildCohortMetrics({
    label: 'c',
    regulationSec: 2880,
    off: totals(poss, off),
    def: totals(poss, def),
    subjectRimAttempts: poss / 3,
    subjectTotalAttempts: poss,
  });

describe('uncalibrated constant-sigma inference is never flagged', () => {
  const cohortA = cohort(2000, 135, 100);
  const cohortB = cohort(2000, 100, 115);

  it('keeps delta, SE and interval but drops the test', () => {
    const calibrated = computeDeltaInference({ cohortA, cohortB, isOnOffSplit: true });
    const raw = computeDeltaInference({ cohortA, cohortB, isOnOffSplit: true, uncalibrated: true });
    for (const id of ['netRtg', 'offRtg', 'defRtg'] as const) {
      expect(calibrated.deltaHalos[id]).toMatchObject({ distinguishable: true, uncalibrated: false });
      const d = raw.deltaHalos[id];
      expect(d).toMatchObject({ distinguishable: false, uncalibrated: true, seMethod: 'constant_sigma', noData: false, p: 1, z: 0 });
      expect([d.delta, d.se, d.ciLow, d.ciHigh]).toEqual(
        [calibrated.deltaHalos[id].delta, calibrated.deltaHalos[id].se, calibrated.deltaHalos[id].ciLow, calibrated.deltaHalos[id].ciHigh],
      );
    }
    expect(raw.inference.excludedUncalibrated).toEqual(expect.arrayContaining(['netRtg', 'offRtg', 'defRtg']));
    expect(raw.inference.familySize).toBe(calibrated.inference.familySize - raw.inference.excludedUncalibrated.length);
    // Proportions carry their own counts, not a synthetic constant: still tested.
    expect(raw.deltaHalos.efgPct.uncalibrated).toBe(false);
    expect(raw.reliability).toBe('noisy');
  });

  it('still flags a game-clustered rating delta', () => {
    const rows = (off: number, def: number, prefix: string) =>
      Array.from({ length: 20 }, (_, g) => ({
        gameId: `${prefix}${g}`,
        offPts: off + (g % 3),
        offPoss: 100,
        defPts: def + (g % 2),
        defPoss: 100,
      }));
    const r = computeDeltaInference({
      cohortA,
      cohortB,
      clustersA: rows(135, 100, 'a'),
      clustersB: rows(100, 115, 'b'),
      isOnOffSplit: true,
      uncalibrated: true,
    });
    expect(r.deltaHalos.netRtg).toMatchObject({ seMethod: 'game_cluster', uncalibrated: false, distinguishable: true });
  });

  it('never flags a chemistry pair', () => {
    const players = ['p1', 'p2'].map((id) => ({
      id, sport: 'nba', name: id, shortName: id, teamId: 't', position: 'G', jersey: 1, aliases: [], archetype: '',
    }));
    const build = (inferenceBasis?: InferenceBasis) =>
      computeChemistryGraphData({
        ast: QueryASTSchema.parse({ version: 1, sport: 'nba', subjectPlayerId: 'p1' }),
        team: { id: 't', sport: 'nba', abbr: 'T', name: 'T', city: 'T', primaryColor: '', secondaryColor: '' },
        teamPlayers: players,
        teamBaseline: { offPoss: 4000, offPts: 4400, defPoss: 4000, defPts: 4400 },
        nodeStats: [],
        edgeStats: [{ playerA: 'p1', playerB: 'p2', offPoss: 2000, offPts: 2700, defPoss: 2000, defPts: 2000 }],
        queryTimeMs: 0,
        footnote: '',
        ...(inferenceBasis ? { inferenceBasis } : {}),
      });
    expect(build().edges[0]).toMatchObject({ distinguishable: true, uncalibrated: false });
    const raw = build(UNCALIBRATED);
    expect(raw.edges[0]).toMatchObject({ distinguishable: false, uncalibrated: true, netRtgDeltaP: null });
    expect(raw.edges[0]!.netRtgDeltaSE).toBeGreaterThan(0);
    expect(raw.inference).toMatchObject({ familySize: 0, discoveries: 0 });
    expect(raw.inference!.note).toContain('not measured here.');
  });

  it('gives constant-sigma fingerprint metrics a raw rank and no tier, and names the luck metric honestly', () => {
    const metrics = (net: number) =>
      ({ netRtg: net, offRtg: 100 + net, defRtg: 100, xNetRtg: net, xOffRtg: 100, xDefRtg: 100, pace: 100, tsPct: 0.55, efgPct: 0.5, luckOffDelta: net, shotShare: 0.2 }) as Record<string, number>;
    const league: PlayerLeagueBaseline[] = Array.from({ length: 10 }, (_, i) => ({
      playerId: `p${i}`,
      metrics: metrics(i - 5),
      sample: { possessions: 3000, fga: 2500, shots: 500 },
    }));
    const sample = { possessions: 3000, fga: 2500, shots: 500 };
    const fp = computeOutlierFingerprint(metrics(30), metrics(0), league, {
      plugin: NBAPlugin,
      sampleA: sample,
      sampleB: sample,
      uncalibrated: true,
      shotModel: { name: 'league-zone-prior', basis: 'league_average' },
    });
    const net = fp.items.find((i) => i.metricId === 'netRtg')!;
    expect(net).toMatchObject({ uncalibrated: true, tier: 'muted', shrinkage: 'raw_uncalibrated' });
    expect(net.shrunkPercentileA).toBe(net.percentileA);
    expect(fp.items.find((i) => i.metricId === 'tsPct')!.uncalibrated).toBe(false);
    expect(fp.items.find((i) => i.metricId === 'luckOffDelta')!.label).toBe('Shooting vs League Exp Δ');
    expect(fp.caveat).toContain('not calibrated');
  });

  it('calls only a shooter-adjusted model luck', () => {
    expect(luckWording({ name: null, basis: 'shooter_adjusted' }).warning).toBeNull();
    expect(luckWording({ name: 'league-zone-prior', basis: 'league_average' }).warning).toContain('shooting above league expectation');
    expect(luckWording({ name: null, basis: 'unknown' }).warning).toContain('unknown');
  });
});
