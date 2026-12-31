import { expect, it } from 'vitest';
import { sha256Hex } from '../../core/security/digest.js';
import { extractDeclarations } from './syntax.test-helper.js';
import { extractDocument, referenceKeys } from './documents.js';
import { resolveGraph } from './graph.js';
import { profileFor } from './profile.js';

async function graph(texts: Record<string, string>) {
  const files = await Promise.all(Object.entries(texts).map(async ([path, text]) => {
    const file = { path, size: Buffer.byteLength(text), blob: sha256Hex(text).slice(0, 40) };
    const doc = path.endsWith('.md') ? extractDocument(file, text) : await extractDeclarations(file, text);
    return { ...doc, links: referenceKeys(doc, path => Object.hasOwn(texts, path)) };
  }));
  return { files, ...resolveGraph(files) };
}

it('weights scripts by term frequency without counting link destinations or identifier separators', async () => {
  const { files, entries } = await graph({
    'doc.md': '猫 カナ 한국 ไทย мир мир مرحبا κόσμος [go](秘密.py#read_data)',
    '秘密.py': 'def read_data(): pass',
  });
  expect(entries[0]!.edges).toContainEqual(expect.objectContaining({ kind: 'link', target: files[1]!.records[0]!.id }));
  expect(profileFor(files)).toMatchObject({
    scripts: { han: 1, kana: 2, hangul: 2, thai: 3, cyrillic: 6, arabic: 5, other: 6 },
    identifiers: { snake: 1 }, formats: { markdown: 1, python: 1 },
  });
});

it('reaches continuation links from the file but anchors only the first passage', async () => {
  const firstPassage = '# Guide\n' + 'word '.repeat(817); // The next word would straddle byte 4096.
  const text = firstPassage + 'word '.repeat(8) + '[Back](#guide)';
  const { files, entries, coverage } = await graph({ 'guide.md': text });
  const [first, continuation] = files[0]!.records;
  const source = sha256Hex('guide.md');
  expect(entries[0]!.edges).toMatchObject([
    { kind: 'contains', source, start: 0, end: firstPassage.length, target: first!.id },
    { kind: 'contains', source, start: firstPassage.length, end: text.length, target: continuation!.id },
    { kind: 'link', source: continuation!.id, state: 'resolved', target: first!.id },
  ]);
  expect(coverage).toEqual({ resolved: 1, missing: 0, ambiguous: 0, unsupported: 0 });
});

it('keeps a file link one edge apart from definitions and resolves only explicit, scoped references', async () => {
  const text = '# Café 🚀\r\n[File](one/api.ts) [Exact](two/api.ts#Run) [Unknown](one/api.ts#unknown)';
  const { files, entries, coverage } = await graph({ 'doc.md': text,
    'one/api.ts': 'export function Run() {}', 'two/api.ts': 'export function Run() {}' });
  const [home, one, two] = files;
  const source = home!.records[0]!.id;
  const path = sha256Hex('one/api.ts');
  expect(entries[0]!.edges).toMatchObject([
    { kind: 'contains', source: sha256Hex('doc.md'), target: source },
    { kind: 'link', source, target: path, state: 'resolved' },
    { kind: 'link', source, target: two!.records[0]!.id, state: 'resolved' },
    { kind: 'link', source, target: null, state: 'missing' },
  ]);
  expect(entries[1]!.edges).toMatchObject([{ kind: 'defines', source: path, target: one!.records[0]!.id }]);
  const { start, end } = entries[0]!.edges[1]!;
  expect(Buffer.from(text).subarray(start, end).toString()).toBe('[File](one/api.ts)');
  expect(coverage).toEqual({ resolved: 2, missing: 1, ambiguous: 0, unsupported: 0 });
});

it('keeps direct module imports and re-exports separate from imported declarations', async () => {
  const { files, entries } = await graph({ 'entry.js': 'import "./facade.tsx";',
    'facade.tsx': 'export { Run } from "./impl.ts";', 'impl.ts': 'export function Run() {}' });
  expect(files[0]!.records).toEqual([]);
  expect(entries[0]!.edges).toMatchObject([{ kind: 'import', target: sha256Hex('facade.tsx') }]);
  expect(entries[1]!.edges).toMatchObject([{ kind: 'import', target: sha256Hex('impl.ts') }]);
  expect(entries[2]!.edges).toMatchObject([{ kind: 'defines', target: files[2]!.records[0]!.id }]);
});

it('resolves only the fully qualified fragment in a spaced file scope without retaining comments', async () => {
  const { files, entries } = await graph({
    'doc.md': '[Short](Order.cs#Order.Save) [Full](Order.cs#Acme.Orders.Order.Save)',
    'Order.cs': 'namespace Acme /*privateCanary*/ . Orders; class Order { public void Save(){} }',
  });
  const records = files[1]!.records;
  expect(records.map(r => r.title)).toEqual(['Acme.Orders.Order', 'Acme.Orders.Order.Save']);
  expect(entries[0]!.edges.slice(1)).toMatchObject([
    { state: 'missing', target: null }, { state: 'resolved', target: records[1]!.id },
  ]);
  expect(JSON.stringify(files)).not.toContain('privateCanary');
});

it('resolves repeated GFM slugs, encoded paths and used definitions, not ambiguous overloads', async () => {
  const { files, entries, coverage } = await graph({
    'doc.md': '[First][ref] [Second](a%20b.md#café-1) [Run](api.ts#run)\n\n[ref]: a%20b.md#caf%C3%A9\n[unused]: api.ts',
    'a b.md': '# **Café**\n# Café\n', 'api.ts': 'declare function run(): number;\ndeclare function run(): string;',
  });
  expect(entries[0]!.edges.slice(1)).toMatchObject([
    { target: files[1]!.records[0]!.id }, { target: files[1]!.records[1]!.id }, { state: 'ambiguous', target: null },
  ]);
  expect(coverage).toEqual({ resolved: 2, missing: 0, ambiguous: 1, unsupported: 0 });
});

it('does not redirect a plain fragment to a heading with a comparison in its image label', async () => {
  const { files, entries } = await graph({
    'doc.md': '[Plain](guide.md#chart) [Comparison](guide.md#chart-x--y)',
    'guide.md': '# Chart ![x < y](chart.svg)\n# Chart',
  });
  const [comparison, plain] = files[1]!.records;
  expect(entries[0]!.edges.slice(1)).toMatchObject([
    { state: 'resolved', target: plain!.id }, { state: 'resolved', target: comparison!.id },
  ]);
});

it('recognizes exact relative module paths without inferring a binding, bare package or body call', async () => {
  const text = '// 🚀\r\nimport { Run } from "./one/run.js"; import "two"; export function Start() { Run(); }';
  const { entries } = await graph({ 'entry.ts': text, 'one/run.js': 'export function Run() {}',
    'two/run.js': 'export function Run() {}' });
  const edges = entries[0]!.edges.filter(e => e.kind === 'import');
  expect(entries[0]!.edges.map(edge => edge.kind)).toEqual(['defines', 'import']);
  expect(edges).toMatchObject([{ source: sha256Hex('entry.ts'), target: sha256Hex('one/run.js'), state: 'resolved' }]);
  expect(Buffer.from(text).subarray(edges[0]!.start, edges[0]!.end).toString()).toBe('./one/run.js');
  expect(entries[2]!.inbound).toBe(0);
});
