import { QueryASTSchema, type FilterNode, type QueryAST } from '../ast/query-ast.js';
import type { SportPlugin } from '../plugins/sport-plugin.js';
import type { PlayerMeta } from '../schema/player.js';

export interface NlCompileResult {
  ast: QueryAST;
  confidence: number;
  matchedTokens: string[];
  warnings: string[];
  mode: 'deterministic' | 'llm';
}

interface AliasEntry {
  player: PlayerMeta;
  alias: string;
  normalized: string;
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

function buildAliasIndex(players: readonly PlayerMeta[]): AliasEntry[] {
  const entries: AliasEntry[] = [];
  for (const player of players) {
    const rawAliases = new Set<string>([
      player.name,
      player.shortName,
      player.name.split(' ').slice(-1)[0] ?? '',
      ...player.aliases,
    ]);
    for (const alias of rawAliases) {
      const normalized = normalizeText(alias);
      if (normalized.length >= 2) {
        entries.push({ player, alias, normalized });
      }
    }
  }
  // Match longest aliases first so "jamal murray" wins over "murray"
  return entries.sort((a, b) => b.normalized.length - a.normalized.length);
}

interface PlayerMention {
  player: PlayerMeta;
  start: number;
  end: number;
  matched: string;
}

function findPlayerMentions(text: string, aliasIndex: AliasEntry[]): PlayerMention[] {
  const rawMatches: PlayerMention[] = [];
  for (const entry of aliasIndex) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(entry.normalized)}(?![a-z0-9])`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      rawMatches.push({
        player: entry.player,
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

function classifyClausePolarity(prefix: string): 'with' | 'without' | 'neutral' {
  const trimmed = prefix.trim();
  // Check the closest connector cue before the mention
  const cues: Array<{ idx: number; polarity: 'with' | 'without' }> = [];

  const checkPatterns: Array<{ re: RegExp; polarity: 'with' | 'without' }> = [
    { re: /(?<![a-z0-9])(?:without|w\/o|minus|no|excluding|exclude|absent|off)(?![a-z0-9])/g, polarity: 'without' },
    { re: /(?<![a-z0-9])(?:with|w\/|alongside|plus|next to|beside|on court with)(?![a-z0-9])/g, polarity: 'with' },
  ];

  for (const { re, polarity } of checkPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(trimmed)) !== null) {
      cues.push({ idx: m.index, polarity });
    }
  }

  if (cues.length === 0) return 'neutral';
  cues.sort((a, b) => b.idx - a.idx);
  return cues[0]?.polarity ?? 'neutral';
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

/**
 * Deterministic NL -> Typed QueryAST semantic compiler.
 * Strictly emits a Zod-validated QueryAST; never computes or fabricates statistics.
 */
export function compileNaturalLanguageToAst(
  input: string,
  players: readonly PlayerMeta[],
  plugin: SportPlugin,
): NlCompileResult {
  const norm = normalizeText(input);
  const matchedTokens: string[] = [];
  const warnings: string[] = [];

  const aliasIndex = buildAliasIndex(players);
  const mentions = findPlayerMentions(norm, aliasIndex);

  let subjectPlayer: PlayerMeta | undefined = mentions[0]?.player;
  if (!subjectPlayer) {
    subjectPlayer = players[0];
    warnings.push(
      `No player name detected; defaulted to ${subjectPlayer?.shortName ?? 'first roster player'}.`,
    );
  } else {
    matchedTokens.push(`player:${subjectPlayer.shortName}`);
  }

  const withIds: string[] = [];
  const withoutIds: string[] = [];

  // Process subsequent player mentions using the nearest preceding connector polarity
  if (subjectPlayer && mentions.length > 1) {
    let lastPolarity: 'with' | 'without' = 'with';
    for (let i = 1; i < mentions.length; i++) {
      const prev = mentions[i - 1];
      const cur = mentions[i];
      if (!prev || !cur) continue;
      if (cur.player.id === subjectPlayer.id) continue;

      const between = norm.slice(prev.end, cur.start);
      const explicitPolarity = classifyClausePolarity(between);
      const effectivePolarity: 'with' | 'without' =
        explicitPolarity !== 'neutral'
          ? explicitPolarity
          : /\band\b/.test(between) || between.includes('&') || between.includes(',')
            ? lastPolarity
            : 'with';

      lastPolarity = effectivePolarity;

      if (effectivePolarity === 'without') {
        if (!withoutIds.includes(cur.player.id) && !withIds.includes(cur.player.id)) {
          withoutIds.push(cur.player.id);
          matchedTokens.push(`without:${cur.player.shortName}`);
        }
      } else {
        if (!withIds.includes(cur.player.id) && !withoutIds.includes(cur.player.id)) {
          withIds.push(cur.player.id);
          matchedTokens.push(`with:${cur.player.shortName}`);
        }
      }
    }
  }

  // Handle trailing standalone "on/off" only queries gracefully
  if (mentions.length === 1 && /\bon\s*\/?\s*off\b|\bon vs off\b/.test(norm)) {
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

  // Context flags
  if (/\b(?:non[- ]?garbage|no garbage(?: time)?|exclud\w* garbage(?: time)?|without garbage(?: time)?)\b/.test(norm)) {
    addContext('garbage_time', false, 'no_garbage');
  } else if (/\bgarbage(?: time)?\b/.test(norm)) {
    addContext('garbage_time', true, 'garbage_time');
  }

  if (/\b(?:non[- ]?clutch|no clutch|exclud\w* clutch)\b/.test(norm)) {
    addContext('clutch', false, 'no_clutch');
  } else if (/\bclutch\b/.test(norm)) {
    addContext('clutch', true, 'clutch');
  }

  if (/\b(?:regular season|reg season|non[- ]?playoffs?|no playoffs?)\b/.test(norm)) {
    addContext('playoffs', false, 'regular_season');
  } else if (/\b(?:playoffs?|postseason|post[- ]?season)\b/.test(norm)) {
    addContext('playoffs', true, 'playoffs');
  }

  if (/\b(?:b2b|back[- ]to[- ]back|no rest|0 days rest)\b/.test(norm)) {
    addContext('b2b', true, 'b2b');
  }

  if (/\b(?:rest advantage|rest adv|rested|more rest)\b/.test(norm)) {
    addContext('rest_adv', true, 'rest_adv');
  }

  if (/\b(?:vs\.?|against)?\s*(?:top[- ]?10|elite)\s*(?:def|defense|defenses)\b/.test(norm)) {
    addContext('vs_top10_def', true, 'vs_top10_def');
  }

  if (/\b(?:vs\.?|against)?\s*(?:top[- ]?10|elite)\s*(?:off|offense|offenses)\b/.test(norm)) {
    addContext('vs_top10_off', true, 'vs_top10_off');
  }

  // Min possessions
  let minPossessions = 100;
  const possMatch =
    norm.match(/(?<![a-z0-9])(?:min(?:imum)?|at least|>=?)\s*(\d{2,4})\s*(?:poss(?:essions?)?)?(?![a-z0-9])/) ??
    norm.match(/\b(\d{2,4})\+?\s*poss(?:essions?)?\b/);
  if (possMatch && possMatch[1]) {
    const parsed = Number(possMatch[1]);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 5000) {
      minPossessions = parsed;
      matchedTokens.push(`min_poss:${parsed}`);
    }
  }

  // Score differential ranges
  const downMatch = norm.match(/\b(?:down|trailing)(?: by)?\s*(\d{1,2})\+?\b/);
  const upMatch = norm.match(/\b(?:up|leading)(?: by)?\s*(\d{1,2})\+?\b/);
  const withinMatch = norm.match(/\bwithin\s*(\d{1,2})\b/);
  if (withinMatch && withinMatch[1]) {
    const n = Number(withinMatch[1]);
    filters.push({ type: 'range', field: 'score_diff', min: -n, max: n });
    matchedTokens.push(`score_diff:±${n}`);
  } else if (downMatch && downMatch[1]) {
    const n = Number(downMatch[1]);
    filters.push({ type: 'range', field: 'score_diff', max: -n });
    matchedTokens.push(`score_diff:<=-${n}`);
  } else if (upMatch && upMatch[1]) {
    const n = Number(upMatch[1]);
    filters.push({ type: 'range', field: 'score_diff', min: n });
    matchedTokens.push(`score_diff:>=${n}`);
  } else if (/\btrailing\b/.test(norm)) {
    filters.push({ type: 'range', field: 'score_diff', max: -1 });
    matchedTokens.push('score_diff:<=-1');
  } else if (/\bleading\b/.test(norm)) {
    filters.push({ type: 'range', field: 'score_diff', min: 1 });
    matchedTokens.push('score_diff:>=1');
  }

  // Period / quarter filter
  const qMatch = norm.match(/\b(?:q([1-4])|([1-4])(?:st|nd|rd|th)\s*(?:qtr|quarter))\b/);
  if (qMatch) {
    const q = Number(qMatch[1] ?? qMatch[2]);
    if (q >= 1 && q <= 4) {
      filters.push({ type: 'range', field: 'period', min: q, max: q });
      matchedTokens.push(`period:Q${q}`);
    }
  } else if (/\b(?:second half|2nd half|2h)\b/.test(norm)) {
    filters.push({ type: 'range', field: 'period', min: 3 });
    matchedTokens.push('period:2H');
  } else if (/\b(?:first half|1st half|1h)\b/.test(norm)) {
    filters.push({ type: 'range', field: 'period', max: 2 });
    matchedTokens.push('period:1H');
  }

  // Date range parsing ("since jan 2026", "after 2026-02-01")
  const isoAfter = norm.match(/\b(?:since|after|from)\s*(\d{4}-\d{2}-\d{2})\b/);
  const monthAfter = norm.match(
    /\b(?:since|after|from)\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*(\d{4})\b/,
  );
  if (isoAfter && isoAfter[1]) {
    filters.push({ type: 'date_range', start: isoAfter[1] });
    matchedTokens.push(`date_start:${isoAfter[1]}`);
  } else if (monthAfter && monthAfter[1] && monthAfter[2]) {
    const mm = MONTH_MAP[monthAfter[1]];
    if (mm) {
      const start = `${monthAfter[2]}-${mm}-01`;
      filters.push({ type: 'date_range', start });
      matchedTokens.push(`date_start:${start}`);
    }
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
    subjectPlayerId: subjectPlayer?.id ?? 'nikola_jokic',
    wowy: { withIds, withoutIds },
    filter,
    minPossessions,
    customMetrics: [],
    meta: {
      nlQuery: input.trim(),
    },
  });

  // Compute deterministic confidence score based on token coverage and player recognition
  const hasRealPlayer = mentions.length > 0;
  const confidence = hasRealPlayer
    ? Math.min(0.99, 0.72 + Math.min(matchedTokens.length, 6) * 0.045)
    : 0.35;

  return {
    ast,
    confidence: Number(confidence.toFixed(2)),
    matchedTokens,
    warnings,
    mode: 'deterministic',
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
    'Schema: { "version": 1, "sport": "nba", "subjectPlayerId": string, "wowy": { "withIds": string[], "withoutIds": string[] }, "filter"?: FilterNode, "minPossessions": number, "customMetrics": [] }',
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
    return {
      ast: { ...validated, meta: { ...validated.meta, nlQuery: input.trim() } },
      confidence: 0.94,
      matchedTokens: ['llm:compiled'],
      warnings: [],
      mode: 'llm',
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
