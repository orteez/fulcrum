import { z } from 'zod';

/**
 * Sport-agnostic metric identifiers exposed to custom metric expressions. Sport-specific variables
 * (NBA `rimFreq`) come from `SportPlugin.customMetricVars` and are passed as `extraVars`.
 */
export const GENERIC_METRIC_VARS = [
  'offRtg',
  'defRtg',
  'netRtg',
  'xOffRtg',
  'xDefRtg',
  'xNetRtg',
  'pace',
  'tsPct',
  'efgPct',
  'threeFreq',
  'possessions',
  'luckOffDelta',
  'luckNetDelta',
] as const;

export type GenericMetricVar = (typeof GENERIC_METRIC_VARS)[number];

/** Variable name -> value for one cohort; the key set IS the expression whitelist. */
export type MetricVarValues = Record<string, number>;

/** Illustrative values used only to dry-run an expression in `validateCustomMetricExpression`. */
const DUMMY_GENERIC_VALUES: Record<GenericMetricVar, number> = {
  offRtg: 115,
  defRtg: 112,
  netRtg: 3,
  xOffRtg: 114,
  xDefRtg: 112,
  xNetRtg: 2,
  pace: 99,
  tsPct: 0.58,
  efgPct: 0.54,
  threeFreq: 0.35,
  possessions: 500,
  luckOffDelta: 1,
  luckNetDelta: 1,
};

/**
 * Resource limits for untrusted ASTs (ADR-0018). The filter tree is walked ITERATIVELY
 * (see `checkFilterTreeLimits`) before Zod recurses, so a hostile 100k-deep body is rejected
 * without ever growing the JS stack.
 */
/** Sport assumed when a request omits `sport` (the only built-in sport module). */
export const DEFAULT_SPORT_ID = 'nba';

export const AST_LIMITS = {
  /** Max filter nesting depth; the root filter node is depth 1. */
  maxFilterDepth: 8,
  /** Max total filter nodes (groups, nots and leaves). */
  maxFilterNodes: 100,
  /** Max ids per lineup node and per wowy with/without list. */
  maxIdsPerList: 30,
  /** Max customMetrics definitions. */
  maxCustomMetrics: 6,
} as const;

const PlayerIdSchema = z.string().max(64).regex(/^[a-z0-9_-]+$/i);

export const LineupFilterNodeSchema = z.object({
  type: z.literal('lineup'),
  side: z.enum(['team', 'opponent']),
  op: z.enum(['has_all', 'has_any', 'not_has_any']),
  playerIds: z.array(PlayerIdSchema).min(1).max(AST_LIMITS.maxIdsPerList),
});

export const ContextFilterNodeSchema = z.object({
  type: z.literal('context'),
  flag: z.string().regex(/^[a-z0-9_]+$/i),
  value: z.boolean(),
});

export const RangeFilterNodeSchema = z.object({
  type: z.literal('range'),
  field: z.enum(['score_diff', 'period', 'duration_sec', 'possessions']),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
});

export const DateRangeFilterNodeSchema = z.object({
  type: z.literal('date_range'),
  start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

/** Season labels as the dataset spells them ("2025-26"). Quote-free, so safe to inline after validation. */
export const SEASON_PATTERN = /^[A-Za-z0-9_./ -]{1,16}$/;

export const SeasonFilterNodeSchema = z.object({
  type: z.literal('season'),
  seasons: z.array(z.string().regex(SEASON_PATTERN)).min(1).max(AST_LIMITS.maxIdsPerList),
});

export type LineupFilterNode = z.infer<typeof LineupFilterNodeSchema>;
export type ContextFilterNode = z.infer<typeof ContextFilterNodeSchema>;
export type RangeFilterNode = z.infer<typeof RangeFilterNodeSchema>;
export type DateRangeFilterNode = z.infer<typeof DateRangeFilterNodeSchema>;
export type SeasonFilterNode = z.infer<typeof SeasonFilterNodeSchema>;

export interface GroupFilterNode {
  type: 'group';
  op: 'AND' | 'OR';
  children: FilterNode[];
}

export interface NotFilterNode {
  type: 'not';
  child: FilterNode;
}

export type FilterNode =
  | GroupFilterNode
  | NotFilterNode
  | LineupFilterNode
  | ContextFilterNode
  | RangeFilterNode
  | DateRangeFilterNode
  | SeasonFilterNode;

/** Structural schema without limit checks; recursion happens only through this reference. */
const StructuralFilterNodeSchema: z.ZodType<FilterNode> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('group'),
    op: z.enum(['AND', 'OR']),
    children: z.array(z.lazy(() => StructuralFilterNodeSchema)),
  }),
  z.object({
    type: z.literal('not'),
    child: z.lazy(() => StructuralFilterNodeSchema),
  }),
  LineupFilterNodeSchema,
  ContextFilterNodeSchema,
  RangeFilterNodeSchema,
  DateRangeFilterNodeSchema,
  SeasonFilterNodeSchema,
]);

