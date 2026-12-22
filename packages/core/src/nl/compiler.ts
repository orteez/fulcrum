import { QueryASTSchema, type FilterNode, type QueryAST } from '../ast/query-ast.js';
import type { SportPlugin } from '../plugins/sport-plugin.js';
import type { PlayerMeta } from '../schema/player.js';

/**
 * Categorical parse state derived from real signals (never a fake percentage):
 * - `clear`: every word was understood and nothing was assumed.
 * - `check_parse`: a query was produced but something was ignored, guessed or assumed.
 * - `needs_input`: no query is produced (no subject / ambiguous alias); the user must answer first.
 */
export type NlParseState = 'clear' | 'check_parse' | 'needs_input';

export type NlNeedsReason = 'needs_subject' | 'ambiguous_player';

export type NlWordRole = 'subject' | 'with' | 'without' | 'cue' | 'filter' | 'min_possessions';

export interface NlWord {
  /** Word as it appears in the normalized (lower-cased, de-accented) query. */
  text: string;
  /** `matched` = consumed by the parser, `glue` = harmless filler, `unmatched` = ignored by the parser. */
  status: 'matched' | 'glue' | 'unmatched';
  role?: NlWordRole;
}

export interface NlCandidate {
  playerId: string;
  name: string;
  shortName: string;
  teamId: string;
}

export interface NlSuggestion {
  kind: 'ambiguous_alias' | 'possible_typo';
  /** The (normalized) query text the suggestion would replace. */
  text: string;
  candidates: NlCandidate[];
}

export interface NlCompileResult {
  /** Null when `state === 'needs_input'`: nothing may be executed. */
  ast: QueryAST | null;
  state: NlParseState;
  needs: NlNeedsReason | null;
  matchedTokens: string[];
  warnings: string[];
  mode: 'deterministic' | 'llm';
  words: NlWord[];
  unmatched: string[];
  suggestions: NlSuggestion[];
  /** Fields that fell back to a default (e.g. `minPossessions`) because the query did not say. */
  defaultsUsed: string[];
  /** Interpretation choices the parser made without explicit wording (e.g. neutral connector -> WITH). */
  assumptions: string[];
}

interface AliasGroup {
  normalized: string;
  players: PlayerMeta[];
}

function normalizeText(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s\-+./,&<>=]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toCandidate(p: PlayerMeta): NlCandidate {
  return { playerId: p.id, name: p.name, shortName: p.shortName, teamId: p.teamId };
}

/**
 * Groups every alias by its normalized text. An alias shared by several players is ambiguous and must
 * never be resolved by roster array order.
 */
function buildAliasIndex(players: readonly PlayerMeta[]): AliasGroup[] {
  const groups = new Map<string, PlayerMeta[]>();
  for (const player of players) {
    const rawAliases = new Set<string>([
      player.name,
      player.shortName,
      player.name.split(' ').slice(-1)[0] ?? '',
      ...player.aliases,
    ]);
    for (const alias of rawAliases) {
      const normalized = normalizeText(alias);
      if (normalized.length < 2) continue;
      const list = groups.get(normalized) ?? [];
      if (!list.some((p) => p.id === player.id)) list.push(player);
      groups.set(normalized, list);
    }
  }
  // Match longest aliases first so "jamal murray" wins over "murray"
  return [...groups.entries()]
    .map(([normalized, list]) => ({ normalized, players: list }))
    .sort((a, b) => b.normalized.length - a.normalized.length);
}

interface PlayerMention {
  /** More than one entry means the matched alias is ambiguous. */
  players: PlayerMeta[];
  start: number;
  end: number;
  matched: string;
}

