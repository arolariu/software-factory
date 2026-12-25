import { expect, it } from 'vitest';
import { readSkillFrontmatter } from './frontmatter.js';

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
  ['extra: [!<> example]', 'FRONTMATTER_UNSUPPORTED'],
  ['metadata: {owner: !<> example}', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: [*unknown]', 'FRONTMATTER_UNSUPPORTED'],
  ['... # end\n%YAML 1.2', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: {nested: &anchor text}', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: !!seq [text]', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: {<<: {a: b}}', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: "\\uD800"', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: 1\nextra: 2', 'FRONTMATTER_UNSUPPORTED'],
  ['extra: [{nested: a, "nested": b}]', 'FRONTMATTER_UNSUPPORTED'],
  ['metadata: {team: a, "te\\x61m": b}', 'METADATA_INVALID'],
  ['metadata: {team: a, team: b}', 'METADATA_INVALID'],
  ['metadata: {team: {nested: a}}', 'METADATA_INVALID'],
  ['? [invalid, key]\n: text', 'FRONTMATTER_UNSUPPORTED'],
])('rejects %s with a safe diagnostic and no parsed fields', (fields, code) => {
  const result = readSkillFrontmatter(wrap(fields));
  expect(result).toMatchObject({ ok: false, body: 'Body', problems: [{ code, line: fields.includes('extra: 2') ? 5 : 4 }] });
  expect(result).not.toHaveProperty('frontmatter');
});

it('rejects a verbatim empty tag but accepts it as literal description text', () => {
  const description = (value: string) => readSkillFrontmatter(wrap('').replace('Example', value));
  expect(description('!<> example')).toMatchObject({ ok: false, problems: [{ code: 'FRONTMATTER_UNSUPPORTED', line: 3 }] });
  expect(description('"!<> example"')).toMatchObject({ ok: true, frontmatter: { description: '!<> example' } });
});

it('checks the UTF-8 byte limit before parsing the header', () => {
  expect(readSkillFrontmatter(wrap('') + 'é'.repeat(131_072))).toMatchObject({
    ok: false, bodyStart: null, problems: [{ code: 'FILE_TOO_LARGE' }],
  });
});
