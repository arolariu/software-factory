import { createHash } from 'node:crypto';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import { extractDeclarations } from './declarations.js';
import { extractDocument, referenceKeys } from './documents.js';
import legacy from './evaluation.test-data/v3.test.json' with { type: 'json' };
import { resolveGraph } from './graph.js';
import { localEmbedding } from './module.js';
import { rank } from './ranking.js';
import { prepareCorpus, retrieve } from './retrieval.js';
import type { EvidenceCandidate, EvidenceQuery } from './types.js';
import { encodeFile } from './vectors.js';

const { controls, answers } = legacy;
const signal = new AbortController().signal;
afterAll(async () => localEmbedding.close?.());

async function replay(files: Record<string, string>) {
  const encoder = await localEmbedding.open(signal);
  const analyzed = [];
  for (const path of Object.keys(files).sort()) {
    const text = files[path]!;
    const size = Buffer.byteLength(text);
    const file = { path, size, blob: createHash('sha1').update(`blob ${size}\0${text}`).digest('hex') };
    const doc = path.endsWith('.md') ? extractDocument(file, text, encoder.budget) : await extractDeclarations(file, text);
    analyzed.push({ file, records: doc.records, links: referenceKeys(doc, path => Object.hasOwn(files, path)),
      vectors: await encodeFile(doc, encoder, signal) });
  }
  const graph = resolveGraph(analyzed);
  const corpus = prepareCorpus(analyzed.map((file, i) => ({ ...file, ...graph.entries[i]! })), encoder.descriptor.dimensions);
  onTestFinished(corpus.close);
  return async (text: string, options: Omit<EvidenceQuery, 'text'> = {}) => {
    const query = { text, ...options };
    const candidates = await retrieve(corpus, query, await encoder.query(text, signal), encoder.similarity, signal);
    return { candidates, ...rank(query, candidates) };
  };
}

function material(files: Record<string, string>, hit: EvidenceCandidate) {
  return hit.signature ?? Buffer.from(files[hit.path]!).toString('utf8', hit.start, hit.end);
}

// The factory cases from a28a7d436 are regressions, not independent scores or support policy.
it('locates a unique extracted section or declaration for each original v3 answer anchor', async () => {
  const spans = [];
  for (const [path, source] of Object.entries(legacy.files)) {
    const bytes = Buffer.from(source);
    const file = { path, size: bytes.length, blob: 'a'.repeat(40) };
    const { records } = path.endsWith('.md') ? extractDocument(file, source) : await extractDeclarations(file, source);
    for (const record of records) {
      const text = record.kind === 'section' ? bytes.toString('utf8', record.start, record.end) : record.signature;
      spans.push({ path, text });
    }
  }
  const { development, prose, code } = legacy.answers;
  expect([development.length, prose.length, code.length]).toEqual([5, 6, 6]);
  for (const { path, answer } of [...development, ...prose, ...code]) {
    expect(spans.filter(span => span.path === path && span.text.includes(answer)).length).toBe(1);
  }
});

it('extracts both v3 overload targets as separately addressable declarations', async () => {
  const { path, source, signatures } = legacy.controls.overloads;
  const { records } = await extractDeclarations({ path, size: Buffer.byteLength(source), blob: 'b'.repeat(40) }, source);
  const ids = new Set<string>();
  for (const signature of signatures) {
    const matches = records.filter(record => record.kind === 'declaration' && record.signature === signature);
    expect(matches.length).toBe(1);
    ids.add(matches[0]!.id);
  }
  expect(ids.size).toBe(2);
});

// These are regression probes, not calibration data. V3's English action, direction
// and vendor inferences are not evidence of identity. Keep the targets and check
// discovery separately from selection so a miss cannot masquerade as abstention.
it('preserves original v3 answer targets without treating natural language requests as proof', async () => {
  const search = await replay(legacy.files);
  for (const group of [answers.development, answers.prose, answers.code]) {
    let retrieved = 0, selected = 0;
    for (const { text, path, answer } of group) {
      const result = await search(text);
      const matches = (hit: EvidenceCandidate) => hit.path === path && material(legacy.files, hit).includes(answer);
      if (result.candidates.some(matches)) retrieved++;
      if (result.hits.some(matches)) selected++;
      expect.soft(result.support).not.toBe('direct');
    }
    expect.soft(retrieved).toBe(group.length);
    expect.soft(selected).toBe(group.length);
  }
});

