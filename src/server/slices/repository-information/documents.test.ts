import { expect, it } from 'vitest';
import { extractDocument, referenceKeys, resolveReferences } from './documents.js';

function extract(path: string, text: string) {
  return extractDocument({ path, size: Buffer.byteLength(text), blob: 'a'.repeat(40) }, text);
}

it('pins duplicate headings and resolves only repository links', () => {
  const first = '# Intro\r\n\r\nCafé \u{1F680}\r\n```\r\n# Not a section\r\n```\r\n';
  const text = first + '# Intro\r\nSecond';
  const guide = extract('docs/a.md', text);
  const home = extract('README.md', '[guide](docs/a.md) [missing](docs/b.md) [intro](docs/a.md#intro) [external](https://example.org)');
  expect(new Set(guide.records.map(r => r.id)).size).toBe(2);
  expect(guide.records.map(r => Buffer.from(text).subarray(r.start, r.end).toString())).toEqual([first, '# Intro\r\nSecond']);
  const graph = resolveReferences([home, guide].map(doc => ({ ...doc, links: referenceKeys(doc, () => true) })));
  expect(graph[0]!.edges.map(edge => edge.state)).toEqual(['resolved', 'missing', 'ambiguous']);
  expect(extract('docs/a.md', text)).toEqual(guide);
});

it('splits long Unicode evidence without breaking characters or repeating source spans', () => {
  const text = '# Guide\n' + '\u{1F680}'.repeat(3000);
  const result = extract('docs/guide.md', text);
  expect(result.records.length).toBeGreaterThan(1);
  expect(result.inputs.join('')).toBe(text);
  expect(result.records.every(r => r.end - r.start <= 4096)).toBe(true);
});
