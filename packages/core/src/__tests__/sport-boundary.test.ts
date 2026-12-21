import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compileNaturalLanguageToAst,
  compileNaturalLanguageWithLlm,
  evaluateCustomMetricExpression,
  EventTypeSchema,
  fingerprintMetricsFor,
  HOCKEY_GOLDEN_NL_CASES,
  HOCKEY_PLAYERS,
  HockeyPlugin,
  listSportPlugins,
  GENERIC_METRIC_VARS,
  getSportPlugin,
  NBA_GOLDEN_NL_CASES,
  NBAPlugin,
  paceFromTotals,
  ratingPer100,
  regulationDurationSec,
  validateCustomMetricExpression,
  type PlayerMeta,
  type SportPlugin,
} from '../index.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Folders that ARE sports; everything else in core is generic. */
const SPORT_MODULES = ['nba', 'hockey'];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' || SPORT_MODULES.includes(e.name) ? [] : sourceFiles(full);
    return e.name.endsWith('.ts') ? [full] : [];
  });
}

/** Generic core = everything except `nba/` (the sport module) and tests (ADR-0022). */
const GENERIC_FILES = sourceFiles(SRC).filter((f) => path.basename(f) !== 'index.ts');

const strip = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('sport-agnostic core boundary (ADR-0022)', () => {
  it('finds the generic core sources it is meant to police', () => {
    expect(GENERIC_FILES.length).toBeGreaterThan(15);
  });

  /** Engine endpoint and SQL code is just as sport-agnostic (the generator, seed and oracle are not scanned). */
  const ENGINE = path.resolve(SRC, '../../engine/src');
  const ENGINE_FILES = [...sourceFiles(path.join(ENGINE, 'runner')), path.join(ENGINE, 'sql-compiler.ts')];
  const SCANNED = [...GENERIC_FILES, ...ENGINE_FILES];
  /** Zone ids and context-flag ids that only one sport defines (`playoffs`, `b2b`, `rest_adv` are shared). */
  const SPORT_VOCABULARY = listSportPlugins().flatMap((p) => [
    ...p.zones.map((z) => z.id),
    ...p.contextFlags.map((f) => f.id),
    ...p.shotEventTypes.filter((t) => t !== 'shot'),
  ]);

  it('generic code never imports a sport module or names a sport plugin/player', () => {
    for (const file of SCANNED) {
      const code = strip(fs.readFileSync(file, 'utf8'));
      const rel = path.relative(SRC, file);
      for (const sport of SPORT_MODULES) {
        expect(code, `${rel} imports the ${sport} module`).not.toMatch(new RegExp(`from\\s+['"][^'"]*/${sport}(/|\\.js|['"])`));
      }
      expect(code, `${rel} references a sport plugin`).not.toMatch(/NBAPlugin|HockeyPlugin|(NBA|HOCKEY)_[A-Z_]+/);
      expect(code, `${rel} references a player`).not.toMatch(/nikola_jokic|jamal_murray|tavio_brennholt/);
    }
  });

  it('generic code never names a sport-specific zone, context flag or shot event type', () => {
    expect(ENGINE_FILES.length).toBeGreaterThan(6);
    const shared = new Set(['playoffs', 'b2b', 'rest_adv']);
    for (const file of SCANNED) {
      // The event-type schema is the one closed union of every sport's event types.
      if (file.endsWith(path.join('schema', 'event.ts'))) continue;
      const code = strip(fs.readFileSync(file, 'utf8'));
      for (const word of SPORT_VOCABULARY.filter((w) => !shared.has(w))) {
        expect(code, `${path.relative(SRC, file)} names "${word}"`).not.toMatch(new RegExp(`['"]${word}['"]`));
      }
    }
  });

  it('generic core code has no regulation-length literals (2880 / 720) or hard-coded sport prompt', () => {
    for (const file of GENERIC_FILES) {
      const code = strip(fs.readFileSync(file, 'utf8'));
      const rel = path.relative(SRC, file);
      expect(code, `${rel} hard-codes a game length`).not.toMatch(/\b(2880|720)\b/);
      expect(code, `${rel} hard-codes "sport": "nba"`).not.toMatch(/"sport":\s*"nba"/);
    }
  });

  it('keeps sport-specific metric variables out of the generic whitelist', () => {
    expect(GENERIC_METRIC_VARS).not.toContain('rimFreq');
    expect(NBAPlugin.customMetricVars).toContain('rimFreq');
  });

  it('exposes the NBA module through the plugin registry and the regulation length from the plugin', () => {
    expect(getSportPlugin('nba')).toBe(NBAPlugin);
    expect(regulationDurationSec(NBAPlugin)).toBe(2880);
    expect(NBA_GOLDEN_NL_CASES).toHaveLength(26);
  });
});

