/**
 * Matches characters that a reader can't see: zero-width and format characters, direction controls,
 * variation selectors, byte-order marks and tag characters. It finds all of them, so `test` and `exec` would give
 * another result on every second call: use `match`, `matchAll` or `replace`.
 */
export const HIDDEN_CHARACTER_PATTERN =
  // oxlint-disable-next-line no-misleading-character-class -- lists the characters that join others on purpose
  /[\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

/** Counts the characters in `text` that a reader can't see. */
export function countHiddenCharacters(text: string): number {
  return text.match(HIDDEN_CHARACTER_PATTERN)?.length ?? 0;
}

/** Reject lone surrogates and C0 controls except tabs and line endings. */
export const textInvalid = (text: string): boolean =>
  !text.isWellFormed() || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text);
