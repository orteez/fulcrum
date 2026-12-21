import type { RangeFilterNode } from '@fulcrum/core';

/**
 * Local draft of a numeric range filter. The AST is committed only on blur / Enter, and only when the
 * draft is valid, so typing "-12" is one undo step and one toast, not three (AGENTS rule 21).
 */
export interface RangeDraft {
  min: string;
  max: string;
}

export type RangeParse =
  | { ok: true; min: number | undefined; max: number | undefined }
  | { ok: false; error: string };

export function draftFromNode(node: Pick<RangeFilterNode, 'min' | 'max'>): RangeDraft {
  return { min: node.min === undefined ? '' : String(node.min), max: node.max === undefined ? '' : String(node.max) };
}

function parseBound(text: string, name: string): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const t = text.trim();
  if (t === '') return { ok: true, value: undefined };
  const n = Number(t);
  if (!Number.isFinite(n)) return { ok: false, error: `${name} must be a number` };
  return { ok: true, value: n };
}

export function parseRangeDraft(draft: RangeDraft): RangeParse {
  const min = parseBound(draft.min, 'Min');
  if (!min.ok) return min;
  const max = parseBound(draft.max, 'Max');
  if (!max.ok) return max;
  if (min.value !== undefined && max.value !== undefined && min.value > max.value) {
    return { ok: false, error: 'Min must be less than or equal to max' };
  }
  return { ok: true, min: min.value, max: max.value };
}

/** True when committing the draft would change the AST (so blur without edits is a no-op). */
export function draftChanges(draft: RangeDraft, node: Pick<RangeFilterNode, 'min' | 'max'>): boolean {
  const parsed = parseRangeDraft(draft);
  return parsed.ok && (parsed.min !== node.min || parsed.max !== node.max);
}
