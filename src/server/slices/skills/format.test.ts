import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { parseSkill, renameSkill, skillContentHash, SkillInvalid, skillLimits } from './format.js';

const skill = (front: string, body = 'Body') => [{ path: 'SKILL.md', text: `---\n${front}\n---\n${body}` }];
const ok = 'name: ok\ndescription: d';
const refused = (...fields: { field: string; code: string }[]) => expect.objectContaining({ fields });

it('parses a minimal skill and hashes independently of file order', () => {
  const a = parseSkill([...skill('name: pdf-tools\ndescription: Work with PDFs.'), { path: 'scripts/run.sh', text: 'echo hi' }]);
  const b = parseSkill([{ path: 'scripts/run.sh', text: 'echo hi' }, ...skill('name: pdf-tools\ndescription: Work with PDFs.')]);
  expect(a).toMatchObject({ name: 'pdf-tools', description: 'Work with PDFs.' });
  expect(a.contentHash).toMatch(/^[0-9a-f]{64}$/);
  expect(b.contentHash).toBe(a.contentHash);
  expect(b.files.map((file) => file.path)).toEqual(['SKILL.md', 'scripts/run.sh']);
  expect(a.frontmatter).toStrictEqual({ name: 'pdf-tools', description: 'Work with PDFs.' });
  expect(a.body).toBe('Body');
});

it('parses a Windows-authored skill with a BOM and CRLF like an LF one', () => {
  const lf = parseSkill(skill('name: win\ndescription: >-\n  Folded\n  text'));
  const crlf = parseSkill([{ path: 'SKILL.md', text: '\uFEFF---\r\nname: win\r\ndescription: >-\r\n  Folded\r\n  text\r\n---\r\nBody' }]);
  expect(crlf).toMatchObject({ name: 'win', description: 'Folded text', hiddenCharacters: 0 });
  expect(lf.description).toBe(crlf.description);
  expect(crlf.frontmatter).toStrictEqual(lf.frontmatter);
  expect(crlf.body).toBe(lf.body);
  expect(crlf.files[0]?.bytes.subarray(0, 4)).toEqual(Buffer.from('\uFEFF-'));
  expect(crlf.contentHash).not.toBe(lf.contentHash);
});

it('returns the recognized frontmatter as parsed and the body as written', () => {
  const parsed = parseSkill(skill([
    'name: pdf-tools',
    'description: Work with PDFs.',
    'license: Apache-2.0',
    'compatibility: Requires poppler',
    'allowed-tools: Bash(git:*) Read',
    'metadata:',
    '  author: example-org',
    '  version: "1.0"',
    '  notes: |',
    '    Line one',
    '    Line two',
    'unknown: kept as written',
  ].join('\n'), '\n# PDF tools\r\n\r\nUse it.\n'));
  expect(parsed.frontmatter).toStrictEqual({
    name: 'pdf-tools',
    description: 'Work with PDFs.',
    license: 'Apache-2.0',
    compatibility: 'Requires poppler',
    allowedTools: 'Bash(git:*) Read',
    metadata: { author: 'example-org', version: '1.0', notes: 'Line one\nLine two\n' },
  });
  expect(parsed.body).toBe('\n# PDF tools\r\n\r\nUse it.\n');
  expect(parseSkill([{ path: 'SKILL.md', text: `---\n${ok}\n...` }]).body).toBe('');
  expect(parseSkill([{ path: 'SKILL.md', text: `---\n${ok}\n...\n` }]).body).toBe('');
});

it.each([
  ["'It''s MIT' # note", "It's MIT"],
  ['"a\\"b\\\\c\\nd\\te\\u0041" ', 'a"b\\c\nd\teA'],
  ['MIT # a comment', 'MIT'],
  ['MIT\n  continued', 'MIT continued'],
  ['\n  MIT', 'MIT'],
  ['"\\x41"', 'A'],
  ['|2\n  MIT', 'MIT\n'],
  ['C# and a#b', 'C# and a#b'],
  ['https://example.test/a\t', 'https://example.test/a'],
  ['|\n  one\n\n  two\n', 'one\n\ntwo\n'],
  ['|-\n  one\n  two', 'one\ntwo'],
  ['|+\n  one\n', 'one\n\n'],
  ['|+\n', '\n'],
  ['|\n\n  one', '\none\n'],
  ['|\n    deep\n      deeper\n# a trailing comment', 'deep\n  deeper\n'],
  ['>\n  one\n  two\n\n  three\n    more\n  four', 'one two\nthree\n  more\nfour\n'],
  ['> # a comment\n  one', 'one\n'],
  ['|', ''],
])('reads the license %j as %j', (value, license) => {
  expect(parseSkill(skill(`# a comment\n\n${ok}\n\nlicense: ${value}`)).frontmatter.license).toBe(license);
});

