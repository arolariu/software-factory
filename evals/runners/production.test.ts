import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { extractDocument, sectionDigest } from '../../src/server/slices/repository-information/documents.js';
import { createEmbeddingRuntime } from '../../src/server/slices/repository-information/embeddings.js';
import { defaultRecipe, selectedRecipe } from '../../src/server/slices/repository-information/model-catalog.js';
import { packStore } from '../../src/server/slices/repository-information/packs.js';
import type { EmbeddingLease } from '../../src/server/slices/repository-information/types.js';
import { dataset, fingerprint, frozenControl, recipeFor, runtime } from '../experiments/embedding.js';
import { assess, costsExceeded } from '../scorers/embedding.js';
import { benchmark } from './embedding.js';

const signal = AbortSignal.timeout(180_000);

async function provision(ids: string[]) {
  await mkdir('evals/reports', { recursive: true });
  const root = await mkdtemp(resolve('evals/reports', 'packs-'));
  const store = packStore(root, () => { throw new Error('Offline'); });
  const cpu = createEmbeddingRuntime(store);
  onTestFinished(async () => {
    await cpu.close();
    await rm(root, { recursive: true, force: true });
  });
  for (const id of ids) {
    const pack = selectedRecipe(id);
    expect(pack.descriptor.inputRecipe).toBe(fingerprint({ runtime, recipe: recipeFor(id) }));
    await store.seed([pack], resolve(process.env['SF_EVAL_MODELS'] ?? '.models', id), signal);
    expect((await store.plan([pack])).missingBytes).toBe(0);
  }
  return cpu;
}

async function checkGranite(model: EmbeddingLease) {
  const batch = ['library', 'Quand faut-il rendre les livres empruntés à la bibliothèque ?', '地震发生时躲在坚固的桌子下面。'];
  const vectors = await model.encode(batch, signal);
  for (const [i, j, expected] of [[0, 1, .793], [0, 2, .638], [1, 2, .698]] as const) {
    expect(Math.abs(model.similarity(vectors[i]!, vectors[j]!) - expected)).toBeLessThan(.035);
  }
  for (const suffix of ['', '\n', ' \t\r\n']) {
    const text = 'book '.repeat(598) + 'reading' + suffix;
    const file = { path: 'guide.md', size: Buffer.byteLength(text), blob: 'a'.repeat(40) };
    const { records, passages } = extractDocument(file, text, model.budget);
    expect(records).toMatchObject([
      { start: 0, end: 1495, digest: sectionDigest('book '.repeat(299)) },
      { start: 1495, end: file.size, digest: sectionDigest('book '.repeat(299) + 'reading') },
    ]);
    expect(passages.join('')).toBe(text);
    for (const span of passages) expect(model.budget.countTokens(span)).toBeLessThanOrEqual(model.budget.maxTokens);
  }
}

async function handoff() {
  const ids = ['granite', 'bekko8', 'granite'];
  const cpu = await provision(ids.slice(0, 2));
  const first = await cpu.open(defaultRecipe, signal);
  const waiting = cpu.open(selectedRecipe('bekko8'), signal);
  const query = 'library';
  const original = await first.query(query, signal);
  await first.release();
  const next = await waiting;
  await expect(first.query(query, signal)).rejects.toThrow('MODEL_UNAVAILABLE');
  expect(await next.query(query, signal)).not.toEqual(original);
  await next.release();
  const last = await cpu.open(defaultRecipe, signal);
  expect(await last.query(query, signal)).toEqual(original);
  await last.release();
}

it('replays the qualified production adapter offline with the original measurements and gates', async () => {
  const id = process.env['SF_EVAL_RECIPE']!;
  if (id === 'handoff') return handoff();
  const cpu = await provision([id]);
  const pack = selectedRecipe(id);
  const start = performance.now();
  const passage = await cpu.open(pack, signal);
  const coldMs = performance.now() - start;
  const { classic, github, metrics } = await benchmark({ passage, query: passage.query });
  const shared = { coldMs, peakKiB: process.resourceUsage().maxRSS,
    assets: pack.files.reduce((n, file) => n + file.bytes, pack.notice.bytes) };
  if (pack === defaultRecipe) await checkGranite(passage);
  await passage.release();
  await cpu.close();
  const failures = [...assess(metrics, frozenControl()),
    ...costsExceeded({ ...shared, ...classic }).map(key => `classic:${key}`),
    ...costsExceeded({ ...shared, ...github }).map(key => `github:${key}`)];
  const report = { id, dataset, recipe: pack.descriptor.inputRecipe, ...shared, classic, github, metrics, failures };
  await writeFile(join('evals/reports', `production-${id}.json`), JSON.stringify(report, null, 2) + '\n');
  expect(failures).toEqual([]);
});