export interface FilterTreeStats {
  depth: number;
  nodes: number;
  /** True when a limit was exceeded and the walk stopped early (stats are then lower bounds). */
  truncated: boolean;
}

/**
 * Measures depth and node count of an untrusted filter tree with an explicit stack (no recursion),
 * stopping as soon as a limit is crossed so the cost is O(maxFilterNodes) regardless of input size.
 */
export function measureFilterTree(
  root: unknown,
  maxDepth: number = AST_LIMITS.maxFilterDepth,
  maxNodes: number = AST_LIMITS.maxFilterNodes,
): FilterTreeStats {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 1 }];
  let nodes = 0;
  let depth = 0;
  while (stack.length > 0) {
    const item = stack.pop() as { node: unknown; depth: number };
    if (item.node === null || typeof item.node !== 'object') continue;
    nodes += 1;
    depth = Math.max(depth, item.depth);
    if (item.depth > maxDepth || nodes > maxNodes) return { depth, nodes, truncated: true };
    const rec = item.node as { type?: unknown; children?: unknown; child?: unknown };
    if (rec.type === 'group' && Array.isArray(rec.children)) {
      // A giant sibling array alone would blow the node budget; bail before pushing it all.
      if (rec.children.length > maxNodes) return { depth, nodes: nodes + rec.children.length, truncated: true };
      for (const child of rec.children) stack.push({ node: child, depth: item.depth + 1 });
    } else if (rec.type === 'not' && rec.child !== undefined) {
      stack.push({ node: rec.child, depth: item.depth + 1 });
    }
  }
  return { depth, nodes, truncated: false };
}

/**
 * Public filter schema: the limit check runs first and (because a failed refinement marks the
 * pipeline dirty) the recursive structural parse never sees an over-limit tree.
 */