it('leaves out optional keys that have no value', () => {
  expect(parseSkill(skill(`${ok}\nlicense:\ncompatibility: # none`)).frontmatter).toStrictEqual({ name: 'ok', description: 'd' });
});

it.each([
  ['name: -bad\ndescription: d', 'name', 'NAME_INVALID'],
  ['name: a--b\ndescription: d', 'name', 'NAME_INVALID'],
  [`name: ok\ndescription: ${'x'.repeat(1025)}`, 'description', 'DESCRIPTION_INVALID'],
  [`name: ok\ndescription: d\ncompatibility: ${'x'.repeat(501)}`, 'compatibility', 'COMPATIBILITY_TOO_LONG'],
  ['name: [a]\ndescription: d', 'SKILL.md', 'FRONTMATTER_UNSUPPORTED'],
  ['description: d', 'name', 'NAME_INVALID'],
  ['name:\ndescription: d', 'name', 'NAME_INVALID'],
  ['name: PDF\ndescription: d', 'name', 'NAME_INVALID'],
  [`name: ${'a'.repeat(65)}\ndescription: d`, 'name', 'NAME_INVALID'],
  ['name:\n  first: a\ndescription: d', 'name', 'NAME_INVALID'],
  ['name: ok', 'description', 'DESCRIPTION_INVALID'],
  ["name: ok\ndescription: ''", 'description', 'DESCRIPTION_INVALID'],
  ['name: ok\ndescription:\n  text: d', 'description', 'DESCRIPTION_INVALID'],
  [`${ok}\nmetadata: author`, 'metadata', 'METADATA_INVALID'],
  [`${ok}\nmetadata:`, 'metadata', 'METADATA_INVALID'],
  [`${ok}\nmetadata:\n  author:\n    name: a`, 'metadata', 'METADATA_INVALID'],
  [`${ok}\nmetadata:\n  author:`, 'metadata', 'METADATA_INVALID'],
  [`${ok}\nmetadata:\n  author: a\n  author: b`, 'metadata', 'METADATA_INVALID'],
  [`${ok}\nallowed-tools:`, 'allowed-tools', 'ALLOWED_TOOLS_INVALID'],
  [`${ok}\nallowed-tools:\n  Read: yes`, 'allowed-tools', 'ALLOWED_TOOLS_INVALID'],
])('refuses %s', (front, field, code) => {
  expect(() => parseSkill(skill(front))).toThrow(expect.objectContaining({ fields: [{ field, code }] }));
});

it.each([
  `${ok}\nlicense: &anchor MIT`,
  `${ok}\nlicense: *alias`,
  `${ok}\nlicense: !!str MIT`,
  `${ok}\nlicense: {name: MIT}`,
  `${ok}\nlicense: - MIT`,
  `${ok}\nlicense:\n  - MIT`,
  `${ok}\nallowed-tools:\n- Read`,
  `${ok}\nlicense: MIT\nlicense: BSD`,
  `name: ok\nname: ok\ndescription: d`,
  `${ok}\nlicense: 'MIT`,
  `${ok}\nlicense: 'MIT'S'`,
  `${ok}\nlicense: "MIT`,
  `${ok}\nlicense: "\\u0000"`,
  `${ok}\nlicense: "\\uD800"`,
  `${ok}\nlicense: MIT: yes`,
  `${ok}\nlicense: MIT:`,
  `${ok}\nlicense: @MIT`,
  `${ok}\nlicense: |\n    MIT\n  less`,
  `${ok}\nlicense: |\n      \n    MIT`,
  `${ok}\nlicense: |\n  MIT\n# a comment\n  more`,
  `${ok}\nlicense:\n  name: MIT`,
  `${ok}\ncompatibility:\n  os: linux`,
  `${ok}\nextra: &ignored text`,
  `${ok}\nextra: {hidden: *ignored}`,
  `${ok}\nextra: [{tagged: !!str text}]`,
  `${ok}\nmetadata:\n  tags: [a]`,
  `${ok}\nmetadata:\n  tags:\n    - a`,
  `${ok}\nmetadata:\n  - a`,
  `${ok}\nmetadata:\n  author: a\n plain: b`,
  `${ok}\nmetadata:\n  author: a\n  plain`,
  `${ok}\njust text`,
  `${ok}\nlicense: MIT\n\tmore`,
  `  stray\n${ok}`,
])('refuses the unsupported frontmatter %j alone', (front) => {
  expect(() => parseSkill(skill(front))).toThrow(refused({ field: 'SKILL.md', code: 'FRONTMATTER_UNSUPPORTED' }));
});

