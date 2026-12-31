import { expect, it } from 'vitest';
import { extractDeclarations } from './syntax.test-helper.js';
import { extractDocument, referenceKeys, sectionDigest } from './documents.js';
import { resolveGraph } from './graph.js';
import { proseTerms, tokens } from './lexical.js';

function extract(path: string, text: string) {
  return extractDocument({ path, size: Buffer.byteLength(text), blob: 'a'.repeat(40) }, text);
}

it('keeps anchors and byte spans across token splits', () => {
  const text = '# Guide\r\n' + 'é🚀测量time '.repeat(400);
  const original = extract('guide.md', text);
  const budget = { maxTokens: 43, countTokens: (span: string) => Array.from(`passage: ${span}`).length + 2 };
  const { records, passages } = extractDocument(original.file, text, budget);
  const first = original.records[0]!;
  expect(records.length).toBeGreaterThan(original.records.length);
  expect(new Set(records.map(r => r.id)).size).toBe(records.length);
  expect(first.kind === 'section' && records.every(r => r.kind === 'section' && r.sourceId === first.sourceId &&
    r.anchorId === first.anchorId)).toBe(true);
  const bytes = Buffer.from(text);
  expect(records.map(r => bytes.subarray(r.start, r.end).toString())).toEqual(passages);
  expect(passages.join('')).toBe(text);
  for (const span of passages) {
    expect(budget.countTokens(span)).toBeLessThanOrEqual(budget.maxTokens);
    expect(Buffer.byteLength(span)).toBeLessThanOrEqual(4096);
  }
  expect(extractDocument(original.file, 'a🚀', { ...budget, maxTokens: 12 }).passages).toEqual(['a', '🚀']);
  expect(() => extractDocument(original.file, '🚀', { ...budget, maxTokens: 11 })).toThrow('LIMIT_EXCEEDED');
});

it('keeps the original citation when only trailing whitespace exceeds the token budget', () => {
  const text = '水🚀 \r\n';
  const budget = { maxTokens: 2, countTokens: (span: string) => Array.from(span).length };
  const { records, passages } = extractDocument(extract('guide.md', text).file, text, budget);
  expect(records).toMatchObject([{ start: 0, end: 10, digest: sectionDigest('水🚀') }]);
  expect(passages).toEqual(['水🚀']);
});

it('does not split a UTF-8 space or make empty evidence at the citation byte limit', () => {
  const content = 'é'.repeat(2047);
  const text = content + ' \u3000\n';
  const { records, passages } = extract('guide.md', text);
  expect(records).toMatchObject([{ start: 0, end: 4095, digest: sectionDigest(content) }]);
  expect(passages).toEqual([content + ' ']);
});

it('measures and returns only the masked passage, never metadata or Markdown destinations', () => {
  const text = '---\nmeta: hidden\n---\n# [Guide](hidden.md)\n[Read][ref] ![Map](hidden.png)\n\n[ref]: hidden.md';
  const measured: string[] = [];
  const doc = extractDocument(extract('a.md', text).file, text, {
    maxTokens: 30, countTokens(span) { measured.push(span); return span.trim().length; },
  });
  expect(measured.length).toBeGreaterThan(0);
  expect(measured.join('')).not.toMatch(/hidden|meta/iu);
  expect(doc.passages.join('').replace(/\s+/gu, ' ').trim()).toBe('# Guide Read Map');
});

it('keeps nested autolinks and HTML out of image labels used as evidence', () => {
  const text = '# Guide ![<https://hidden.example>](a) ![<i id="hidden">alt</i>](b) ![https://hidden.example](c) ' +
    '![<hidden@example.org>](d) ![**<urn:hidden>**](e) ![hidden@example.org](f) ' +
    '![&lt;img src="hidden"&gt;](g) ![`<urn:hidden>`](h) ![<b title="hidden">alt</b>][ref]\n\n[ref]: hidden.svg';
  const doc = extract('guide.md', text);
  expect(doc.passages.join('')).not.toContain('hidden');
  expect(JSON.stringify(doc.records)).not.toContain('hidden');
});

