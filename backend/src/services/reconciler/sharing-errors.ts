import { createHash } from 'crypto';

/**
 * AR1-12 (work-vvcv): the fingerprint a device sends with an accept to name the share suggestion it showed: SHA-256,
 * lowercase hex, of the suggestion text exactly as the API returned it (`suggestedContent`, UTF-8).
 */
export const SUGGESTION_FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

export function suggestionFingerprint(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The accept named a suggestion that is no longer the offer's (another device refined it). Nothing was shared. */
export class ShownSuggestionChangedError extends Error {
  constructor() {
    super('The share suggestion changed since it was shown');
    this.name = 'ShownSuggestionChangedError';
  }
}