function findPlayerMentions(text: string, aliasIndex: AliasGroup[]): PlayerMention[] {
  const rawMatches: PlayerMention[] = [];
  for (const entry of aliasIndex) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(entry.normalized)}(?![a-z0-9])`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      rawMatches.push({
        players: entry.players,
        start: m.index,
        end: m.index + m[0].length,
        matched: m[0],
      });
    }
  }

  // Resolve overlapping spans greedily (longest span first, then earliest)
  rawMatches.sort((a, b) => {
    const lenDiff = b.end - b.start - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return a.start - b.start;
  });

  const accepted: PlayerMention[] = [];
  for (const cand of rawMatches) {
    const overlaps = accepted.some((acc) => cand.start < acc.end && cand.end > acc.start);
    if (!overlaps) {
      accepted.push(cand);
    }
  }

  return accepted.sort((a, b) => a.start - b.start);
}

interface PolarityCue {
  idx: number;
  len: number;
  polarity: 'with' | 'without';
}

function findPolarityCues(prefix: string): PolarityCue[] {
  const cues: PolarityCue[] = [];
  const checkPatterns: Array<{ re: RegExp; polarity: 'with' | 'without' }> = [
    { re: /(?<![a-z0-9])(?:without|w\/o|minus|no|excluding|exclude|absent|off)(?![a-z0-9])/g, polarity: 'without' },
    { re: /(?<![a-z0-9])(?:with|w\/|alongside|plus|next to|beside|on court with)(?![a-z0-9])/g, polarity: 'with' },
  ];

  for (const { re, polarity } of checkPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(prefix)) !== null) {
      cues.push({ idx: m.index, len: m[0].length, polarity });
    }
  }
  return cues.sort((a, b) => b.idx - a.idx);
}

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  january: '01',
  feb: '02',
  february: '02',
  mar: '03',
  march: '03',
  apr: '04',
  april: '04',
  may: '05',
  jun: '06',
  june: '06',
  jul: '07',
  july: '07',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  dec: '12',
  december: '12',
};

/** True for the season spelling natural language understands: "2025-26" (consecutive years). */
export function isNlSeason(season: string): boolean {
  const m = /^(\d{4})-(\d{2})$/.exec(season);
  return m !== null && (Number(m[1]) + 1) % 100 === Number(m[2]);
}

/** Harmless filler words that never count as "unrecognized". */
const GLUE_WORDS = new Set([
  'and', 'the', 'a', 'an', 'in', 'on', 'of', 'for', 'at', 'to', 'when', 'while', 'is', 'are', 'was',
  'how', 'does', 'do', 'did', 'show', 'me', 'what', 'his', 'her', 'their', 'game', 'games', 'season',
  'stats', 'numbers', 'split', 'splits', 'vs', 'vs.', 'versus', 'against', 'then', 'also', 'both',
]);

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = prev[0] ?? 0;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = prev[j] ?? 0;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(above + 1, (prev[j - 1] ?? 0) + 1, diagonal + cost);
      diagonal = above;
    }
  }
  return prev[b.length] ?? 0;
}

function suggestPlayersForTypo(word: string, players: readonly PlayerMeta[]): NlCandidate[] {
  const w = word.replace(/[^a-z0-9]/g, '');
  if (w.length < 4 || /^\d+$/.test(w)) return [];
  const maxDist = w.length >= 7 ? 2 : 1;
  const found: NlCandidate[] = [];
  for (const p of players) {
    const tokens = new Set<string>();
    for (const raw of [p.name, p.shortName, ...p.aliases]) {
      for (const t of normalizeText(raw).split(' ')) {
        const clean = t.replace(/[^a-z0-9]/g, '');
        if (clean.length >= 4) tokens.add(clean);
      }
    }
    let best = Infinity;
    for (const t of tokens) {
      const d = levenshtein(w, t);
      if (d > 0) best = Math.min(best, d);
      if (d === 0) best = -1;
    }
    if (best > 0 && best <= maxDist) found.push(toCandidate(p));
  }
  return found.slice(0, 3);
}

/**
 * Replaces the ambiguous/typo'd text in the original query with the chosen player's full name so the
 * user can resolve a "did you mean" prompt with one click and re-run the compile.
 */
export function applyNlSuggestion(input: string, suggestion: NlSuggestion, candidate: NlCandidate): string {
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(suggestion.text)}(?![A-Za-z0-9])`, 'i');
  const replaced = input.replace(re, candidate.name);
  return replaced === input ? `${input} ${candidate.name}`.trim() : replaced;
}

function emptyTransparency(): Pick<
  NlCompileResult,
  'words' | 'unmatched' | 'suggestions' | 'defaultsUsed' | 'assumptions'
> {
  return { words: [], unmatched: [], suggestions: [], defaultsUsed: [], assumptions: [] };
}

/**
 * Deterministic NL -> Typed QueryAST semantic compiler.
 * Strictly emits a Zod-validated QueryAST; never computes or fabricates statistics, and never guesses a
 * subject: with no (or an ambiguous) player it returns `state: 'needs_input'` and `ast: null`.
 */