export const FilterNodeSchema: z.ZodType<FilterNode> = z
  .unknown()
  .superRefine((value, ctx) => {
    const stats = measureFilterTree(value);
    if (stats.truncated) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Filter exceeds limits (max depth ${AST_LIMITS.maxFilterDepth}, max ${AST_LIMITS.maxFilterNodes} nodes)`,
      });
    }
  })
  .pipe(StructuralFilterNodeSchema) as unknown as z.ZodType<FilterNode>;

export const CustomMetricDefSchema = z.object({
  id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/),
  label: z.string().min(1).max(40),
  expression: z.string().min(1).max(160),
  format: z.enum(['number', 'percent', 'signed']).default('number'),
});

export type CustomMetricDef = z.infer<typeof CustomMetricDefSchema>;

export const QueryASTSchema = z.object({
  version: z.literal(1).default(1),
  // Bounded: the value is echoed into logs/errors by some callers, so it must not be an unbounded dimension.
  sport: z.string().min(1).max(32).default(DEFAULT_SPORT_ID),
  subjectPlayerId: PlayerIdSchema,
  wowy: z
    .object({
      withIds: z.array(PlayerIdSchema).max(AST_LIMITS.maxIdsPerList).default([]),
      withoutIds: z.array(PlayerIdSchema).max(AST_LIMITS.maxIdsPerList).default([]),
    })
    .default({ withIds: [], withoutIds: [] }),
  filter: FilterNodeSchema.optional(),
  minPossessions: z.number().int().min(0).max(5000).default(100),
  customMetrics: z.array(CustomMetricDefSchema).max(AST_LIMITS.maxCustomMetrics).default([]),
  meta: z
    .object({
      title: z.string().max(120).optional(),
      nlQuery: z.string().max(300).optional(),
    })
    .optional(),
});

export type QueryAST = z.infer<typeof QueryASTSchema>;

export interface FlatIssue {
  path: string;
  message: string;
}

export const MAX_REPORTED_ISSUES = 10;

/**
 * Flattens a ZodError into at most `max` `{path,message}` pairs. Never forwards nested
 * `unionErrors`, so an invalid deeply-nested body cannot amplify into a multi-megabyte response.
 */
export function summarizeZodIssues(
  error: { issues: ReadonlyArray<{ path: ReadonlyArray<string | number>; message: string }> },
  max: number = MAX_REPORTED_ISSUES,
): FlatIssue[] {
  return error.issues.slice(0, max).map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message.slice(0, 200),
  }));
}

/** Iteratively tests whether any array/object nesting in `value` is deeper than `maxDepth`. */
export function exceedsJsonDepth(value: unknown, maxDepth: number): boolean {
  const stack: Array<{ v: unknown; d: number }> = [{ v: value, d: 1 }];
  let visited = 0;
  while (stack.length > 0) {
    const { v, d } = stack.pop() as { v: unknown; d: number };
    if (v === null || typeof v !== 'object') continue;
    if (d > maxDepth) return true;
    // A body this large is bounded by the HTTP body limit; cap the walk anyway.
    if ((visited += 1) > 200_000) return true;
    const children = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
    for (const c of children) stack.push({ v: c, d: d + 1 });
  }
  return false;
}

/** Player ids referenced by a (validated) filter tree, collected iteratively. */
export function collectFilterPlayerIds(filter: FilterNode | undefined): string[] {
  if (!filter) return [];
  const ids = new Set<string>();
  const stack: FilterNode[] = [filter];
  while (stack.length > 0) {
    const node = stack.pop() as FilterNode;
    if (node.type === 'lineup') node.playerIds.forEach((id) => ids.add(id));
    else if (node.type === 'group') stack.push(...node.children);
    else if (node.type === 'not') stack.push(node.child);
  }
  return [...ids];
}

function sortedUnique(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

function normalizeFilter(node: FilterNode): FilterNode {
  // Depth/node counts are bounded by AST_LIMITS for validated ASTs, so plain recursion is safe here.
  switch (node.type) {
    case 'group':
      return { ...node, children: node.children.map(normalizeFilter) };
    case 'not':
      return { ...node, child: normalizeFilter(node.child) };
    case 'lineup':
      return { ...node, playerIds: sortedUnique(node.playerIds) };
    case 'season':
      return { ...node, seasons: sortedUnique(node.seasons) };
    default:
      return node;
  }
}

/**
 * Semantic normalization of an already-validated AST: wowy id lists and lineup id lists are SETS
 * (`list_has_all` / `list_has_any` ignore order and duplicates), so they are de-duplicated and
 * sorted. The subject is dropped from both wowy lists (it is always ON in cohort A by definition).
 * Group child order and display-only `meta` are preserved. Results (labels, footnote) therefore
 * list ids in sorted order; the caller's own AST is still echoed in `QueryResult.ast`.
 */
export function normalizeQueryAst(ast: QueryAST): QueryAST {
  return {
    ...ast,
    wowy: {
      withIds: sortedUnique(ast.wowy.withIds.filter((id) => id !== ast.subjectPlayerId)),
      withoutIds: sortedUnique(ast.wowy.withoutIds.filter((id) => id !== ast.subjectPlayerId)),
    },
    ...(ast.filter ? { filter: normalizeFilter(ast.filter) } : {}),
  };
}

/** Domain-level contradictions Zod cannot express; returns a human message or null. */
export function findAstContradiction(ast: QueryAST): string | null {
  const without = new Set(ast.wowy.withoutIds);
  if (without.has(ast.subjectPlayerId)) {
    return `subjectPlayerId "${ast.subjectPlayerId}" cannot also appear in wowy.withoutIds`;
  }
  const overlap = ast.wowy.withIds.find((id) => without.has(id));
  if (overlap) return `wowy.withIds and wowy.withoutIds overlap on "${overlap}"`;
  return null;
}

/* -------------------------------------------------------------------------- */
/* Safe recursive-descent arithmetic expression evaluator (no eval/Function)  */
/* -------------------------------------------------------------------------- */

type Token =
  | { kind: 'number'; value: number }
  | { kind: 'ident'; name: string }
  | { kind: 'op'; op: '+' | '-' | '*' | '/' }
  | { kind: 'lparen' }
  | { kind: 'rparen' };

function tokenizeExpression(expr: string, allowedVars: ReadonlySet<string>): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (!ch) break;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      i++;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      tokens.push({ kind: 'op', op: ch });
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let numStr = '';
      let seenDot = false;
      while (i < expr.length) {
        const c = expr[i];
        if (!c || !/[0-9.]/.test(c)) break;
        if (c === '.') {
          if (seenDot) throw new Error(`Invalid number literal near index ${i}`);
          seenDot = true;
        }
        numStr += c;
        i++;
      }
      const value = Number(numStr);
      if (!Number.isFinite(value)) throw new Error(`Invalid number literal "${numStr}"`);
      tokens.push({ kind: 'number', value });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let name = '';
      while (i < expr.length) {
        const c = expr[i];
        if (!c || !/[a-zA-Z0-9_]/.test(c)) break;
        name += c;
        i++;
      }
      if (!allowedVars.has(name)) {
        throw new Error(`Unknown metric variable "${name}". Allowed: ${[...allowedVars].join(', ')}`);
      }
      tokens.push({ kind: 'ident', name });
      continue;
    }
    throw new Error(`Unexpected character "${ch}" at index ${i}`);
  }
  return tokens;
}

class ExpressionParser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly vars: MetricVarValues,
  ) {}

  parse(): number {
    if (this.tokens.length === 0) {
      throw new Error('Expression cannot be empty');
    }
    const result = this.parseAddSub();
    if (this.pos < this.tokens.length) {
      throw new Error('Unexpected trailing token in expression');
    }
    if (!Number.isFinite(result)) {
      return 0;
    }
    return result;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token | undefined {
    const t = this.tokens[this.pos];
    this.pos++;
    return t;
  }

  private parseAddSub(): number {
    let left = this.parseMulDiv();
    while (true) {
      const t = this.peek();
      if (t && t.kind === 'op' && (t.op === '+' || t.op === '-')) {
        this.consume();
        const right = this.parseMulDiv();
        left = t.op === '+' ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  }

  private parseMulDiv(): number {
    let left = this.parseUnary();
    while (true) {
      const t = this.peek();
      if (t && t.kind === 'op' && (t.op === '*' || t.op === '/')) {
        this.consume();
        const right = this.parseUnary();
        if (t.op === '/') {
          left = right === 0 ? 0 : left / right;
        } else {
          left = left * right;
        }
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): number {
    const t = this.peek();
    if (t && t.kind === 'op' && (t.op === '+' || t.op === '-')) {
      this.consume();
      const val = this.parseUnary();
      return t.op === '-' ? -val : val;
    }
    return this.parsePrimary();
  }

  private parsePrimary(): number {
    const t = this.consume();
    if (!t) {
      throw new Error('Unexpected end of expression');
    }
    if (t.kind === 'number') {
      return t.value;
    }
    if (t.kind === 'ident') {
      return this.vars[t.name] as number;
    }
    if (t.kind === 'lparen') {
      const val = this.parseAddSub();
      const close = this.consume();
      if (!close || close.kind !== 'rparen') {
        throw new Error('Unclosed parenthesis in expression');
      }
      return val;
    }
    throw new Error('Unexpected token in expression');
  }
}

/** Evaluates `expr` against `vars`; only the keys of `vars` are legal identifiers. */
export function evaluateCustomMetricExpression(expr: string, vars: MetricVarValues): number {
  const tokens = tokenizeExpression(expr, new Set(Object.keys(vars)));
  return new ExpressionParser(tokens, vars).parse();
}

/** Dry-runs `expr` with the generic whitelist plus the sport's `extraVars`. */
export function validateCustomMetricExpression(
  expr: string,
  extraVars: readonly string[] = [],
): { valid: boolean; error?: string } {
  const dummyVars: MetricVarValues = { ...DUMMY_GENERIC_VALUES };
  for (const name of extraVars) dummyVars[name] = 0.5;
  try {
    const tokens = tokenizeExpression(expr, new Set(Object.keys(dummyVars)));
    const val = new ExpressionParser(tokens, dummyVars).parse();
    if (!Number.isFinite(val)) return { valid: false, error: 'Result is not finite' };
    return { valid: true };
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : 'Invalid expression' };
  }
}