describe('shared rating / pace definitions', () => {
  it('ratingPer100 is points per 100 possessions and 0 without possessions', () => {
    expect(ratingPer100(55, 50)).toBeCloseTo(110, 12);
    expect(ratingPer100(10, 0)).toBe(0);
  });

  it('paceFromTotals scales mean possessions to the plugin regulation length', () => {
    // 100 off / 98 def poss over 2 x 2880s of clock = 99 poss per regulation game.
    expect(paceFromTotals(100, 98, 2 * 2880, 2880)).toBeCloseTo(99, 12);
    expect(paceFromTotals(50, 50, 2 * 1440, 2880)).toBeCloseTo(100, 12);
    expect(paceFromTotals(50, 50, 0, 2880)).toBe(0);
    // a different sport length changes the scale, never a hidden constant
    expect(paceFromTotals(50, 50, 2 * 1440, 1440)).toBeCloseTo(50, 12);
  });
});

describe('custom metric variables come from the sport plugin', () => {
  it('rejects sport-specific vars unless the plugin supplies them', () => {
    expect(validateCustomMetricExpression('rimFreq * 2').valid).toBe(false);
    expect(validateCustomMetricExpression('rimFreq * 2', NBAPlugin.customMetricVars).valid).toBe(true);
    expect(validateCustomMetricExpression('offRtg - xOffRtg').valid).toBe(true);
  });

  it('only whitelists own keys of the supplied variable bag (no prototype names)', () => {
    expect(() => evaluateCustomMetricExpression('offRtg + 1', { offRtg: 1 })).not.toThrow();
    expect(() => evaluateCustomMetricExpression('constructor', { offRtg: 1 })).toThrow(/Unknown metric variable/);
    expect(() => evaluateCustomMetricExpression('rimFreq', { offRtg: 1 })).toThrow(/Unknown metric variable/);
  });
});

const PLAYERS: PlayerMeta[] = [
  { id: 'a_one', sport: 'x', name: 'Alpha One', shortName: 'Alpha', teamId: 't1', position: 'F', jersey: 1, aliases: [], archetype: 'a' },
  { id: 'b_two', sport: 'x', name: 'Beta Two', shortName: 'Beta', teamId: 't1', position: 'F', jersey: 2, aliases: [], archetype: 'b' },
];

/** A made-up second sport proves the compiler reads flag phrasings, examples and ids from the plugin. */
const FAKE_SPORT: SportPlugin = {
  ...NBAPlugin,
  id: 'fakeball',
  nlExampleQuery: 'Alpha with Beta',
  nlContextRules: [
    { flag: 'overtime', value: true, label: 'overtime', pattern: /\b(?:overtime|extra time)\b/ },
    { flag: 'derby', value: false, label: 'no_derby', pattern: /\b(?:non[- ]?derby)\b/ },
    { flag: 'derby', value: true, label: 'derby', pattern: /\bderby\b/ },
  ],
};