it('retains literal comparisons in visible image text and section titles', () => {
  const text = '# Chart ![x < y](chart.svg)\n# Trend ![水 > 2][ref]\n\n[ref]: trend.svg';
  const { records, passages } = extract('guide.md', text);
  expect(records.map(record => record.title)).toEqual(['Chart x < y', 'Trend 水 > 2']);
  expect(passages.join('').replace(/\s+/gu, ' ').trim()).toBe('# Chart x < y # Trend 水 > 2');
});

it('keeps visible image labels in heading identities without redirecting a later anchor', () => {
  const doc = extract('guide.md', '# Chart ![logo@2x](hidden)\n# Chart ![**Sales**](hidden)\n# Chart');
  expect(doc.records.map(record => record.title)).toEqual(['Chart logo@2x', 'Chart Sales', 'Chart']);
  expect(doc.records[2]).toMatchObject({ sourceId: extract('guide.md', '# Chart').records[0]!.sourceId,
    anchorId: referenceKeys(extract('guide.md', '[Chart](#chart)'), () => true)[0]!.anchorId });
  expect(doc.passages.join('')).not.toContain('hidden');
});

it('keeps searchable identifiers intact when the passage budget splits ordinary prose', () => {
  const text = 'a '.repeat(350) + 'ChargeReversal' + ' b'.repeat(350);
  const { records, passages } = extractDocument(extract('guide.md', text).file, text,
    { maxTokens: 512, countTokens: span => Math.ceil(span.length / 2) + 2 });
  expect(passages.join('')).toBe(text);
  expect(records.flatMap(record => record.terms)).toEqual(expect.arrayContaining(['ChargeReversal', 'reversal']));
});

it('keeps long Unicode image labels at their original byte positions', () => {
  const label = '中'.repeat(1600);
  const text = `![${label}](hidden)`;
  const doc = extract('guide.md', text);
  expect(doc.passages.join('')).toBe(`  ${label}         `);
  expect(doc.records.map(r => Buffer.from(text).subarray(r.start, r.end).toString()).join('')).toBe(text);
});

it('groups exact screened copies across files and batches without changing citation spans', () => {
  expect(sectionDigest('x\n')).toBe(sectionDigest('x'));
  expect(sectionDigest('one two')).not.toBe(sectionDigest('two one'));
  expect(sectionDigest(' one two')).not.toBe(sectionDigest('one two'));
  const text = '# 水\none two';
  const first = extract('guide.md', text).records[0]!;
  const copy = `${text} \t\r\n`;
  const second = extract('another.md', `# Other\n\n${copy}`).records[1]!;
  expect(first).toMatchObject({ digest: sectionDigest(text), start: 0, end: Buffer.byteLength(text) });
  expect(second).toMatchObject({ digest: sectionDigest(text), start: 9, end: 9 + Buffer.byteLength(copy) });
  expect(second.id).not.toBe(first.id);
  for (const edit of ['# 水\n two one', '# 水\r\none two', '# 山\none two']) {
    expect(extract('guide.md', edit).records[0]).not.toMatchObject({ digest: sectionDigest(text) });
  }
});

it('keeps unspaced Han, mixed identifiers and original byte spans', () => {
  expect(proseTerms('测量'.repeat(34)).length).toBeGreaterThan(0);
  expect(tokens('readHTTP_测量42')).toEqual(expect.arrayContaining(['readHTTP_测量42', 'read', 'http', '测量', '42']));
  expect(proseTerms('測量温度を記録する การวัดอุณหภูมิ')).toEqual(expect.arrayContaining(['測量', '記録', 'วัด']));
  expect(proseTerms('가'.repeat(90))).toContain('가가');
  const meta = '\uFEFF---\r\nmeta: excludedCanary\r\n---\r\n';
  const first = '# Café 🚀\r\n测量测量\r\n';
  const next = '# Déjà\r\n[Label](a.md)\r\n';
  const text = meta + first + next;
  const { records } = extract('doc.md', text);
  expect(records.map(({ start, end }) => Buffer.from(text).subarray(start, end).toString())).toEqual([first, next]);
  expect(records[0]).toMatchObject({ terms: ['café', '测量'], frequencies: [1, 2], length: 3 });
  expect(JSON.stringify(records)).not.toMatch(/excludedcanary|meta/iu);
  expect(extract('empty.md', '+++\nkey="not evidence"\n+++\n').records).toEqual([]);
  expect(extract('empty.md', '[ref]: private.md').records).toEqual([]);
});