it('keeps unknown keys, including lists, without interpreting them', () => {
  expect(parseSkill(skill('name: ok\ndescription: d\ntags:\n- a\n- b\nextra: [1, 2]')).name).toBe('ok');
  expect(parseSkill(skill('name: ok\ndescription: d\ntags:\n- a\n\n# a comment\n- b\nextra: [1,\n  2]')).frontmatter)
    .toStrictEqual({ name: 'ok', description: 'd' });
});

it('accepts flat inline metadata without coercing values or losing quoted empties', () => {
  expect(parseSkill(skill(`${ok}\nlicense: ""\nmetadata: {author: a, revision: 0123, enabled: true}`)).frontmatter)
    .toStrictEqual({ name: 'ok', description: 'd', license: '', metadata: { author: 'a', revision: '0123', enabled: 'true' } });
});

it('accepts names, descriptions and compatibility notes at their limits', () => {
  const parsed = parseSkill(skill(`name: ${'a'.repeat(64)}\ndescription: ${'d'.repeat(1024)}\ncompatibility: ${'c'.repeat(500)}`));
  expect(parsed.name).toHaveLength(64);
  expect(parsed.description).toHaveLength(1024);
  expect(parsed.frontmatter.compatibility).toHaveLength(500);
});

it('refuses a skill without a root SKILL.md, frontmatter or a text SKILL.md', () => {
  expect(() => parseSkill([])).toThrow(refused({ field: 'SKILL.md', code: 'MISSING_SKILL_MD' }));
  expect(() => parseSkill([{ path: 'docs/SKILL.md', text: `---\n${ok}\n---\n` }]))
    .toThrow(refused({ field: 'SKILL.md', code: 'MISSING_SKILL_MD' }));
  expect(() => parseSkill([{ path: 'SKILL.md', text: `${ok}\n` }])).toThrow(refused({ field: 'SKILL.md', code: 'FRONTMATTER_MISSING' }));
  expect(() => parseSkill([{ path: 'SKILL.md', text: `---\n${ok}\n` }])).toThrow(refused({ field: 'SKILL.md', code: 'FRONTMATTER_MISSING' }));
  expect(() => parseSkill([{ path: 'SKILL.md', base64: Buffer.from(`---\n${ok}\n---\n`).toString('base64') }]))
    .toThrow(refused({ field: 'files[0]', code: 'ENCODING_INVALID' }));
});

it.each([
  '../x', '/abs', 'a\\b', 'C:x', 'a//b', './a',
  '', 'dir/', 'a/./b', 'a\u0001b', 'a\u007Fb', 'a\uD800b', 'x'.repeat(513), Array.from({ length: 17 }, () => 'd').join('/'),
])('refuses the path %j', (path) => {
  expect(() => parseSkill([...skill('name: ok\ndescription: d'), { path, text: '' }]))
    .toThrow(expect.objectContaining({ fields: [{ field: 'files[1]', code: 'PATH_INVALID' }] }));
});

it('accepts a path at the length and depth limits', () => {
  const path = `${'d/'.repeat(15)}${'x'.repeat(482)}`;
  expect(parseSkill([...skill(ok), { path, text: '' }]).files.map((file) => file.path)).toEqual(['SKILL.md', path]);
});

