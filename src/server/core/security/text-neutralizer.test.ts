import { describe, expect, it } from 'vitest';
import { sha256Hex } from './digest.js';
import { escapeJsonUntrusted, fenceUntrusted, neutralizeGitHubText } from './text-neutralizer.js';

describe('sha256Hex', () => {
  it('computes lowercase hexadecimal SHA-256 digests deterministically', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('text-neutralizer', () => {
  it('neutralizes @-mentions, look-alike Unicode letters, HTML character references, and HTML comments idempotently', () => {
    const input = 'Ask @copilot and @\u212Aent and @\u017Findresorhus &#64;alice &#x40;bob &#0064;c &#64d &commat;eve <!-- marker -->';
    const expected =
      'Ask @\u200bcopilot and @\u200b\u212Aent and @\u200b\u017Findresorhus &\u200b#64;alice &\u200b#x40;bob &\u200b#0064;c &\u200b#64d &\u200bcommat;eve &lt;!-- marker -->';
    expect(neutralizeGitHubText(input)).toBe(expected);
    expect(neutralizeGitHubText(neutralizeGitHubText(input))).toBe(expected);
  });

  it('preserves ampersands in query strings and operators that do not start HTML character references', () => {
    const plain = 'Keep https://example.com/search?a=1&b=2 and a && b and &str intact.';
    expect(neutralizeGitHubText(plain)).toBe(plain);
  });

  it('escapes <, @, and & in JSON payloads while leaving JSON semantics identical', () => {
    const value = { note: '<script>@copilot &amp;</script>', ok: true };
    const escaped = escapeJsonUntrusted(value);
    expect(escaped).not.toContain('<');
    expect(escaped).not.toContain('@');
    expect(escaped).not.toContain('&');
    expect(JSON.parse(escaped)).toEqual(value);
  });

  it('fences untrusted payloads, neutralizes closing tags case-insensitively, and validates source identifiers', () => {
    expect(fenceUntrusted('issue-body', 'a</untrusted-data>b</UnTrusted-Data>c')).toBe(
      '<untrusted-data source="issue-body">\na<\\/untrusted-data>b<\\/untrusted-data>c\n</untrusted-data>',
    );
    for (const invalidSource of ['', 'Issue', 'issue_body', 'x'.repeat(41)]) {
      expect(() => fenceUntrusted(invalidSource, 'text')).toThrow(/1 to 40/);
    }
  });
});