it('keeps exact identifiers even when Unicode compatibility expansion contains spaces', () => {
  const terms = tokens('ﷺ_Value');
  expect(terms).toContain('ﷺ_Value');
  expect(terms.some(term => /\s/u.test(term))).toBe(false);
});

it('keeps long identifier spellings without extending the alias or prose budget', () => {
  for (const name of ['X'.repeat(65), 'É'.repeat(256), '𐐀'.repeat(256), '_'.repeat(256)]) {
    expect(tokens(name).filter(term => term.length > 64)).toEqual([name]);
    expect(proseTerms(name).every(term => term.length <= 64)).toBe(true);
  }
});

it('never indexes autolinks, URL titles, HTML attributes, unused definitions or malformed paths', () => {
  const text = '# Start <https://hidden.example.org>\n[Visible](a.md "hidden") <img src="hidden">\n' +
    '[Invalid](a%GG.md) [Absolute](%2Fa.md) [Query](a%3Fb.md)\n\n[unused]: hidden.md';
  const doc = extract('index.md', text);
  expect(doc.records[0]).toMatchObject({ title: 'Start', terms: ['start', 'visible', 'invalid', 'absolute', 'query'] });
  expect(referenceKeys(doc, () => true)).toHaveLength(1);
});

it('keeps link labels and original spans but excludes destination names from lexical evidence', () => {
  const first = '# [Guide](<資料/)hidden.md>)\r\n[Details](\nelsewhere/\\)hidden.md) after\r\n';
  const text = first + '# Next\r\n[Note]:\r\n  elsewhere/hidden.md';
  const { records } = extract('guide.md', text);
  expect(records[0]).toMatchObject({ title: 'Guide', terms: ['guide', 'details', 'after'], end: Buffer.byteLength(first) });
  expect(records[1]).toMatchObject({ title: 'Next', terms: ['next'], start: Buffer.byteLength(first) });
});

it('masks nested definitions and destinations without hiding visible prose or literal examples', () => {
  const first = '\uFEFFCafé 🚀\r\n\r\n> [ref]: omitted/privatecanary.md\r\n\r\n- > [other]:\r\n  >   <資料/hidden.md>\r\n\r\n';
  const next = '# [Read][ref]\r\n[More][other] and [![diagram](imagecanary.md)](linkcanary.md) after\r\n' +
    '`[visible](example.md)`\r\n\r\n    [literal]: sample.md\r\n';
  const doc = extract('guide.md', first + next);
  expect(doc.records.map(r => r.terms)).toEqual([['café'], ['read', 'more', 'and', 'diagram',
    'after', 'visible', 'example', 'md', 'literal', 'sample']]);
  expect(doc.records.map(r => Buffer.from(first + next).subarray(r.start, r.end).toString())).toEqual([first, next]);
  expect(doc.links.map(link => link.url)).toContain('omitted/privatecanary.md');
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
  const graph = resolveGraph([home, guide].map(doc => ({ ...doc, links: referenceKeys(doc, () => true) })));
  expect(graph.entries[0]!.edges.slice(1).map(edge => edge.state)).toEqual(['resolved', 'missing', 'resolved']);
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
  const [links] = resolveGraph([home, result].map(doc => ({ ...doc, links: referenceKeys(doc, () => true) }))).entries;
  expect(links!.edges.slice(1)).toMatchObject([{ state: 'resolved', target: result.records[0]!.id }]);
});

it('does not mistake distinct declarations for continuations of one section', async () => {
  const text = 'declare function run(): string;\ndeclare function run(): number;';
  const api = await extractDeclarations({ path: 'Api.ts', blob: 'f'.repeat(40), size: text.length }, text);
  const home = extract('README.md', '[run](Api.ts#run)');
  const [links] = resolveGraph([home, api].map(doc => ({ ...doc, links: referenceKeys(doc, () => true) }))).entries;
  expect(links!.edges.slice(1)).toMatchObject([{ state: 'ambiguous', target: null }]);
});