it('refuses case duplicates, oversized versions, NUL text and non-canonical base64', () => {
  const valid = skill(ok);
  expect(() => parseSkill([...valid, { path: 'README.md', text: '' }, { path: 'readme.md', text: '' }]))
    .toThrow(refused({ field: 'files[2]', code: 'PATH_DUPLICATE' }));
  const extra = Array.from({ length: 100 }, (_, index) => ({ path: `notes/${index}.md`, text: '' }));
  expect(() => parseSkill([...valid, ...extra])).toThrow(refused({ field: 'files', code: 'TOO_MANY_FILES' }));
  expect(parseSkill([...valid, ...extra.slice(1)]).files).toHaveLength(skillLimits.files);
  const header = `---\n${ok}\n---\n`;
  expect(() => parseSkill([{ path: 'SKILL.md', text: header + 'x'.repeat(262_145 - header.length) }]))
    .toThrow(refused({ field: 'files[0]', code: 'FILE_TOO_LARGE' }));
  expect(parseSkill([{ path: 'SKILL.md', text: header + 'x'.repeat(262_144 - header.length) }]).files[0]?.bytes)
    .toHaveLength(skillLimits.skillMdBytes);
  expect(() => parseSkill([...valid, { path: 'a.txt', text: 'a\u0000b' }])).toThrow(refused({ field: 'files[1]', code: 'TEXT_INVALID' }));
  expect(() => parseSkill([...valid, { path: 'a.txt', text: 'a\uDC00b' }])).toThrow(refused({ field: 'files[1]', code: 'TEXT_INVALID' }));
  expect(() => parseSkill([...valid, { path: 'a.bin', base64: 'YQ' }])).toThrow(refused({ field: 'files[1]', code: 'BASE64_INVALID' }));
});

it('refuses more than 100 files at once, without checking them', () => {
  const files = [...skill(ok), { path: '../escape', text: '' }, ...Array.from({ length: 99 }, (_, index) => ({ path: `notes/${index}.md`, text: '' }))];
  expect(files).toHaveLength(skillLimits.files + 1);
  expect(() => parseSkill(files)).toThrow(refused({ field: 'files', code: 'TOO_MANY_FILES' }));
});

it('refuses a version over the total size limit', () => {
  const text = `---\n${ok}\n---\n`;
  const room = skillLimits.totalBytes - text.length;
  expect(parseSkill([{ path: 'SKILL.md', text }, { path: 'big.txt', text: 'x'.repeat(room) }]).files).toHaveLength(2);
  expect(() => parseSkill([{ path: 'SKILL.md', text }, { path: 'big.txt', text: 'x'.repeat(room + 1) }]))
    .toThrow(refused({ field: 'files', code: 'TOTAL_TOO_LARGE' }));
});

it('collects every field error into one refusal', () => {
  const files = [
    { path: 'SKILL.md', text: `---\nname: Bad\ndescription: d\ncompatibility: ${'x'.repeat(501)}\n---\n` },
    { path: '../x', text: 'a\u0000' },
    { path: 'skill.md', base64: 'YQ' },
  ];
  expect(() => parseSkill(files)).toThrow(SkillInvalid);
  expect(() => parseSkill(files)).toThrow(refused(
    { field: 'files[1]', code: 'PATH_INVALID' },
    { field: 'files[1]', code: 'TEXT_INVALID' },
    { field: 'files[2]', code: 'PATH_DUPLICATE' },
    { field: 'files[2]', code: 'BASE64_INVALID' },
    { field: 'name', code: 'NAME_INVALID' },
    { field: 'compatibility', code: 'COMPATIBILITY_TOO_LONG' },
  ));
});

it('counts hidden characters across text files', () => {
  expect(parseSkill(skill('name: ok\ndescription: d', 'a\u200Bb\u202Ec')).hiddenCharacters).toBe(2);
  expect(parseSkill([
    { path: 'SKILL.md', text: `\uFEFF---\n${ok}\n---\n\uFEFF` },
    { path: 'notes.md', text: '\uFEFFnote\u2066' },
    { path: 'data.bin', base64: Buffer.from('\u200B').toString('base64') },
  ]).hiddenCharacters).toBe(3);
});

it('counts hidden characters that frontmatter escapes produce, once each', () => {
  expect(parseSkill(skill('name: ok\ndescription: "a\\u200Bb"')).hiddenCharacters).toBe(1);
  expect(parseSkill(skill([
    'name: ok',
    'description: "\\u200B\u200B\\u202e"',
    'metadata:',
    '  note: "\\uFEFF"',
    "license: '\\u200B' # single-quoted, so not decoded",
  ].join('\n'))).hiddenCharacters).toBe(4);
});

