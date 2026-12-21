export type ShareStatus = 'idle' | 'copied' | 'failed';

interface ClipboardLike {
  writeText?: (text: string) => Promise<void>;
}

/** Copies text with the async clipboard API; resolves false (never throws) when unavailable or denied. */
export async function copyToClipboard(
  text: string,
  clipboard: ClipboardLike | undefined = typeof navigator === 'undefined' ? undefined : navigator.clipboard,
): Promise<boolean> {
  if (!clipboard?.writeText) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export const SHARE_FEEDBACK_MS = 2400;

/** Visible, announceable copy for each share state. */
export function shareMessage(status: ShareStatus): string {
  switch (status) {
    case 'copied':
      return 'Link copied to clipboard';
    case 'failed':
      return "Couldn't copy automatically. Select the link below and copy it.";
    default:
      return '';
  }
}