export function compileNaturalLanguageToAst(
  input: string,
  players: readonly PlayerMeta[],
  plugin: SportPlugin,
): NlCompileResult {
  const norm = normalizeText(input);
  const matchedTokens: string[] = [];
  const warnings: string[] = [];
  const assumptions: string[] = [];
  const defaultsUsed: string[] = [];
  const suggestions: NlSuggestion[] = [];

  // Per-character coverage so "Parsed as" can highlight exactly which words were understood.
  const coveredRole: Array<NlWordRole | undefined> = new Array<NlWordRole | undefined>(norm.length).fill(undefined);
  const mark = (start: number, end: number, role: NlWordRole) => {
    for (let i = Math.max(0, start); i < Math.min(norm.length, end); i++) {
      coveredRole[i] = coveredRole[i] ?? role;
    }
  };
  const hit = (re: RegExp, role: NlWordRole = 'filter'): RegExpExecArray | null => {
    const m = re.exec(norm);
    if (m) mark(m.index, m.index + m[0].length, role);
    return m;
  };

  const buildWords = (): { words: NlWord[]; unmatched: string[] } => {
    const words: NlWord[] = [];
    const unmatched: string[] = [];
    const wordRe = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = wordRe.exec(norm)) !== null) {
      const text = m[0];
      let role: NlWordRole | undefined;
      for (let i = m.index; i < m.index + text.length; i++) {
        role = role ?? coveredRole[i];
      }
      if (role) {
        words.push({ text, status: 'matched', role });
      } else if (GLUE_WORDS.has(text) || /^[,&/.+-]+$/.test(text)) {
        words.push({ text, status: 'glue' });
      } else {
        words.push({ text, status: 'unmatched' });
      }
    }
    // A with/without cue stranded in front of an unrecognized word belongs to that word's warning
    // (e.g. "without Gordn"); it stays highlighted but is not reported twice.
    const cueWord = /^(?:without|w\/o|minus|no|excluding|exclude|absent|with|w\/|alongside|plus|beside)$/;
    words.forEach((w, i) => {
      if (w.status !== 'unmatched') return;
      const next = words[i + 1];
      if (cueWord.test(w.text) && next?.status === 'unmatched' && !cueWord.test(next.text)) return;
      unmatched.push(w.text);
    });
    return { words, unmatched };
  };

  const aliasIndex = buildAliasIndex(players);
  const mentions = findPlayerMentions(norm, aliasIndex);

  // Ambiguous aliases (e.g. bare "Brown" when two Browns exist) must be answered by the user.
  const ambiguousMentions = mentions.filter((m) => m.players.length > 1);
  for (const m of ambiguousMentions) {
    mark(m.start, m.end, 'subject');
    suggestions.push({
      kind: 'ambiguous_alias',
      text: m.matched,
      candidates: m.players.map(toCandidate),
    });
    warnings.push(
      `"${m.matched}" could be ${m.players.map((p) => p.name).join(' or ')}. Pick one to continue.`,
    );
  }

  const finishNeedsInput = (needs: NlNeedsReason): NlCompileResult => {
    const { words, unmatched } = buildWords();
    return {
      ast: null,
      state: 'needs_input',
      needs,
      matchedTokens,
      warnings,
      mode: 'deterministic',
      words,
      unmatched,
      suggestions,
      defaultsUsed,
      assumptions,
    };
  };

  if (ambiguousMentions.length > 0) {
    return finishNeedsInput('ambiguous_player');
  }

  const subjectMention = mentions[0];
  const subjectPlayer: PlayerMeta | undefined = subjectMention?.players[0];
  if (!subjectMention || !subjectPlayer) {
    warnings.push(
      `No player name recognized. Start with the player you want to analyze, e.g. "${plugin.nlExampleQuery}".`,
    );
    // Suggest near-miss spellings so a typo'd subject is one click away.
    for (const w of norm.split(' ')) {
      const candidates = suggestPlayersForTypo(w, players);
      if (candidates.length > 0) {
        suggestions.push({ kind: 'possible_typo', text: w, candidates });
      }
    }
    return finishNeedsInput('needs_subject');
  }

  mark(subjectMention.start, subjectMention.end, 'subject');
  matchedTokens.push(`player:${subjectPlayer.shortName}`);

  const withIds: string[] = [];
  const withoutIds: string[] = [];

  // Process subsequent player mentions using the nearest preceding connector polarity
  if (mentions.length > 1) {
    let lastPolarity: 'with' | 'without' = 'with';
    let polarityIsExplicit = false;
    for (let i = 1; i < mentions.length; i++) {
      const prev = mentions[i - 1];
      const cur = mentions[i];
      const curPlayer = cur?.players[0];
      if (!prev || !cur || !curPlayer) continue;
      if (curPlayer.id === subjectPlayer.id) {
        mark(cur.start, cur.end, 'subject');
        continue;
      }

      const between = norm.slice(prev.end, cur.start);
      const cues = findPolarityCues(between);
      for (const cue of cues) {
        mark(prev.end + cue.idx, prev.end + cue.idx + cue.len, 'cue');
      }
      const explicitPolarity = cues[0]?.polarity ?? 'neutral';
      const hasConjunction = /\band\b/.test(between) || between.includes('&') || between.includes(',');

      let effectivePolarity: 'with' | 'without';
      if (explicitPolarity !== 'neutral') {
        effectivePolarity = explicitPolarity;
        polarityIsExplicit = true;
      } else if (hasConjunction && polarityIsExplicit) {
        effectivePolarity = lastPolarity;
      } else {
        // No with/without cue anywhere before this player: never silently pick WITH.
        effectivePolarity = 'with';
        const connector = between.trim();
        assumptions.push(`${curPlayer.shortName} treated as WITH`);
        warnings.push(
          connector.length > 0
            ? `"${connector}" does not say with or without; assumed WITH ${curPlayer.shortName}. Write "w/" or "w/o" to be explicit.`
            : `No with/without cue before ${curPlayer.shortName}; assumed WITH. Write "w/" or "w/o" to be explicit.`,
        );
      }

      lastPolarity = effectivePolarity;
      mark(cur.start, cur.end, effectivePolarity);

      if (effectivePolarity === 'without') {
        if (!withoutIds.includes(curPlayer.id) && !withIds.includes(curPlayer.id)) {
          withoutIds.push(curPlayer.id);
          matchedTokens.push(`without:${curPlayer.shortName}`);
        }
      } else {
        if (!withIds.includes(curPlayer.id) && !withoutIds.includes(curPlayer.id)) {
          withIds.push(curPlayer.id);
          matchedTokens.push(`with:${curPlayer.shortName}`);
        }
      }
    }
  }

  // Handle trailing standalone "on/off" only queries gracefully
  if (mentions.length === 1 && hit(/\bon\s*\/?\s*off\b|\bon vs off\b/)) {
    matchedTokens.push('split:on_vs_off');
  }

  const filters: FilterNode[] = [];
  const addContext = (flag: string, value: boolean, label: string) => {
    const existing = filters.findIndex((f) => f.type === 'context' && f.flag === flag);
    if (existing >= 0) {
      filters[existing] = { type: 'context', flag, value };
    } else {
      filters.push({ type: 'context', flag, value });
    }
    matchedTokens.push(`ctx:${label}`);
  };

  // Context flags: phrasings come from the sport plugin; the first hit per flag wins (negated first).
  const resolvedFlags = new Set<string>();
  for (const rule of plugin.nlContextRules) {
    if (resolvedFlags.has(rule.flag)) continue;
    if (hit(rule.pattern)) {
      resolvedFlags.add(rule.flag);
      addContext(rule.flag, rule.value, rule.label);
    }
  }

  // Min possessions
  let minPossessions = 100;
  let minPossessionsParsed = false;
  const possMatch =
    norm.match(/(?<![a-z0-9])(?:min(?:imum)?|at least|>=?)\s*(\d{2,4})\s*(?:poss(?:essions?)?)?(?![a-z0-9])/) ??
    norm.match(/\b(\d{2,4})\+?\s*poss(?:essions?)?\b/);
  if (possMatch && possMatch[1]) {
    const parsed = Number(possMatch[1]);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 5000) {
      minPossessions = parsed;
      minPossessionsParsed = true;
      mark(possMatch.index ?? 0, (possMatch.index ?? 0) + possMatch[0].length, 'min_possessions');
      matchedTokens.push(`min_poss:${parsed}`);
    }
  }
  if (!minPossessionsParsed) defaultsUsed.push('minPossessions');

  // Score differential ranges
  const downMatch = norm.match(/\b(?:down|trailing)(?: by)?\s*(\d{1,2})\+?\b/);
  const upMatch = norm.match(/\b(?:up|leading)(?: by)?\s*(\d{1,2})\+?\b/);
  const withinMatch = norm.match(/\bwithin\s*(\d{1,2})\b/);
  const markMatch = (m: RegExpMatchArray) => mark(m.index ?? 0, (m.index ?? 0) + m[0].length, 'filter');
  if (withinMatch && withinMatch[1]) {
    const n = Number(withinMatch[1]);
    filters.push({ type: 'range', field: 'score_diff', min: -n, max: n });
    markMatch(withinMatch);
    matchedTokens.push(`score_diff:±${n}`);
  } else if (downMatch && downMatch[1]) {
    const n = Number(downMatch[1]);
    filters.push({ type: 'range', field: 'score_diff', max: -n });
    markMatch(downMatch);
    matchedTokens.push(`score_diff:<=-${n}`);
  } else if (upMatch && upMatch[1]) {
    const n = Number(upMatch[1]);
    filters.push({ type: 'range', field: 'score_diff', min: n });
    markMatch(upMatch);
    matchedTokens.push(`score_diff:>=${n}`);
  } else if (hit(/\btrailing\b/)) {
    filters.push({ type: 'range', field: 'score_diff', max: -1 });
    matchedTokens.push('score_diff:<=-1');
  } else if (hit(/\bleading\b/)) {
    filters.push({ type: 'range', field: 'score_diff', min: 1 });
    matchedTokens.push('score_diff:>=1');
  }

  // Period filter: the phrasings (quarters, halves, periods, overtime) come from the sport plugin.
  for (const rule of plugin.nlPeriodRules) {
    const m = norm.match(rule.pattern);
    if (!m) continue;
    const { min, max, label } = rule.parse(m);
    filters.push({
      type: 'range',
      field: 'period',
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
    });
    markMatch(m);
    matchedTokens.push(`period:${label}`);
    break;
  }

  // Date range parsing ("since jan 2026", "after 2026-02-01")
  const isoAfter = norm.match(/\b(?:since|after|from)\s*(\d{4}-\d{2}-\d{2})\b/);
  const monthAfter = norm.match(
    /\b(?:since|after|from)\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*(\d{4})\b/,
  );
  if (isoAfter && isoAfter[1]) {
    filters.push({ type: 'date_range', start: isoAfter[1] });
    markMatch(isoAfter);
    matchedTokens.push(`date_start:${isoAfter[1]}`);
  } else if (monthAfter && monthAfter[1] && monthAfter[2]) {
    const mm = MONTH_MAP[monthAfter[1]];
    if (mm) {
      const start = `${monthAfter[2]}-${mm}-01`;
      filters.push({ type: 'date_range', start });
      markMatch(monthAfter);
      matchedTokens.push(`date_start:${start}`);
    }
  }

  // Seasons ("2025-26 season", "2024-25 and 2025-26", "excluding 2024-25"). Other numbers are left alone.
  const included: string[] = [];
  const excluded: string[] = [];
  const seasonRe =
    /(?<![a-z0-9-])(?:(excluding|exclude|except|not|without|w\/o)\s+(?:the\s+)?)?(?:seasons?\s+)?(\d{4}-\d{2})(?![a-z0-9-])(?:\s+seasons?(?![a-z0-9]))?/g;
  let previousExcluded = false;
  let previousEnd = -1;
  for (const m of norm.matchAll(seasonRe)) {
    const season = m[2] ?? '';
    if (!isNlSeason(season)) continue;
    // "excluding 2023-24 and 2024-25": the negation carries across a bare conjunction.
    const joined = previousEnd >= 0 && /^\s*(?:and|&|,|or)?\s*$/.test(norm.slice(previousEnd, m.index));
    previousExcluded = m[1] !== undefined || (joined && previousExcluded);
    previousEnd = m.index + m[0].length;
    mark(m.index, previousEnd, 'filter');
    (previousExcluded ? excluded : included).push(season);
    matchedTokens.push(`${previousExcluded ? 'not_season' : 'season'}:${season}`);
  }
  if (included.length > 0) filters.push({ type: 'season', seasons: included });
  if (excluded.length > 0) filters.push({ type: 'not', child: { type: 'season', seasons: excluded } });

  const { words, unmatched } = buildWords();

  // Typos: a word nobody understood that is one edit away from a player name.
  let typoBeforeSubject = false;
  for (const w of unmatched) {
    const candidates = suggestPlayersForTypo(w, players);
    if (candidates.length > 0) {
      suggestions.push({ kind: 'possible_typo', text: w, candidates });
      if (norm.indexOf(w) < subjectMention.start) typoBeforeSubject = true;
      warnings.push(
        `Ignored "${w}". Did you mean ${candidates.map((c) => c.shortName).join(' or ')}?`,
      );
    } else {
      warnings.push(`Ignored "${w}": not recognized as a player, filter or number.`);
    }
  }

  if (typoBeforeSubject) {
    // "Gordn with Murray": the first-named player is almost certainly the intended subject, so
    // promoting the next recognized name to subject would silently change the question.
    matchedTokens.length = 0;
    warnings.push('The first name in your query was not recognized, so no subject could be chosen.');
    return finishNeedsInput('needs_subject');
  }

  const filter: FilterNode | undefined =
    filters.length === 0
      ? undefined
      : filters.length === 1
        ? filters[0]
        : { type: 'group', op: 'AND', children: filters };

  const ast = QueryASTSchema.parse({
    version: 1,
    sport: plugin.id,
    subjectPlayerId: subjectPlayer.id,
    wowy: { withIds, withoutIds },
    filter,
    minPossessions,
    customMetrics: [],
    meta: {
      nlQuery: input.trim(),
    },
  });

  const state: NlParseState =
    unmatched.length > 0 || suggestions.length > 0 || assumptions.length > 0 ? 'check_parse' : 'clear';

  return {
    ast,
    state,
    needs: null,
    matchedTokens,
    warnings,
    mode: 'deterministic',
    words,
    unmatched,
    suggestions,
    defaultsUsed,
    assumptions,
  };
}

