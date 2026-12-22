/**
 * Typed engine failure for an id the dataset does not contain. The HTTP layer maps it in ONE place
 * (`classifyError` in @fulcrum/api): an unknown `player` is client input -> 400; an unknown `team`
 * (a known player pointing at a missing team) is a dataset inconsistency -> logged 500. No caller
 * matches on message text.
 */
export class UnknownEntityError extends Error {
  constructor(
    readonly kind: 'player' | 'team',
    readonly entityId: string,
    message: string = `Unknown ${kind} id "${entityId}"`,
  ) {
    super(message);
    this.name = 'UnknownEntityError';
  }
}
