import { HIDDEN_CHARACTER_PATTERN } from './constants.js';

/**
 * Counts invisible format characters, bidirectional overrides/isolates, variation selectors,
 * byte-order marks, and astral tag characters present in `text`.
 */
export function countHiddenCharacters(text: string): number {
  return text.match(HIDDEN_CHARACTER_PATTERN)?.length ?? 0;
}