export interface LlmCompilerConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
}

/**
 * Optional OpenAI-compatible semantic compiler adapter.
 * Strictly emits Zod-validated QueryAST JSON (never computes stats) and safely falls back
 * to the deterministic compiler if the remote LLM fails or returns invalid schema.
 */
export async function compileNaturalLanguageWithLlm(
  input: string,
  players: readonly PlayerMeta[],
  plugin: SportPlugin,
  config: LlmCompilerConfig,
): Promise<NlCompileResult> {
  const baseUrl = (config.baseUrl?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = config.model?.trim() || 'gpt-4o-mini';
  const rosterSummary = players.map((p) => `${p.id}: ${p.name} (${p.teamId})`).join('\n');
  const flagSummary = plugin.contextFlags.map((f) => `${f.id}: ${f.description}`).join('\n');

  const systemPrompt = [
    'You are a strict semantic compiler translating sports analytics questions into a typed QueryAST JSON object.',
    'Never compute or invent statistics. Output ONLY valid JSON matching the schema below.',
    `Schema: { "version": 1, "sport": ${JSON.stringify(plugin.id)}, "subjectPlayerId": string, "wowy": { "withIds": string[], "withoutIds": string[] }, "filter"?: FilterNode, "minPossessions": number, "customMetrics": [] }`,
    `Valid players:\n${rosterSummary}`,
    `Valid context flags:\n${flagSummary}`,
  ].join('\n\n');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 6000);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: 'json_object' },
        max_tokens: 1024,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: input },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`LLM HTTP ${res.status}`);
    }
    const payload = JSON.parse(await readCappedText(res, LLM_MAX_RESPONSE_BYTES)) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = payload.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error('Empty LLM response');
    }
    const parsedJson: unknown = JSON.parse(content);
    const validated = QueryASTSchema.parse(parsedJson);
    const knownIds = new Set(players.map((p) => p.id));
    const referenced = [validated.subjectPlayerId, ...validated.wowy.withIds, ...validated.wowy.withoutIds];
    const unknown = referenced.find((id) => !knownIds.has(id));
    if (unknown) {
      throw new Error(`LLM referenced unknown player "${unknown}"`);
    }
    return {
      ast: { ...validated, meta: { ...validated.meta, nlQuery: input.trim() } },
      state: 'clear',
      needs: null,
      matchedTokens: ['llm:compiled'],
      warnings: [],
      mode: 'llm',
      ...emptyTransparency(),
    };
  } catch (err) {
    const fallback = compileNaturalLanguageToAst(input, players, plugin);
    fallback.warnings.push(
      `LLM compiler unavailable (${err instanceof Error && err.name === 'ZodError' ? 'LLM returned an invalid QueryAST' : err instanceof Error ? err.message.slice(0, 200) : 'error'}); used deterministic compiler.`,
    );
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

const LLM_MAX_RESPONSE_BYTES = 256 * 1024;

/** Reads a fetch body incrementally and aborts once it exceeds `maxBytes` (ADR-0018). */
async function readCappedText(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw new Error('LLM response too large');
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error('LLM response too large');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
