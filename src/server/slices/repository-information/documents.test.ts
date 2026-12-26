import { expect, it } from 'vitest';
import { extractDocument, referenceKeys, resolveReferences } from './documents.js';
import { openLocalModel } from './embeddings.js';

function extract(path: string, text: string, count = (input: string) => input.split(/\s+/u).length) {
  return extractDocument({ path, size: Buffer.byteLength(text), blob: 'a'.repeat(40) }, text, count);
}

it('links to logical headings, skips metadata and covers the tail within the actual tokenizer window', async () => {
  const { countTokens } = await openLocalModel();
  const front = '---\r\ntitle: nonpublicmetadata\r\n---\r\n';
  const section = '# **Café** tips!\r\n' + 'Repeatable phrase. '.repeat(430) + '\r\n\r\nTail fact.';
  const guide = extract('docs/a.md', front + section, countTokens);
  expect(guide.inputs.length).toBeGreaterThan(2);
  expect(guide.inputs.every(t => countTokens(t) <= 384)).toBe(true);
  expect(guide.inputs.join('')).toBe(section);
  expect(guide.records.map(r => Buffer.from(front + section).subarray(r.start, r.end).toString())).toEqual(guide.inputs);
  const home = extract('README.md', '[guide](docs/a.md#caf%C3%A9-tips)');
  const graph = resolveReferences([home, guide].map(doc => ({ ...doc, links: referenceKeys(doc, () => true) })));
  expect(graph[0]!.edges).toEqual([{ state: 'resolved', target: guide.records[0]!.id }]);
  expect(extract('docs/b.md', '---\n').records).toHaveLength(0);
});

it('pins duplicate headings and resolves only repository links', () => {
  const first = '# Intro\r\n\r\nCafé \u{1F680}\r\n```\r\n# Not a section\r\n```\r\n';
  const text = first + '# Intro\r\nSecond';
  const guide = extract('docs/a.md', text);
  const home = extract('README.md', '[guide](docs/a.md) [missing](docs/b.md) [intro](docs/a.md#intro) [again](docs/a.md#intro-1) [external](https://example.org)');
  expect(new Set(guide.records.map(r => r.id)).size).toBe(2);
  expect(guide.records.map(r => Buffer.from(text).subarray(r.start, r.end).toString())).toEqual([first, '# Intro\r\nSecond']);
  const graph = resolveReferences([home, guide].map(doc => ({ ...doc, links: referenceKeys(doc, () => true) })));
  expect(graph[0]!.edges.map(edge => edge.state)).toEqual(['resolved', 'missing', 'resolved', 'resolved']);
  expect(graph[0]!.edges.slice(2).map(edge => edge.target)).toEqual(guide.records.map(r => r.id));
  expect(extract('docs/a.md', text)).toEqual(guide);
});

it('splits long Unicode evidence without breaking characters or repeating source spans', () => {
  const text = '# Guide\n' + '\u{1F680}'.repeat(3000);
  const result = extract('docs/guide.md', text);
  expect(result.records.length).toBeGreaterThan(1);
  expect(result.inputs.join('')).toBe(text);
  expect(result.records.every(r => r.end - r.start <= 4096)).toBe(true);
});

it('assigns GitHub fragments in order across inline HTML and nested headings', () => {
  const intro = extract('docs/intro.md', '# <em>Intro</em>\nOne\n\n> # Intro\n> Two\n\n# Intro\nThree');
  const home = extract('README.md', '[one](docs/intro.md#intro) [two](docs/intro.md#intro-1) [three](docs/intro.md#intro-2)');
  const graph = resolveReferences([home, intro].map(doc => ({ ...doc, links: referenceKeys(doc, () => true) })));
  expect(intro.records.map(r => r.title)).toEqual(['Intro', 'Intro', 'Intro']);
  expect(graph[0]!.edges.map(link => link.target)).toEqual(intro.records.map(r => r.id));
});

it.each(['+++\ntitle = "metadata"\n+++\n', '```\n```\n'])('omits structural Markdown without evidence: %s', text => {
  expect(extract('README.md', text).inputs).toHaveLength(0);
});
