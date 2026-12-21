import { z } from 'zod';

/**
 * Safe whitelisted metric identifiers exposed to custom metric expressions.
 */
export const CUSTOM_METRIC_VARS = [
  'offRtg',
  'defRtg',
  'netRtg',
  'xOffRtg',
  'xDefRtg',
  'xNetRtg',
  'pace',
  'tsPct',
  'efgPct',
  'rimFreq',
  'threeFreq',
  'possessions',
  'luckOffDelta',
  'luckNetDelta',
] as const;

export type CustomMetricVar = (typeof CUSTOM_METRIC_VARS)[number];

export const CustomMetricVarSet: ReadonlySet<string> = new Set(CUSTOM_METRIC_VARS);

export const LineupFilterNodeSchema = z.object({
  type: z.literal('lineup'),
  side: z.enum(['team', 'opponent']),
  op: z.enum(['has_all', 'has_any', 'not_has_any']),
  playerIds: z.array(z.string().regex(/^[a-z0-9_-]+$/i)).min(1),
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

export type LineupFilterNode = z.infer<typeof LineupFilterNodeSchema>;
export type ContextFilterNode = z.infer<typeof ContextFilterNodeSchema>;
export type RangeFilterNode = z.infer<typeof RangeFilterNodeSchema>;
export type DateRangeFilterNode = z.infer<typeof DateRangeFilterNodeSchema>;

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
  | DateRangeFilterNode;

export const FilterNodeSchema: z.ZodType<FilterNode> = z.lazy(() =>
  z.union([
    z.object({
      type: z.literal('group'),
      op: z.enum(['AND', 'OR']),
      children: z.array(FilterNodeSchema),
    }),
    z.object({
      type: z.literal('not'),
      child: FilterNodeSchema,
    }),
    LineupFilterNodeSchema,
    ContextFilterNodeSchema,
    RangeFilterNodeSchema,
    DateRangeFilterNodeSchema,
  ]),
);

export const CustomMetricDefSchema = z.object({
  id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/),
  label: z.string().min(1).max(40),
  expression: z.string().min(1).max(160),
  format: z.enum(['number', 'percent', 'signed']).default('number'),
});

export type CustomMetricDef = z.infer<typeof CustomMetricDefSchema>;

export const QueryASTSchema = z.object({
  version: z.literal(1).default(1),
  sport: z.string().min(1).default('nba'),
  subjectPlayerId: z.string().regex(/^[a-z0-9_-]+$/i),
  wowy: z
    .object({
      withIds: z.array(z.string().regex(/^[a-z0-9_-]+$/i)).default([]),
      withoutIds: z.array(z.string().regex(/^[a-z0-9_-]+$/i)).default([]),
    })
    .default({ withIds: [], withoutIds: [] }),
  filter: FilterNodeSchema.optional(),
  minPossessions: z.number().int().min(0).max(5000).default(100),
  customMetrics: z.array(CustomMetricDefSchema).max(6).default([]),
  meta: z
    .object({
      title: z.string().max(120).optional(),
      nlQuery: z.string().max(300).optional(),
    })
    .optional(),
});

export type QueryAST = z.infer<typeof QueryASTSchema>;

/* -------------------------------------------------------------------------- */
/* Safe recursive-descent arithmetic expression evaluator (no eval/Function)  */
/* -------------------------------------------------------------------------- */

type Token =
  | { kind: 'number'; value: number }
  | { kind: 'ident'; name: string }
  | { kind: 'op'; op: '+' | '-' | '*' | '/' }
  | { kind: 'lparen' }
  | { kind: 'rparen' };

function tokenizeExpression(expr: string): Token[] {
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
      if (!CustomMetricVarSet.has(name)) {
        throw new Error(
          `Unknown metric variable "${name}". Allowed: ${CUSTOM_METRIC_VARS.join(', ')}`,
        );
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
    private readonly vars: Record<CustomMetricVar, number>,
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
      const key = t.name as CustomMetricVar;
      return this.vars[key];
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

export function evaluateCustomMetricExpression(
  expr: string,
  vars: Record<CustomMetricVar, number>,
): number {
  const tokens = tokenizeExpression(expr);
  return new ExpressionParser(tokens, vars).parse();
}

export function validateCustomMetricExpression(expr: string): { valid: boolean; error?: string } {
  const dummyVars: Record<CustomMetricVar, number> = {
    offRtg: 115,
    defRtg: 112,
    netRtg: 3,
    xOffRtg: 114,
    xDefRtg: 112,
    xNetRtg: 2,
    pace: 99,
    tsPct: 0.58,
    efgPct: 0.54,
    rimFreq: 0.3,
    threeFreq: 0.35,
    possessions: 500,
    luckOffDelta: 1,
    luckNetDelta: 1,
  };
  try {
    const tokens = tokenizeExpression(expr);
    const val = new ExpressionParser(tokens, dummyVars).parse();
    if (!Number.isFinite(val)) return { valid: false, error: 'Result is not finite' };
    return { valid: true };
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : 'Invalid expression' };
  }
}
