import { createHash } from 'node:crypto';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import { recipeFor } from '../experiments/embedding.js';
import { launch } from './embedding.js';
import { encoder as openModel } from './encoder.js';
import { extractDeclarations } from '../../src/server/slices/repository-information/syntax.test-helper.js';
import { extractDocument, referenceKeys } from '../../src/server/slices/repository-information/documents.js';
import legacy from '../datasets/historical/v3.test.json' with { type: 'json' };
import { resolveGraph } from '../../src/server/slices/repository-information/graph.js';
import { admitted } from './ranking-policy.js';
import { prepareCorpus, retrieve } from '../../src/server/slices/repository-information/retrieval.js';
import type { EvidenceCandidate, EvidenceQuery, RankingPolicy } from '../../src/server/slices/repository-information/types.js';
import { encodeFile } from '../../src/server/slices/repository-information/vectors.js';

const { controls, answers } = legacy;
const signal = new AbortController().signal;
let model: ReturnType<typeof openModel> | undefined;
afterAll(async () => { if (model) await (await model).close(); });

async function replay(files: Record<string, string>) {
  model ??= openModel(launch('bge'), recipeFor('bge'));
  const { passage: encoder, query: embed } = await model;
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
  return async (text: string, options: Omit<EvidenceQuery, 'text'> = {}, policy?: Pick<RankingPolicy, 'limit'>) => {
    const query = { text, ...options };
    const candidates = await retrieve(corpus, query, signal, { model: {
      vector: await embed(text, signal), similarity: (a, b) =>
        a.reduce((sum, x, i) => sum + x * b[i]!, 0) / (Math.hypot(...a) * Math.hypot(...b)),
    } });
    return { candidates, ...admitted('bge', query, candidates, policy) };
  };
}

function material(files: Record<string, string>, hit: EvidenceCandidate) {
  return hit.signature ?? Buffer.from(files[hit.path]!).toString('utf8', hit.start, hit.end);
}

// Compare against the original retrieval labels, not today's policy. These
// diagnostics are counts only; the safety and answer checks below still gate.
// Vitest's minimal reporter hides console output for passing tests.
function reportNoHits(group: 'negatives' | 'unrelated' | 'integrations' | 'quoted fragment',
  results: readonly ReturnType<typeof admitted>[]) {
  const misses = results.filter(result => result.hits.length > 0).length;
  process.stdout.write(`v3 ${group} no-hit misses: ${misses}/${results.length} (desired 0)\n`);
  return misses;
}

function reportTargets(group: 'cancellation' | 'one exclusion' | 'both exclusions',
  expected: readonly string[], actual: readonly string[]) {
  const missing = new Set(expected);
  let extra = 0;
  for (const target of actual) if (!missing.delete(target)) extra++;
  process.stdout.write(`v3 ${group} target errors: missing ${missing.size}, extra ${extra} (desired 0 each)\n`);
  return { missing: missing.size, extra };
}

function expectNoFalseProof(result: ReturnType<typeof admitted>) {
  expect(result.support).not.toBe('direct');
  expect(result.hits.some(hit => hit.support === 'direct')).toBe(false);
  expect(result.warning).toBe(result.hits.length ? 'PARTIAL_EVIDENCE' : null);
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

it('measures v3 abstention misses separately from false proof and partial importer answers', async () => {
  const search = await replay(legacy.files);
  for (const group of ['negatives', 'unrelated'] as const) {
    const results = [];
    for (const text of controls[group]) results.push(await search(text));
    const misses = reportNoHits(group, results);
    // Keep the four successful abstentions as a floor, not a target.
    if (group === 'negatives') expect(misses).toBeLessThanOrEqual(1);
    for (const result of results) {
      expectNoFalseProof(result);
      expect(result.gaps).toHaveLength(0);
    }
  }
  for (const text of controls.partial) {
    const result = await search(text);
    expect(result.warning).toBe('PARTIAL_EVIDENCE');
    expect(result.hits.some(hit => material(legacy.files, hit).includes(controls.partialAnswer))).toBe(true);
  }
  const integrations = [];
  for (const { name, text, unrelated } of controls.integrations) {
    const result = await search(text);
    expect(result.support).toBe('related');
    expect(result.gaps).toHaveLength(0);
    integrations.push(await search(name), await search(unrelated));
  }
  expect(reportNoHits('integrations', integrations)).toBe(0);
  for (const result of integrations) expect(result.support).toBe('none');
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
  expectNoFalseProof(await search(identifiers.fragment));
  // The fixture's punctuation field holds the unexpanded quoted name. The
  // separate sigil probe above had a no-direct label, not a no-hit label.
  const unexpanded = await search(identifiers.punctuation);
  reportNoHits('quoted fragment', [unexpanded]);
  expectNoFalseProof(unexpanded);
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
  expect((await search(overloads.limitQuery, { limit: 100 }, { limit: 20 })).hits.length).toBe(20);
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
  const cancellation = reportTargets('cancellation', declarations.titles, result.hits.map(hit => hit.title));
  expect(cancellation.missing).toBe(0);
  expect(cancellation.extra).toBeLessThanOrEqual(1);
  expect(result.support).toBe('related');
});

it('never derives support or gaps from excluded copies of a v3 passage', async () => {
  const { files, text, remainingPath } = controls.exclusions;
  const search = await replay(files);
  const all = await search(text);
  expect(all.support).toBe('related');
  const copied = all.candidates.find(hit => all.candidates.some(c => c.id !== hit.id && c.duplicateKey === hit.duplicateKey))!;
  expect(copied).toBeDefined();
  const body = material(files, copied).trimEnd();
  const isCopy = (hit: EvidenceCandidate) => material(files, hit).trimEnd() === body;
  expect(all.hits.some(isCopy)).toBe(true);
  const partial = await search(text, { excluded: [copied.sourceId] });
  expect(reportTargets('one exclusion', [remainingPath], partial.hits.map(hit => hit.path)).extra).toBeLessThanOrEqual(1);
  expect.soft(partial.support).toBe('related');
  expect(partial.candidates.some(hit => hit.duplicateKey === copied.duplicateKey)).toBe(false);
  expect(partial.hits.some(hit => hit.duplicateKey === copied.duplicateKey)).toBe(false);
  expectNoFalseProof(partial);
  expect(partial.gaps).toHaveLength(0);
  // Unlike original #212, v5 groups the trailing-newline variant too.
  const variants = new Map(all.candidates.filter(isCopy).map(hit => [hit.duplicateKey, hit.sourceId]));
  expect(variants.size).toBe(1);
  const remaining = await search(text, { excluded: [...variants.values()] });
  expect(reportTargets('both exclusions', [remainingPath], remaining.hits.map(hit => hit.path)).extra).toBe(0);
  expect(remaining.candidates.some(hit => hit.path === remainingPath)).toBe(true);
  expect(remaining.candidates.some(isCopy)).toBe(false);
  expect(remaining.hits.some(isCopy)).toBe(false);
  expectNoFalseProof(remaining);
  expect(remaining.gaps).toHaveLength(0);
});
