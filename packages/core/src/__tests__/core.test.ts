import { describe, expect, it, vi } from 'vitest';
import {
  astToFilterChips,
  classifyNbaShotZone,
  compileNaturalLanguageToAst,
  compileNaturalLanguageWithLlm,
  computeChemistryGraphData,
  computeConfidenceHalo,
  computeDeltaCourtData,
  computeEmpiricalPercentile,
  computeLineupContinuityBands,
  computeOutlierFingerprint,
  decodeAstFromUrlParam,
  encodeAstToUrlParam,
  evaluateCustomMetricExpression,
  GOLDEN_NL_CASES,
  NL_AMBIGUITY_FIXTURE_PLAYERS,
  NL_TRANSPARENCY_CASES,
  applyNlSuggestion,
  NBAPlugin,
  QueryASTSchema,
  validateCustomMetricExpression,
  type FingerprintMetricId,
  type PlayerMeta,
  type StintRibbonSegment,
  type TeamMeta,
} from '../index.js';

const MOCK_PLAYERS: PlayerMeta[] = [
  { id: 'nikola_jokic', sport: 'nba', name: 'Nikola Jokic', shortName: 'Jokic', teamId: 'den', position: 'C', jersey: 15, aliases: ['joker', 'nikola'], archetype: 'Hub' },
  { id: 'jamal_murray', sport: 'nba', name: 'Jamal Murray', shortName: 'Murray', teamId: 'den', position: 'PG', jersey: 27, aliases: ['jamal'], archetype: 'Guard' },
  { id: 'aaron_gordon', sport: 'nba', name: 'Aaron Gordon', shortName: 'Gordon', teamId: 'den', position: 'PF', jersey: 32, aliases: ['ag'], archetype: 'Wing' },
  { id: 'michael_porter_jr', sport: 'nba', name: 'Michael Porter Jr.', shortName: 'MPJ', teamId: 'den', position: 'SF', jersey: 1, aliases: ['mpj', 'porter'], archetype: 'Spacer' },
  { id: 'jayson_tatum', sport: 'nba', name: 'Jayson Tatum', shortName: 'Tatum', teamId: 'bos', position: 'SF', jersey: 0, aliases: ['jt'], archetype: 'Wing' },
  { id: 'jaylen_brown', sport: 'nba', name: 'Jaylen Brown', shortName: 'Brown', teamId: 'bos', position: 'SG', jersey: 7, aliases: ['jb'], archetype: 'Wing' },
  { id: 'derrick_white', sport: 'nba', name: 'Derrick White', shortName: 'White', teamId: 'bos', position: 'SG', jersey: 9, aliases: ['dwhite'], archetype: 'Guard' },
  { id: 'jrue_holiday', sport: 'nba', name: 'Jrue Holiday', shortName: 'Holiday', teamId: 'bos', position: 'PG', jersey: 4, aliases: ['jrue'], archetype: 'Guard' },
  { id: 'kristaps_porzingis', sport: 'nba', name: 'Kristaps Porzingis', shortName: 'Porzingis', teamId: 'bos', position: 'C', jersey: 8, aliases: ['kp'], archetype: 'Big' },
  { id: 'stephen_curry', sport: 'nba', name: 'Stephen Curry', shortName: 'Curry', teamId: 'gsw', position: 'PG', jersey: 30, aliases: ['steph', 'chef'], archetype: 'Guard' },
  { id: 'draymond_green', sport: 'nba', name: 'Draymond Green', shortName: 'Draymond', teamId: 'gsw', position: 'PF', jersey: 23, aliases: ['dray'], archetype: 'Anchor' },
  { id: 'andrew_wiggins', sport: 'nba', name: 'Andrew Wiggins', shortName: 'Wiggins', teamId: 'gsw', position: 'SF', jersey: 22, aliases: ['wiggs'], archetype: 'Wing' },
  { id: 'jonathan_kuminga', sport: 'nba', name: 'Jonathan Kuminga', shortName: 'Kuminga', teamId: 'gsw', position: 'PF', jersey: 0, aliases: ['jk'], archetype: 'Wing' },
  { id: 'shai_gilgeous_alexander', sport: 'nba', name: 'Shai Gilgeous-Alexander', shortName: 'SGA', teamId: 'okc', position: 'PG', jersey: 2, aliases: ['sga', 'shai'], archetype: 'Guard' },
  { id: 'jalen_williams', sport: 'nba', name: 'Jalen Williams', shortName: 'JDub', teamId: 'okc', position: 'SF', jersey: 8, aliases: ['jdub'], archetype: 'Wing' },
  { id: 'chet_holmgren', sport: 'nba', name: 'Chet Holmgren', shortName: 'Chet', teamId: 'okc', position: 'C', jersey: 7, aliases: ['holmgren'], archetype: 'Big' },
  { id: 'luguentz_dort', sport: 'nba', name: 'Luguentz Dort', shortName: 'Dort', teamId: 'okc', position: 'SG', jersey: 5, aliases: ['lu dort'], archetype: 'Wing' },
  { id: 'alex_caruso', sport: 'nba', name: 'Alex Caruso', shortName: 'Caruso', teamId: 'okc', position: 'SG', jersey: 9, aliases: ['ac'], archetype: 'Guard' },
];

