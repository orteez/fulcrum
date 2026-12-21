import { describe, expect, it } from 'vitest';
import {
  astToFilterChips,
  classifyNbaShotZone,
  compileNaturalLanguageToAst,
  computeConfidenceHalo,
  computeDeltaCourtData,
  decodeAstFromUrlParam,
  encodeAstToUrlParam,
  evaluateCustomMetricExpression,
  GOLDEN_NL_CASES,
  NBAPlugin,
  QueryASTSchema,
  validateCustomMetricExpression,
  type PlayerMeta,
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
        { zoneId: 'rim', attempts: 40, makes: 28, points: 56, expectedPoints: 52, isThree: false },
        { zoneId: 'atb_3', attempts: 20, makes: 8, points: 24, expectedPoints: 22, isThree: true },
        { zoneId: 'mid_left', attempts: 10, makes: 4, points: 8, expectedPoints: 9, isThree: false },
      ],
      cohortBZones: [
        { zoneId: 'rim', attempts: 20, makes: 12, points: 24, expectedPoints: 25, isThree: false },
        { zoneId: 'atb_3', attempts: 35, makes: 12, points: 36, expectedPoints: 37, isThree: true },
        { zoneId: 'mid_left', attempts: 15, makes: 6, points: 12, expectedPoints: 13, isThree: false },
      ],
      centroidA: { x: 0, y: 12, count: 70 },
      centroidB: { x: -2, y: 18, count: 70 },
    });

    expect(data.shiftVectors.length).toBeGreaterThan(0);
    expect(data.shiftVectors[0]?.toZoneId).toBe('rim');
    expect(data.centroidShift?.distanceFt).toBeCloseTo(Math.hypot(2, -6), 5);

    const haloNoisy = computeConfidenceHalo(118, 114, 60, 'rating');
    const haloHigh = computeConfidenceHalo(118, 114, 600, 'rating');
    expect(haloNoisy.reliability).toBe('noisy');
    expect(haloHigh.reliability).toBe('high');
    expect(haloNoisy.ciHalfWidth).toBeGreaterThan(haloHigh.ciHalfWidth);
    expect(haloNoisy.luckDelta).toBeCloseTo(4, 6);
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

  it('passes >= 95% of GOLDEN_NL_CASES', () => {
    let passed = 0;
    const failures: string[] = [];
    for (const tc of GOLDEN_NL_CASES) {
      const res = compileNaturalLanguageToAst(tc.query, MOCK_PLAYERS, NBAPlugin);
      const ok =
        res.ast.subjectPlayerId === tc.expected.subjectPlayerId &&
        JSON.stringify(res.ast.wowy.withIds) === JSON.stringify(tc.expected.withIds) &&
        JSON.stringify(res.ast.wowy.withoutIds) === JSON.stringify(tc.expected.withoutIds) &&
        res.ast.minPossessions === tc.expected.minPossessions &&
        JSON.stringify(res.ast.filter) === JSON.stringify(tc.expected.filter);
      if (ok) passed++;
      else {
        failures.push(
          `${tc.id}: got ${JSON.stringify({ s: res.ast.subjectPlayerId, w: res.ast.wowy, min: res.ast.minPossessions, f: res.ast.filter })}`,
        );
      }
    }
    const accuracy = passed / GOLDEN_NL_CASES.length;
    expect(failures).toEqual([]);
    expect(accuracy).toBeGreaterThanOrEqual(0.95);
  });
});
