import { QueryASTSchema, summarizeZodIssues, type QueryAST } from '@fulcrum/core';

export type AstJsonResult = { ok: true; ast: QueryAST } | { ok: false; error: string };

const SHOWN_ISSUES = 3;

/**
 * Parses the advanced editor's JSON. Failures are a short, human summary (at most three `path: message`
 * lines), never a raw `ZodError.message` dump (AGENTS rule 12 applies to the UI as well as the API).
 */
export function parseAstJson(text: string): AstJsonResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'That is not valid JSON. Check for a missing comma, quote or bracket.' };
  }
  const res = QueryASTSchema.safeParse(parsed);
  if (res.success) return { ok: true, ast: res.data };
  const issues = summarizeZodIssues(res.error, 10);
  const shown = issues.slice(0, SHOWN_ISSUES).map((i) => `${i.path || 'query'}: ${i.message}`);
  const more = res.error.issues.length - shown.length;
  return {
    ok: false,
    error: `This is not a valid query. ${shown.join('; ')}${more > 0 ? `; and ${more} more problem${more === 1 ? '' : 's'}` : ''}`,
  };
}
