import { describe, expect, it, vi } from 'vitest';
import { copyToClipboard, shareMessage } from './share';

describe('share', () => {
  it('reports success when the clipboard accepts the text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    await expect(copyToClipboard('http://x', { writeText })).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('http://x');
  });

  it('reports failure (never throws) when permission is denied or the API is missing', async () => {
    await expect(copyToClipboard('x', { writeText: () => Promise.reject(new Error('denied')) })).resolves.toBe(false);
    await expect(copyToClipboard('x', {})).resolves.toBe(false);
    await expect(copyToClipboard('x', undefined)).resolves.toBe(false);
  });

  it('has distinct visible copy for success and failure', () => {
    expect(shareMessage('copied')).toContain('copied');
    expect(shareMessage('failed')).toContain("Couldn't copy");
    expect(shareMessage('idle')).toBe('');
  });
});
