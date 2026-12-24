import {
  BARE_AT_MENTION_PATTERN,
  GITHUB_CHAR_REF_AMPERSAND_PATTERN,
  HTML_COMMENT_OPEN_PATTERN,
  JSON_UNTRUSTED_ESCAPE_PATTERN,
  UNTRUSTED_CLOSING_TAG_PATTERN,
  UNTRUSTED_DATA_SOURCE_PATTERN,
  ZERO_WIDTH_SPACE,
} from './constants.js';

/**
 * Neutralizes `@`-mentions (including Unicode look-alikes), HTML character references (`&#64;`, `&commat;`),
 * and HTML comment openers (`<!--`) so model or platform text posted to GitHub cannot trigger mentions or forge markers.
 */
export const neutralizeGitHubText = (text: string): string =>
  text
    .replace(GITHUB_CHAR_REF_AMPERSAND_PATTERN, `&${ZERO_WIDTH_SPACE}`)
    .replace(HTML_COMMENT_OPEN_PATTERN, '&lt;!--')
    .replace(BARE_AT_MENTION_PATTERN, `@${ZERO_WIDTH_SPACE}`);

/**
 * Serializes `value` as formatted JSON while Unicode-escaping `<`, `@`, and `&` so raw tags,
 * comments, character references, and mentions never appear literally in prompt or comment text.
 */
export const escapeJsonUntrusted = (value: unknown): string =>
  JSON.stringify(value, null, 2).replace(
    JSON_UNTRUSTED_ESCAPE_PATTERN,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

/**
 * Wraps `text` inside `<untrusted-data source="...">` tags after escaping any embedded
 * `</untrusted-data` closing sequence so untrusted input cannot break out of its fence.
 */
export function fenceUntrusted(source: string, text: string): string {
  if (!UNTRUSTED_DATA_SOURCE_PATTERN.test(source)) {
    throw new Error('An untrusted-data source is 1 to 40 lowercase letters or hyphens.');
  }
  return `<untrusted-data source="${source}">\n${text.replace(UNTRUSTED_CLOSING_TAG_PATTERN, '<\\/untrusted-data')}\n</untrusted-data>`;
}