it('counts only newly decoded controls in quoted metadata keys and values', () => {
  const header = `name: ok\ndescription: d\nmetadata: {"\\u202Eowner": yes, "\u200Braw": "\\uFEFF", '\\u202Etext': no, : empty}`;
  const parsed = parseSkill(skill(header));
  expect(parsed.frontmatter.metadata?.['']).toBe('empty');
  expect(parsed.hiddenCharacters).toBe(3);
});

it('stores text as UTF-8 and base64 as decoded bytes, sorted by path', () => {
  const parsed = parseSkill([{ path: 'z.png', base64: 'iVBORw==' }, ...skill(ok), { path: 'a.txt', text: 'é' }]);
  expect(parsed.files).toEqual([
    { path: 'SKILL.md', encoding: 'text', bytes: Buffer.from(`---\n${ok}\n---\nBody`) },
    { path: 'a.txt', encoding: 'text', bytes: Buffer.from([0xc3, 0xa9]) },
    { path: 'z.png', encoding: 'base64', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
  ]);
  expect(parsed.contentHash).toBe(skillContentHash(parsed.files));
});

it('hashes the path, encoding, byte length and bytes of each file in path order', () => {
  const files = [
    { path: 'b.bin', encoding: 'base64' as const, bytes: new Uint8Array([0, 255]) },
    { path: 'SKILL.md', encoding: 'text' as const, bytes: Buffer.from('é') },
  ];
  const expected = createHash('sha256')
    .update('SKILL.md\ntext\n2\n').update(Buffer.from('é'))
    .update('b.bin\nbase64\n2\n').update(new Uint8Array([0, 255]))
    .digest('hex');
  expect(skillContentHash(files)).toBe(expected);
});

it('renames only the frontmatter name line', () => {
  expect(renameSkill('---\r\n{ "name": "a", description: a, metadata: {name: a} }\r\n...\r\nname: a', 'b'))
    .toBe('---\r\n{ "name": b, description: a, metadata: {name: a} }\r\n...\r\nname: a');
  expect(renameSkill('---\nname: a\ndescription: name: a\n---\nname: a', 'b')).toBe('---\nname: b\ndescription: name: a\n---\nname: a');
  const windows = '\uFEFF---\r\nmetadata:\r\n  name: a\r\nname: "a" # old\r\ndescription: d\r\n...\r\nname: a';
  const renamed = renameSkill(windows, 'b');
  expect(renamed).toBe('\uFEFF---\r\nmetadata:\r\n  name: a\r\nname: b\r\ndescription: d\r\n...\r\nname: a');
  expect(parseSkill([{ path: 'SKILL.md', text: renamed }]).name).toBe('b');
  expect(renameSkill('name: a\n', 'b')).toBe('name: a\n');
});

it.each([
  ['? name\n: |-\n  old\n', '? name\n: new\n'],
  ['? # key\r\n  name\r\n: old # value\r\n', '? # key\r\n  name\r\n: new # value\r\n'],
])('preserves explicit key syntax and the following field when duplicating %j', (before, after) => {
  const rest = 'description: Example\n---\nBody';
  const original = `---\n${before}${rest}`;
  expect(parseSkill([{ path: 'SKILL.md', text: original }]).name).toBe('old');
  const copy = renameSkill(original, 'new');
  expect(copy).toBe(`---\n${after}${rest}`);
  expect(parseSkill([{ path: 'SKILL.md', text: copy }]).name).toBe('new');
});

it('renames a block-scalar name with its continuation lines, leaving the rest byte for byte', () => {
  const renamed = renameSkill('---\r\nname: |\r\n  old-name\r\n\r\n# kept\r\ndescription: d\r\n---\r\nBody', 'new-name');
  expect(renamed).toBe('---\r\nname: new-name\r\n\r\n# kept\r\ndescription: d\r\n---\r\nBody');
  expect(parseSkill([{ path: 'SKILL.md', text: renamed }]).name).toBe('new-name');
  expect(renameSkill('---\nname: >-\n    old\n  # kept\n\ndescription: d\n---\n', 'new'))
    .toBe('---\nname: new\n  # kept\n\ndescription: d\n---\n');
});
