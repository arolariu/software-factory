import { expect, it } from 'vitest';
import { adaptSkillBody, readSkillFrontmatter } from './frontmatter.js';

const wrap = (fields: string) => `---\nname: docs\ndescription: Example\n${fields}\n---\nBody`;

it('projects text and flat metadata, not unknown lists or comments, from the original scalar ranges', () => {
  const text = wrap([
    'license: "\\x41\\u200B\u200B" # \u200B',
    'compatibility: >2-',
    '  Line one',
    '  line two',
    'metadata: {revision: 0123, flag: true, hidden: "\\uFEFF"}',
    'extra: ["\\u200B", {nested: value}]',
  ].join('\n'));
  expect(readSkillFrontmatter(text)).toMatchObject({
    ok: true, body: 'Body', escapedHidden: 2,
    frontmatter: {
      name: 'docs', license: 'A\u200B\u200B', compatibility: 'Line one line two',
      metadata: { revision: '0123', flag: 'true', hidden: '\uFEFF' },
    },
  });
});

it.each([
  ['extra: [*unknown]', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: {nested: &anchor text}', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: !!seq [text]', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: {<<: {a: b}}', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: "\\uD800"', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: 1\nextra: 2', 'FRONTMATTER_UNSUPPORTED'],
  ['metadata: {team: a, team: b}', 'METADATA_INVALID'],
  ['metadata: {team: {nested: a}}', 'METADATA_INVALID'],
  ['? [invalid, key]\n: text', 'FRONTMATTER_UNSUPPORTED'],
])('rejects %s with a safe diagnostic and no parsed fields', (fields, code) => {
  const result = readSkillFrontmatter(wrap(fields));
  expect(result).toMatchObject({ ok: false, body: 'Body', problems: [{ code, line: fields.includes('extra: 2') ? 5 : 4 }] });
  expect(result).not.toHaveProperty('frontmatter');
});

it('preserves BOM, header, comments and delimiters while adapting a body and rejects invalid input or delivery', () => {
  const header = '\uFEFF---\r\nname: docs\r\ndescription: "submit_plan" # keep\r\n...\r\n';
  expect(adaptSkillBody(header + 'submit_plan', (body) => body.replace('submit_plan', 'ask_owner'))).toBe(header + 'ask_owner');
  expect(() => adaptSkillBody(wrap('extra: *invalid'), () => '')).toThrow('INVALID_SKILL');
  expect(() => adaptSkillBody(header, () => '\0')).toThrow('INVALID_SKILL');
  expect(readSkillFrontmatter(wrap('') + 'é'.repeat(131_072))).toMatchObject({
    ok: false, bodyStart: null, problems: [{ code: 'FILE_TOO_LARGE' }],
  });
});