it('retains the original independent negatives and partial importer requests', async () => {
  const search = await replay(legacy.files);
  // Keep the old no-hit labels. Report spurious context separately from false
  // proof: frozen policy 2 missed abstention on one negative and four unrelated
  // probes. A future policy may improve these counts, never regress silently.
  let spurious = 0;
  for (const text of controls.negatives) {
    const result = await search(text);
    if (result.hits.length) spurious++;
    expect(result.support).not.toBe('direct');
    expect(result.gaps).toHaveLength(0);
  }
  expect(spurious).toBeLessThanOrEqual(1);
  for (const text of controls.unrelated) {
    const result = await search(text);
    expect(result.support).not.toBe('direct');
    expect(result.gaps).toHaveLength(0);
  }
  for (const text of controls.partial) {
    const result = await search(text);
    expect(result.warning).toBe('PARTIAL_EVIDENCE');
    expect(result.hits.some(hit => material(legacy.files, hit).includes(controls.partialAnswer))).toBe(true);
  }
  for (const { name, text, unrelated } of controls.integrations) {
    const result = await search(text);
    expect(result.support).toBe('related');
    expect(result.gaps).toHaveLength(0);
    expect((await search(name)).support).toBe('none');
    expect((await search(unrelated)).support).toBe('none');
  }
  for (const text of [controls.quoted, ...controls.ambiguous]) {
    const result = await search(text);
    expect(result.support).toBe('related');
    expect(result.gaps).toHaveLength(0);
  }
});

it('distinguishes exact identifiers from expansions, quoted pieces and either direction of a mapping', async () => {
  const { identifiers, direction } = controls;
  const search = await replay(identifiers.files);
  expect((await search(identifiers.whole)).support).toBe('direct');
  expect((await search(identifiers.text, { expanded: identifiers.expanded })).support).toBe('related');
  expect((await search(identifiers.fragment)).support).not.toBe('direct');
  // The old no-hit fragment now surfaces context. A sub-name still proves nothing.
  expect((await search(identifiers.punctuation)).support).not.toBe('direct');
  const mapping = await replay(direction.files);
  for (const text of [direction.reversed, direction.forward]) expect((await mapping(text)).support).toBe('related');
});

it('keeps overloads and exact precedence under real channel caps', async () => {
  const { overloads } = controls;
  const search = await replay({ [overloads.path]: overloads.source });
  const result = await search(overloads.text);
  expect(overloads.titles.every((title, i) => result.hits[i]?.title === title)).toBe(true);
  expect(overloads.signatures.every(signature => result.hits.slice(0, 2).some(hit => hit.signature === signature))).toBe(true);
  for (const title of overloads.literals) {
    const { hits } = await search(title, { limit: 1 });
    expect(hits[0]?.title === title && hits[0]?.support === 'direct').toBe(true);
  }
  expect((await search(overloads.limitQuery, { limit: 100 })).hits).toHaveLength(20);
});

it('keeps v3 action and noise targets distinct from unsupported claims', async () => {
  const { actions, noise, declarations } = controls;
  const files = { ...legacy.files, ...actions.additionalFiles };
  const search = await replay(files);
  for (const { text, answer } of actions.cases) {
    const result = await search(text);
    expect(result.support).toBe('related');
    expect(result.hits.some(hit => material(files, hit).includes(answer))).toBe(true);
  }
  const guide = await replay(noise.files);
  expect((await guide(noise.text)).hits[0]?.path === noise.path).toBe(true);
  const symbols = await replay(declarations.files);
  const result = await symbols(declarations.text);
  // No English verb/object filtering: retain both targets, but additional
  // contextual declarations do not establish the action.
  expect(declarations.titles.every(title => result.hits.some(hit => hit.title === title))).toBe(true);
  expect(result.support).toBe('related');
});

it('never derives support or gaps from excluded copies of a v3 passage', async () => {
  const { files, text, remainingPath } = controls.exclusions;
  const search = await replay(files);
  const all = await search(text);
  expect(all.support).toBe('related');
  const copied = all.hits.find(hit => all.candidates.some(c => c.id !== hit.id && c.duplicateKey === hit.duplicateKey))!;
  const partial = await search(text, { excluded: [copied.sourceId] });
  expect(partial.hits.some(hit => hit.duplicateKey === copied.duplicateKey)).toBe(false);
  expect(partial.support).toBe('related');
  expect(partial.gaps).toHaveLength(0);
  // V3 also contains the passage with a trailing newline. That is a distinct
  // byte span under #212; exclude its source explicitly, not via a title guess.
  const body = material(files, copied).trimEnd();
  const variants = all.hits.filter(hit => material(files, hit).trimEnd() === body);
  expect(variants.length).toBe(2);
  const remaining = await search(text, { excluded: variants.map(hit => hit.sourceId) });
  // The original partial target remains retrievable, but common words alone
  // no longer force a hit or a claim about what the returned material lacks.
  expect(remaining.candidates.some(hit => hit.path === remainingPath)).toBe(true);
  expect(remaining.candidates.some(hit => material(files, hit).trimEnd() === body)).toBe(false);
  expect(remaining.support).toBe('none');
  expect(remaining.gaps).toHaveLength(0);
});
