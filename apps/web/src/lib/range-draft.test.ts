import { describe, expect, it } from 'vitest';
import { draftChanges, draftFromNode, parseRangeDraft } from './range-draft';

describe('range draft', () => {
  it('round-trips a node and treats blank as unbounded', () => {
    expect(draftFromNode({ min: -5, max: undefined })).toEqual({ min: '-5', max: '' });
    expect(parseRangeDraft({ min: '', max: '' })).toEqual({ ok: true, min: undefined, max: undefined });
  });

  it('keystroke-by-keystroke typing of -12 never produces an invalid commit candidate mid-way except "-"', () => {
    expect(parseRangeDraft({ min: '-', max: '5' })).toMatchObject({ ok: false });
    expect(parseRangeDraft({ min: '-1', max: '5' })).toEqual({ ok: true, min: -1, max: 5 });
    expect(parseRangeDraft({ min: '-12', max: '5' })).toEqual({ ok: true, min: -12, max: 5 });
  });

  it('rejects non-numbers, Infinity and min > max with a short message', () => {
    expect(parseRangeDraft({ min: 'abc', max: '' })).toEqual({ ok: false, error: 'Min must be a number' });
    expect(parseRangeDraft({ min: '', max: 'Infinity' })).toEqual({ ok: false, error: 'Max must be a number' });
    expect(parseRangeDraft({ min: '9', max: '3' })).toEqual({ ok: false, error: 'Min must be less than or equal to max' });
  });

  it('a draft equal to the node is not a change (blur without edits commits nothing)', () => {
    const node = { min: -5, max: 5 };
    expect(draftChanges(draftFromNode(node), node)).toBe(false);
    expect(draftChanges({ min: '-6', max: '5' }, node)).toBe(true);
    expect(draftChanges({ min: 'x', max: '5' }, node)).toBe(false);
  });
});