describe('@fulcrum/core', () => {
  it('round-trips QueryAST losslessly through URL base64url codec', () => {
    const ast = QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] },
      filter: {
        type: 'group',
        op: 'AND',
        children: [
          { type: 'context', flag: 'garbage_time', value: false },
          { type: 'range', field: 'score_diff', min: -10, max: 10 },
        ],
      },
      minPossessions: 150,
      customMetrics: [{ id: 'luckGap', label: 'Luck Gap', expression: 'offRtg - xOffRtg', format: 'signed' }],
      meta: { nlQuery: 'Jokic w/ Murray w/o Gordon' },
    });

    const encoded = encodeAstToUrlParam(ast);
    const decoded = decodeAstFromUrlParam(encoded);
    expect(decoded).toEqual(ast);
    expect(decodeAstFromUrlParam('not-valid-base64!!!')).toBeNull();
  });

  it('safely evaluates custom metric expressions and blocks invalid identifiers', () => {
    const val = evaluateCustomMetricExpression('(offRtg - xOffRtg) * 2', {
      offRtg: 120,
      defRtg: 112,
      netRtg: 8,
      xOffRtg: 116.5,
      xDefRtg: 113,
      xNetRtg: 3.5,
      pace: 99,
      tsPct: 0.62,
      efgPct: 0.58,
      rimFreq: 0.31,
      threeFreq: 0.34,
      possessions: 500,
      luckOffDelta: 3.5,
      luckNetDelta: 4.5,
    });
    expect(val).toBeCloseTo(7, 6);
    expect(validateCustomMetricExpression('netRtg - xNetRtg').valid).toBe(true);
    expect(validateCustomMetricExpression('process.exit(1)').valid).toBe(false);
    expect(validateCustomMetricExpression('offRtg + unknownVar').valid).toBe(false);
  });

  it('classifies NBA half-court shot zones accurately', () => {
    expect(classifyNbaShotZone(0, 5)).toBe('rim');
    expect(classifyNbaShotZone(2, 12)).toBe('paint');
    expect(classifyNbaShotZone(-14, 12)).toBe('mid_left');
    expect(classifyNbaShotZone(14, 12)).toBe('mid_right');
    expect(classifyNbaShotZone(-23.2, 6)).toBe('corner_3_left');
    expect(classifyNbaShotZone(23.2, 6)).toBe('corner_3_right');
    expect(classifyNbaShotZone(0, 30)).toBe('atb_3');
  });

  it('computes Delta Court shift vectors and Confidence Halos', () => {
    const data = computeDeltaCourtData({
      plugin: NBAPlugin,
      cohortAZones: [
        { zoneId: 'rim', attempts: 400, makes: 280, points: 560, expectedPoints: 520, isThree: false },
        { zoneId: 'atb_3', attempts: 200, makes: 80, points: 240, expectedPoints: 220, isThree: true },
        { zoneId: 'mid_left', attempts: 100, makes: 40, points: 80, expectedPoints: 90, isThree: false },
      ],
      cohortBZones: [
        { zoneId: 'rim', attempts: 200, makes: 120, points: 240, expectedPoints: 250, isThree: false },
        { zoneId: 'atb_3', attempts: 350, makes: 120, points: 360, expectedPoints: 370, isThree: true },
        { zoneId: 'mid_left', attempts: 150, makes: 60, points: 120, expectedPoints: 130, isThree: false },
      ],
      centroidA: { x: 0, y: 12, count: 700 },
      centroidB: { x: -2, y: 18, count: 700 },
    });

    expect(data.shiftVectors.length).toBeGreaterThan(0);
    expect(data.shiftVectors[0]?.toZoneId).toBe('rim');
    expect(data.centroidShift?.distanceFt).toBeCloseTo(Math.hypot(2, -6), 5);
    // Zones nobody shot from are NO DATA (null), never "scored 0".
    const corner = data.zones.find((z) => z.zoneId === 'corner_3_left')!;
    expect(corner.noData).toBe(true);
    expect(corner.withPps).toBeNull();
    expect(corner.ppsDelta).toBeNull();
    expect(corner.luckDeltaWith).toBeNull();
    expect(corner.freqSignificant).toBe(false);

    const haloNoisy = computeConfidenceHalo(118, 114, 60, 'rating');
    const haloHigh = computeConfidenceHalo(118, 114, 600, 'rating');
    expect(haloNoisy.reliability).toBe('noisy');
    expect(haloHigh.reliability).toBe('high');
    expect(haloNoisy.ciHalfWidth).toBeGreaterThan(haloHigh.ciHalfWidth);
    expect(haloNoisy.luckDelta).toBeCloseTo(4, 6);
    // Constant-sigma SE: 112 / sqrt(n)
    expect(haloHigh.se).toBeCloseTo(112 / Math.sqrt(600), 9);
    expect(haloHigh.seMethod).toBe('constant_sigma');
  });

  it('projects QueryAST into interactive filter chips', () => {
    const ast = QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] },
      filter: { type: 'context', flag: 'garbage_time', value: false },
      minPossessions: 150,
      customMetrics: [],
    });
    const chips = astToFilterChips(ast, MOCK_PLAYERS, NBAPlugin);
    expect(chips.map((c) => c.kind)).toEqual([
      'subject',
      'with_player',
      'without_player',
      'context',
      'min_possessions',
    ]);
  });

  it('passes EVERY golden NL case (exact; no 95% slack)', () => {
    let passed = 0;
    const failures: string[] = [];
    for (const tc of GOLDEN_NL_CASES) {
      const res = compileNaturalLanguageToAst(tc.query, MOCK_PLAYERS, NBAPlugin);
      const ast = res.ast;
      const ok =
        ast !== null &&
        res.state === 'clear' &&
        res.unmatched.length === 0 &&
        ast.subjectPlayerId === tc.expected.subjectPlayerId &&
        JSON.stringify(ast.wowy.withIds) === JSON.stringify(tc.expected.withIds) &&
        JSON.stringify(ast.wowy.withoutIds) === JSON.stringify(tc.expected.withoutIds) &&
        ast.minPossessions === tc.expected.minPossessions &&
        JSON.stringify(ast.filter) === JSON.stringify(tc.expected.filter);
      if (ok) passed++;
      else {
        failures.push(
          `${tc.id}: state=${res.state} unmatched=${JSON.stringify(res.unmatched)} got ${JSON.stringify({ s: ast?.subjectPlayerId, w: ast?.wowy, min: ast?.minPossessions, f: ast?.filter })}`,
        );
      }
    }
    const accuracy = passed / GOLDEN_NL_CASES.length;
    expect(failures).toEqual([]);
    expect(accuracy).toBeGreaterThanOrEqual(0.95);
  });

  it('computes Outlier Fingerprint percentiles with inverted DefRtg polarity', () => {
    expect(computeEmpiricalPercentile(100, [100, 105, 110, 115, 120], true)).toBe(99);
    expect(computeEmpiricalPercentile(120, [100, 105, 110, 115, 120], true)).toBe(20);

    const mk = (v: number): Record<FingerprintMetricId, number> => ({
      netRtg: v,
      offRtg: 110 + v,
      defRtg: 110 - v,
      xNetRtg: v,
      xOffRtg: 110 + v,
      xDefRtg: 110 - v,
      pace: 98 + v * 0.2,
      tsPct: 0.55 + v * 0.005,
      efgPct: 0.52 + v * 0.005,
      luckOffDelta: v * 0.1,
      shotShare: 0.18 + v * 0.004,
      rimFreq: 0.25,
      paintFreq: 0.15,
      midFreq: 0.15,
      corner3Freq: 0.1,
      atb3Freq: 0.35,
    });

    const baselines = [-6, -3, 0, 3, 6, 9].map((v, i) => ({
      playerId: `p${i}`,
      metrics: mk(v),
    }));

    const fp = computeOutlierFingerprint(mk(9), mk(0), baselines);
    expect(fp.items.length).toBe(16);
    const net = fp.items.find((x) => x.metricId === 'netRtg');
    const def = fp.items.find((x) => x.metricId === 'defRtg');
    const rim = fp.items.find((x) => x.metricId === 'rimFreq');
    expect(net?.tier).toBe('extreme_high');
    expect(def?.tier).toBe('extreme_high');
    expect(rim?.tier).toBe('extreme_high'); // tied at top of flat dist -> 100% -> 99
    expect(fp.extremeHighCount).toBeGreaterThan(0);
  });

  it('computes Chemistry Graph roles and NetRtg deltas against team baseline', () => {
    const team: TeamMeta = {
      id: 'den',
      sport: 'nba',
      abbr: 'DEN',
      name: 'Nuggets',
      city: 'Denver',
      primaryColor: '#0e2240',
      secondaryColor: '#fec524',
    };
    const players = MOCK_PLAYERS.filter((p) => p.teamId === 'den').slice(0, 3);
    const ast = QueryASTSchema.parse({
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'] },
      minPossessions: 50,
      customMetrics: [],
    });

    const graph = computeChemistryGraphData({
      ast,
      team,
      teamPlayers: players,
      teamBaseline: { offPoss: 1000, offPts: 1120, defPoss: 1000, defPts: 1100 }, // +2.0 base NetRtg
      nodeStats: [
        { playerId: 'nikola_jokic', offPoss: 800, offPts: 920, defPoss: 800, defPts: 880, playerShots: 200, teamShotsWithPlayer: 700 },
        { playerId: 'jamal_murray', offPoss: 700, offPts: 798, defPoss: 700, defPts: 770, playerShots: 160, teamShotsWithPlayer: 620 },
        { playerId: 'aaron_gordon', offPoss: 600, offPts: 660, defPoss: 600, defPts: 660, playerShots: 90, teamShotsWithPlayer: 540 },
      ],
      edgeStats: [
        { playerA: 'nikola_jokic', playerB: 'jamal_murray', offPoss: 500, offPts: 590, defPoss: 500, defPts: 540 }, // +10 net -> +8 delta
      ],
      queryTimeMs: 4.2,
      footnote: 'test',
    });

    expect(graph.nodes.find((n) => n.playerId === 'nikola_jokic')?.role).toBe('subject');
    expect(graph.nodes.find((n) => n.playerId === 'jamal_murray')?.role).toBe('with');
    expect(graph.nodes.find((n) => n.playerId === 'aaron_gordon')?.role).toBe('without');
    expect(graph.edges[0]?.netRtg).toBeCloseTo(10, 5);
    // On/off vs the complement: pair +10 vs team-without-pair (112-118)/(110-108) -> (106 - 112) = -6 => +16.
    expect(graph.edges[0]?.netRtgDelta).toBeCloseTo(16, 5);
    expect(graph.edges[0]?.netRtgDeltaSE).toBeCloseTo(112 * Math.sqrt(4 / 500), 6);
    expect(graph.edges[0]?.lowSample).toBe(false);
  });

  it('merges contiguous Stint Ribbon spans into Lineup Continuity Bands', () => {
    const players = MOCK_PLAYERS.filter((p) => p.teamId === 'den').slice(0, 2);
    const segs: StintRibbonSegment[] = [
      {
        stintId: 's1',
        gameId: 'g1',
        gameDate: '2026-01-01',
        period: 1,
        startSec: 0,
        endSec: 80,
        durationSec: 80,
        possessions: 3,
        defPossessions: 3,
        pace: 100,
        offRtg: 120,
        defRtg: 100,
        netRtg: 20,
        scoreDiff: 0,
        lineupIds: ['nikola_jokic', 'jamal_murray'],
        matchesCohortA: true,
        contextFlags: [],
      },
      {
        stintId: 's2',
        gameId: 'g1',
        gameDate: '2026-01-01',
        period: 1,
        startSec: 80,
        endSec: 165,
        durationSec: 85,
        possessions: 3,
        defPossessions: 3,
        pace: 96,
        offRtg: 110,
        defRtg: 105,
        netRtg: 5,
        scoreDiff: 2,
        lineupIds: ['nikola_jokic', 'jamal_murray'],
        matchesCohortA: true,
        contextFlags: [],
      },
      {
        stintId: 's3',
        gameId: 'g1',
        gameDate: '2026-01-01',
        period: 1,
        startSec: 165,
        endSec: 250,
        durationSec: 85,
        possessions: 3,
        defPossessions: 3,
        pace: 98,
        offRtg: 100,
        defRtg: 110,
        netRtg: -10,
        scoreDiff: 3,
        lineupIds: ['nikola_jokic'],
        matchesCohortA: false,
        contextFlags: [],
      },
    ];

    const bands = computeLineupContinuityBands(segs, players);
    const jokic = bands.find((b) => b.playerId === 'nikola_jokic');
    const murray = bands.find((b) => b.playerId === 'jamal_murray');
    expect(jokic?.spans.length).toBe(2);
    expect(jokic?.spans[0]).toEqual({ startSec: 0, endSec: 165, matchesCohortA: true });
    expect(jokic?.spans[1]).toEqual({ startSec: 165, endSec: 250, matchesCohortA: false });
    expect(murray?.spans.length).toBe(1);
    expect(murray?.totalSec).toBe(165);
  });

  it('handles w/ polarity after w/o and preserves conjunction inheritance', () => {
    const r1 = compileNaturalLanguageToAst('Jokic w/o Murray and w/ Gordon', MOCK_PLAYERS, NBAPlugin);
    expect(r1.ast!.wowy.withIds).toEqual(['aaron_gordon']);
    expect(r1.ast!.wowy.withoutIds).toEqual(['jamal_murray']);

    const r2 = compileNaturalLanguageToAst('Jokic w/o Murray, w/ Gordon', MOCK_PLAYERS, NBAPlugin);
    expect(r2.ast!.wowy.withIds).toEqual(['aaron_gordon']);
    expect(r2.ast!.wowy.withoutIds).toEqual(['jamal_murray']);

    const r3 = compileNaturalLanguageToAst('Jokic w/o Murray & Gordon', MOCK_PLAYERS, NBAPlugin);
    expect(r3.ast!.wowy.withIds).toEqual([]);
    expect(r3.ast!.wowy.withoutIds).toEqual(['jamal_murray', 'aaron_gordon']);
  });

  describe('NL transparency & trust', () => {
    for (const tc of NL_TRANSPARENCY_CASES) {
      it(`transparency case: ${tc.id}`, () => {
        const roster = tc.withAmbiguityFixture
          ? [...MOCK_PLAYERS, ...NL_AMBIGUITY_FIXTURE_PLAYERS]
          : MOCK_PLAYERS;
        const res = compileNaturalLanguageToAst(tc.query, roster, NBAPlugin);
        const e = tc.expected;
        expect(res.state).toBe(e.state);
        expect(res.ast !== null).toBe(e.hasAst);
        if (e.needs) expect(res.needs).toBe(e.needs);
        if (e.unmatched) expect(res.unmatched).toEqual(e.unmatched);
        if (e.warningIncludes) {
          expect(res.warnings.some((w) => w.includes(e.warningIncludes as string))).toBe(true);
        }
        if (e.suggestion) {
          const sug = res.suggestions.find((x) => x.kind === e.suggestion?.kind && x.text === e.suggestion?.text);
          expect(sug).toBeDefined();
          expect(sug?.candidates.map((c) => c.playerId).sort()).toEqual([...e.suggestion.candidateIds].sort());
        }
        if (e.withIds) expect(res.ast?.wowy.withIds).toEqual(e.withIds);
        if (e.withoutIds) expect(res.ast?.wowy.withoutIds).toEqual(e.withoutIds);
        if (e.defaultsUsed) expect(res.defaultsUsed).toEqual(e.defaultsUsed);
      });
    }

    it('never silently defaults the subject to the first roster player', () => {
      const res = compileNaturalLanguageToAst('what about clutch splits', MOCK_PLAYERS, NBAPlugin);
      expect(res.ast).toBeNull();
      expect(res.state).toBe('needs_input');
      expect(res.needs).toBe('needs_subject');
      expect(res.matchedTokens.some((t) => t.startsWith('player:'))).toBe(false);
    });

    it('does not resolve ambiguous aliases by roster array order', () => {
      const forward = compileNaturalLanguageToAst('Jokic with Murray', [...MOCK_PLAYERS, ...NL_AMBIGUITY_FIXTURE_PLAYERS], NBAPlugin);
      const reversed = compileNaturalLanguageToAst('Jokic with Murray', [...NL_AMBIGUITY_FIXTURE_PLAYERS, ...MOCK_PLAYERS].reverse(), NBAPlugin);
      for (const res of [forward, reversed]) {
        expect(res.ast).toBeNull();
        expect(res.state).toBe('needs_input');
        expect(res.needs).toBe('ambiguous_player');
      }
    });

    it('reports per-word match status for the Parsed-as highlight', () => {
      const res = compileNaturalLanguageToAst('Jokic with Murray without Gordn clutch', MOCK_PLAYERS, NBAPlugin);
      const byText = Object.fromEntries(res.words.map((w) => [w.text, w]));
      expect(byText['jokic']).toMatchObject({ status: 'matched', role: 'subject' });
      expect(byText['murray']).toMatchObject({ status: 'matched', role: 'with' });
      expect(byText['gordn']).toMatchObject({ status: 'unmatched' });
      expect(byText['clutch']).toMatchObject({ status: 'matched', role: 'filter' });
      expect(res.unmatched).toEqual(['gordn']);
    });

    it('treats "and" with no earlier explicit cue as an assumption, not a silent WITH', () => {
      const res = compileNaturalLanguageToAst('Jokic and Murray', MOCK_PLAYERS, NBAPlugin);
      expect(res.state).toBe('check_parse');
      expect(res.assumptions).toEqual(['Murray treated as WITH']);
    });

    it('applyNlSuggestion swaps the ambiguous text for the chosen full name', () => {
      const roster = [...MOCK_PLAYERS, ...NL_AMBIGUITY_FIXTURE_PLAYERS];
      const res = compileNaturalLanguageToAst('Jokic w/ Murray non-garbage', roster, NBAPlugin);
      const sug = res.suggestions[0]!;
      const choice = sug.candidates.find((c) => c.playerId === 'keegan_murray')!;
      const rewritten = applyNlSuggestion('Jokic w/ Murray non-garbage', sug, choice);
      expect(rewritten).toBe('Jokic w/ Keegan Murray non-garbage');
      const again = compileNaturalLanguageToAst(rewritten, roster, NBAPlugin);
      expect(again.ast?.wowy.withIds).toEqual(['keegan_murray']);
      expect(again.state).toBe('clear');
    });

    it('LLM compiler results carry transparency fields and reject unknown players', async () => {
      const mockAst = {
        version: 1,
        sport: 'nba',
        subjectPlayerId: 'ghost_player',
        wowy: { withIds: [], withoutIds: [] },
        minPossessions: 100,
        customMetrics: [],
      };
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(mockAst) } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      try {
        const res = await compileNaturalLanguageWithLlm('Jokic with Murray', MOCK_PLAYERS, NBAPlugin, { apiKey: 'k' });
        expect(res.mode).toBe('deterministic');
        expect(res.warnings.some((w) => w.includes('unknown player'))).toBe(true);
        expect(res.ast?.subjectPlayerId).toBe('nikola_jokic');
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  it('treats empty-string LLM baseUrl and model as defaults', async () => {
    const mockAst = {
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: { withIds: ['jamal_murray'], withoutIds: [] },
      minPossessions: 100,
      customMetrics: [],
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(mockAst) } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    try {
      const res = await compileNaturalLanguageWithLlm('Jokic with Murray', MOCK_PLAYERS, NBAPlugin, {
        apiKey: 'test-key',
        baseUrl: '',
        model: '',
      });
      expect(res.mode).toBe('llm');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0]!;
      expect(url).toBe('https://api.openai.com/v1/chat/completions');
      const sentBody = JSON.parse(String(init?.body)) as { model: string };
      expect(sentBody.model).toBe('gpt-4o-mini');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