describe('plugin-driven natural language', () => {
  afterEach(() => vi.restoreAllMocks());

  it('compiles flag phrasings declared by the plugin (negated first) and ignores NBA phrasings', () => {
    const res = compileNaturalLanguageToAst('Alpha with Beta extra time non-derby', PLAYERS, FAKE_SPORT);
    expect(res.ast?.sport).toBe('fakeball');
    expect(res.ast?.filter).toEqual({
      type: 'group',
      op: 'AND',
      children: [
        { type: 'context', flag: 'overtime', value: true },
        { type: 'context', flag: 'derby', value: false },
      ],
    });
    const nba = compileNaturalLanguageToAst('Alpha with Beta clutch', PLAYERS, FAKE_SPORT);
    expect(nba.ast?.filter).toBeUndefined();
    expect(nba.unmatched).toContain('clutch');
  });

  it('builds the NL hint from the plugin example', () => {
    const res = compileNaturalLanguageToAst('nobody here', PLAYERS, FAKE_SPORT);
    expect(res.state).toBe('needs_input');
    expect(res.warnings.join(' ')).toContain('e.g. "Alpha with Beta"');
  });

  it('puts the plugin id, not a literal sport, in the LLM system prompt', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 }),
    );
    await compileNaturalLanguageWithLlm('Alpha with Beta', PLAYERS, FAKE_SPORT, { apiKey: 'k' });
    const body = JSON.parse(String((fetchSpy.mock.calls[0]![1] as { body: string }).body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    const system = body.messages[0]!.content;
    expect(system).toContain('"sport": "fakeball"');
    expect(system).not.toContain('"sport": "nba"');
  });
});

describe('every registered sport plugin honours the contract (ADR-0025)', () => {
  const plugins = listSportPlugins();

  it('registers basketball and hockey', () => {
    expect(plugins.map((p) => p.id).sort()).toEqual(['hockey', 'nba']);
  });

  it.each(plugins.map((p) => [p.id, p] as const))('%s declares consistent zones, flags, covariates and metrics', (_id, p) => {
    const zoneIds = p.zones.map((z) => z.id);
    const flagIds = p.contextFlags.map((f) => f.id);
    // every zone belongs to exactly one shot-diet group
    expect(p.zoneGroups.flatMap((g) => [...g.zoneIds]).sort()).toEqual([...zoneIds].sort());
    expect(new Set(p.zoneGroups.map((g) => g.metricId)).size).toBe(p.zoneGroups.length);
    expect(p.keyZone.zoneIds.every((z) => zoneIds.includes(z))).toBe(true);
    for (const z of p.zones) expect(p.classifyZone(z.cx, z.cy), z.id).toBe(z.id);
    const referenced = [
      ...p.scoreStateFlags,
      ...p.fuzz.contextFlags,
      ...p.nlContextRules.map((r) => r.flag),
      ...p.balanceCovariates.flatMap((c) => ('flag' in c ? [c.flag] : [])),
    ];
    for (const flag of referenced) expect(flagIds, flag).toContain(flag);
    expect(p.shotEventTypes.length).toBeGreaterThan(0);
    for (const t of p.shotEventTypes) expect(EventTypeSchema.options).toContain(t);
    expect(fingerprintMetricsFor(p).length).toBe(11 + p.zoneGroups.length);
  });

  it('compiles every hockey golden case against the fictional roster', () => {
    for (const g of HOCKEY_GOLDEN_NL_CASES) {
      const res = compileNaturalLanguageToAst(g.query, HOCKEY_PLAYERS, HockeyPlugin);
      expect(res.ast, g.id).toMatchObject({
        sport: 'hockey',
        subjectPlayerId: g.expected.subjectPlayerId,
        wowy: { withIds: g.expected.withIds, withoutIds: g.expected.withoutIds },
        minPossessions: g.expected.minPossessions,
      });
      expect(res.ast?.filter, g.id).toEqual(g.expected.filter);
      expect(res.state, g.id).toBe('clear');
    }
  });
});
