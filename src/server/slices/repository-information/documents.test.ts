import { expect, it } from 'vitest';
import { extractDeclarations } from './declarations.js';
import { extractDocument, referenceKeys, resolveReferences } from './documents.js';

function extract(path: string, text: string) {
  return extractDocument({ path, size: Buffer.byteLength(text), blob: 'a'.repeat(40) }, text);
}

it('keeps link labels and original spans but excludes destination names from lexical evidence', () => {
  const first = '# [Guide](<資料/)hidden.md>)\r\n[Details](\nelsewhere/\\)hidden.md) after\r\n';
  const text = first + '# Next\r\n[Note]:\r\n  elsewhere/hidden.md';
  const { records } = extract('guide.md', text);
  expect(records[0]).toMatchObject({ title: '[Guide]', terms: ['guide', 'details', 'after'], end: Buffer.byteLength(first) });
  expect(records[1]).toMatchObject({ title: 'Next', terms: ['next'], start: Buffer.byteLength(first) });
});

it('masks nested definitions and destinations without hiding visible prose or literal examples', () => {
  const first = '\uFEFFCafé 🚀\r\n\r\n> [ref]: omitted/privatecanary.md\r\n\r\n- > [other]:\r\n  >   <資料/hidden.md>\r\n\r\n';
  const next = '# [Read][ref]\r\n[More][other] and [![diagram](imagecanary.md)](linkcanary.md) after\r\n' +
    '`[visible](example.md)`\r\n\r\n    [literal]: sample.md\r\n';
  const doc = extract('guide.md', first + next);
  expect(doc.records.map(r => r.terms)).toEqual([['café'], ['read', 'ref', 'more', 'other', 'and', 'diagram',
    'after', 'visible', 'example', 'md', 'literal', 'sample']]);
  expect(doc.records.map(r => Buffer.from(first + next).subarray(r.start, r.end).toString())).toEqual([first, next]);
  expect(doc.links).toContain('omitted/privatecanary.md');
  expect(referenceKeys(doc, () => false)).toEqual([]);
});

it('pins duplicate headings and resolves only repository links', () => {
  const first = '# Intro\r\n\r\nCafé \u{1F680}\r\n```\r\n# Not a section\r\n```\r\n';
  const text = first + '# Intro\r\nSecond';
  const guide = extract('docs/a.md', text);
  const home = extract('README.md', '[guide](docs/a.md) [missing](docs/b.md) [intro](docs/a.md#intro) [external](https://example.org)');
  expect(new Set(guide.records.map(r => r.id)).size).toBe(2);
  expect(new Set(guide.records.map(r => r.sourceId)).size).toBe(2);
  expect(guide.records.map(r => Buffer.from(text).subarray(r.start, r.end).toString())).toEqual([first, '# Intro\r\nSecond']);
  const graph = resolveReferences([home, guide].map(doc => ({ ...doc, links: referenceKeys(doc, () => true) })));
  expect(graph[0]!.edges.map(edge => edge.state)).toEqual(['resolved', 'missing', 'ambiguous']);
  expect(extract('docs/a.md', text)).toEqual(guide);
});

it('splits long Unicode evidence without breaking characters or repeating source spans', () => {
  const text = '# Guide\r\n' + '\u{1F680}'.repeat(3000);
  const result = extract('docs/guide.md', text);
  expect(result.records.length).toBeGreaterThan(1);
  expect(new Set(result.records.map(r => r.sourceId)).size).toBe(1);
  expect(new Set(result.records.map(r => r.id)).size).toBe(result.records.length);
  expect(result.records.map(r => Buffer.from(text).subarray(r.start, r.end).toString()).join('')).toBe(text);
  expect(result.records.every(r => r.end - r.start <= 4096)).toBe(true);
  const changed = extractDocument({ ...result.file, blob: 'b'.repeat(40) }, text.replace('\u{1F680}', '\u{1F681}'));
  expect(changed.records[0]!.sourceId).toBe(result.records[0]!.sourceId);
  expect(changed.records[0]!.id).not.toBe(result.records[0]!.id);
  const home = extract('README.md', '[guide](docs/guide.md#guide)');
  const [links] = resolveReferences([home, result].map(doc => ({ ...doc, links: referenceKeys(doc, () => true) })));
  expect(links!.edges).toEqual([{ state: 'resolved', target: result.records[0]!.id }]);
});

it('does not mistake distinct declarations for continuations of one section', async () => {
  const text = 'declare function run(): string;\ndeclare function run(): number;';
  const api = await extractDeclarations({ path: 'Api.ts', blob: 'f'.repeat(40), size: text.length }, text);
  const home = extract('README.md', '[run](Api.ts#run)');
  const [links] = resolveReferences([home, api].map(doc => ({ ...doc, links: referenceKeys(doc, () => true) })));
  expect(links!.edges).toEqual([{ state: 'ambiguous', target: null }]);
});
