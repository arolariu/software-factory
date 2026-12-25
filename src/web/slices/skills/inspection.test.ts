import { expect, it } from 'vitest';
import type { SkillFile } from '../../../shared/slices/skills/schemas.js';
import { inspectBundle, type InspectionResult } from './inspection.js';

const header = '---\nname: sample\ndescription: Example\n---\n';
const main = (text: string) => ({ path: 'SKILL.md', text });
async function check(files: SkillFile[]) {
  const results = new Map<string, InspectionResult>();
  await inspectBundle(files, new AbortController().signal, (result) => results.set(result.check, result));
  return results;
}

it('measures UTF-8 bytes, distinguishes the last valid byte and flags oversized metadata', async () => {
  const valid = header + 'é'.repeat(Math.floor((262144 - header.length) / 2)) + 'x'.repeat(header.length % 2);
  expect((await check([main(valid)])).get('Size')?.state).toBe('clear');
  expect((await check([main(valid + 'x')])).get('Size')?.state).toBe('error');
  const bad = await check([main(`---\nname: ${'a'.repeat(65)}\ndescription: ${'b'.repeat(1025)}\ncompatibility: ${'c'.repeat(501)}\n---\n`)]);
  expect(bad.get('Frontmatter')?.state).toBe('error');
  expect(bad.get('Frontmatter')?.summary).toMatch(/65.*1025.*501/);
  expect((await check([main('not a skill')])).get('Frontmatter')?.state).toBe('error');
});

it('accepts flat inline metadata but flags prohibited YAML even under ignored fields', async () => {
  const inspect = async (field: string) => (await check([main(header.replace('Example', `Example\n${field}`))])).get('Frontmatter');
  expect((await inspect('metadata: {flag: true, id: 0123}'))?.state).toBe('clear');
  expect((await inspect('extra: &ignored text'))?.state).toBe('error');
});

it('flags hidden characters introduced by double-quoted skill fields, not literal or ignored escapes', async () => {
  const source = (fields: string) => main(header.replace('Example', `Example\n${fields}`));
  expect((await check([source('metadata: {note: "\\U0000202E"}')])).get('Unicode'))
    .toMatchObject({ state: 'review', paths: ['SKILL.md'] });
  expect((await check([source(`license: '\\u200B'\nextra: "\\u202E"`)])).get('Unicode')?.state).toBe('clear');
});

it('checks actual paths, Unicode, encoding, broken links and cycles without resolving by basename', async () => {
  const results = await check([
    main(header + '[One](docs/item.md) [Missing](absent.md) [External](https://example.test)'),
    { path: 'docs/item.md', text: '[Two](../refs/item.md)' },
    { path: 'refs/item.md', text: '[Home](../SKILL.md)\u200b' },
    { path: '../bad', base64: '?' },
    { path: 'a/'.repeat(16) + 'b', text: '' },
    { path: 'x'.repeat(513), text: '' },
    { path: 'DOCS/item.md', text: '' },
  ]);
  expect(results.get('Paths')?.paths).toHaveLength(4);
  expect(results.get('Encoding')?.state).toBe('error');
  expect(results.get('Unicode')).toMatchObject({ state: 'review', paths: ['refs/item.md'] });
  expect(results.get('References')?.paths).toEqual(['absent.md']);
  expect(results.get('Complexity')).toMatchObject({ state: 'advisory', summary: expect.stringMatching(/cycle/i) });
});

it('stops without a later success when the draft is cancelled', async () => {
  const controller = new AbortController();
  const seen: string[] = [];
  await inspectBundle([main(header)], controller.signal, (result) => {
    seen.push(result.check);
    controller.abort();
  });
  expect(seen).toHaveLength(1);
});

it('flags a binary main file, malformed companion text and non-canonical binary encoding', async () => {
  const result = await check([
    { path: 'SKILL.md', base64: 'AA==' },
    { path: 'notes.md', text: 'invalid\u0000' },
    { path: 'assets/file.bin', base64: 'AQ' },
    { path: 'assets/valid.bin', base64: 'AQ==' },
  ]);
  expect(result.get('Frontmatter')?.state).toBe('error');
  expect(result.get('Encoding')?.paths).toEqual(['SKILL.md', 'notes.md', 'assets/file.bin']);
  const nonText = await check([main(header.replace('name:', 'compatibility: [12]\nname:'))]);
  expect(nonText.get('Frontmatter')?.state).toBe('error');
});

it('counts plain scalar text without parsing leading zeros or boolean-like fields', async () => {
  const result = await check([main('---\nname: true\ndescription: 0123\ncompatibility: 12\n---\n')]);
  expect(result.get('Frontmatter')).toMatchObject({ state: 'clear', summary: expect.stringMatching(/Name 4\/.*description 4\/.*compatibility 2\//) });
});

it.each(['Frontmatter', 'Unicode'])('cancels after %s before reporting reference results', async (stopAt) => {
  const controller = new AbortController();
  const seen: string[] = [];
  await inspectBundle([main(header)], controller.signal, (result) => {
    seen.push(result.check);
    if (result.check === stopAt) controller.abort();
  });
  expect(seen.at(-1)).toBe(stopAt);
  await inspectBundle([main(header)], controller.signal, (result) => seen.push(result.check));
  expect(seen.at(-1)).toBe(stopAt);
});
