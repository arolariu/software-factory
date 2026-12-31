import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { languagePacks } from '../../src/server/slices/repository-information/catalog.js';
import { evaluationFixture } from '../../src/server/slices/repository-information/evaluation.test-helper.js';
import { selectedRecipe } from '../../src/server/slices/repository-information/model-catalog.js';
import { localEmbedding, packStore } from '../../src/server/slices/repository-information/module.js';
import { prepareCorpus } from '../../src/server/slices/repository-information/retrieval.js';
import { grantBytes } from '../../src/server/slices/repository-information/selection.js';
import { validateSnapshot } from '../../src/server/slices/repository-information/snapshot.js';
import { seedFixture } from '../../src/server/slices/repository-information/syntax.test-helper.js';
import type { InformationDeps } from '../../src/server/slices/repository-information/types.js';
import { fingerprint, recipeFor, runtime } from '../experiments/embedding.js';
import { originals } from '../experiments/originals.js';
import { freezeRanking, rankingDataset, revisions } from '../experiments/ranking.js';
import { gate, summarize } from '../scorers/ranking.js';
import { answerRank, macro, metrics, type Answer } from '../scorers/spans.js';
import { archive } from './archive.js';
import { inspect, measure, timings, type Observation } from './search.js';

const id = process.env['SF_EVAL_RECIPE']!;
const families = freezeRanking();
const { original, ranked } = originals();
const rows: Observation[] = [];
const costs: (ReturnType<typeof timings> & { publishMs: number; retainedBytes: number })[] = [];
const historical: Record<string, number[][]> = { english: [], multilingual: [] };
const signal = AbortSignal.timeout(1_800_000);
let embedding: InformationDeps['embedding'];
let store: ReturnType<typeof packStore>;
let dispose: (() => void) | undefined;
let coldMs: number;
let model: string;

beforeAll(async () => {
  const recipe = recipeFor(id);
  mkdirSync('evals/reports', { recursive: true });
  rmSync(join('evals/reports', `ranking-${id}.json`), { force: true });
  if (id === 'bge') {
    const control = await archive(revisions[212]);
    embedding = control.embedding;
    dispose = control.dispose;
  } else {
    const directory = process.env['SF_EVAL_MODELS'];
    if (!directory) throw new Error('Set SF_EVAL_MODELS to the prepared offline model directory');
    const pack = selectedRecipe(id);
    if (pack.descriptor.inputRecipe !== fingerprint({ runtime, recipe })) throw new Error('Mismatched production recipe');
    const root = mkdtempSync(resolve('evals/reports/packs-'));
    dispose = () => rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    await seedFixture(root, languagePacks);
    store = packStore(root, () => { throw new Error('No network in evaluation'); });
    await store.seed([pack], resolve(directory, id), signal);
    expect((await store.plan([pack])).missingBytes).toBe(0);
    embedding = localEmbedding(store, () => id);
  }
  const chosen = embedding.forConnection?.('evaluation') ?? embedding;
  model = chosen.descriptor.inputRecipe;
  const start = performance.now();
  const lease = await chosen.open(signal);
  coldMs = performance.now() - start;
  await lease.release?.();
}, 180_000);

async function indexed(files: Record<string, string>) {
  const fixture = await evaluationFixture(new Map(Object.entries(files)));
  fixture.deps.embedding = embedding;
  if (store) fixture.deps.packs = store;
  const start = performance.now();
  expect((await fixture.index()).state).toBe('current');
  const publishMs = performance.now() - start;
  const { manifest, files: records } = validateSnapshot(fixture.state.tree);
  const descriptor = manifest.indexMetadata.embedding;
  if (descriptor.inputRecipe !== model) throw new Error('Unexpected indexed recipe');
  return { ...fixture, records, publishMs, dimensions: descriptor.dimensions };
}

for (const [n, repo] of families.entries()) {
  it(`verifies indexed, ordered and resolved evidence for repository ${n + 1}`, async () => {
    const { service, owner, connectionId, state, records, dimensions, publishMs } = await indexed(repo.files);
    try {
      const index = inspect(repo, records);
      const adapter = { service, owner, id: connectionId, commit: state.source };
      const run = await measure(repo, index, adapter, id);
      const repeated = await measure(repo, index, adapter, id);
      expect(fingerprint(repeated.rows)).toBe(fingerprint(run.rows));
      expect(state.writes).toBe(1);
      rows.push(...run.rows);
      const corpus = prepareCorpus(records, dimensions);
      try {
        costs.push({ ...timings(state.tree, run), publishMs, retainedBytes: corpus.bytes + grantBytes });
      } finally {
        corpus.close();
      }
    } finally {
      service.stop();
    }
  });
}

// The old answer labels are regression diagnostics only. Never use v4 ranks
// for acceptance or infer a match from the current extractor's output.
for (const suite of ['english', 'multilingual']) {
  const repositories: { files: Record<string, string>; cases: { query: string; gold: Answer }[] }[] =
    JSON.parse(readFileSync(new URL(`../datasets/historical/v4/inputs/${suite}.test.json`, import.meta.url), 'utf8'));
  for (const [n, repo] of repositories.entries()) {
    it(`reports historical v4 ${suite} repository ${n + 1}`, async () => {
      const { service, owner, connectionId, state, records } = await indexed(repo.files);
      try {
        const ranks = [];
        for (const { query, gold } of repo.cases) {
          const result = await service.search(owner, connectionId, { text: query }, signal);
          if (result.reason && !['NO_MATCH', 'BELOW_THRESHOLD'].includes(result.reason)) throw new Error('Historical search failed');
          const resolved = [];
          for (const hit of result.hits) {
            const item = await service.resolve(owner, connectionId, { snapshot: result.snapshot!, id: hit.id }, signal);
            const file = records.find(entry => entry.file.path === hit.path);
            const record = file?.records.find(row => row.id === hit.id);
            if (!record || item.snapshot !== result.snapshot || item.commit !== state.source || item.blob !== file?.file.blob ||
                item.id !== hit.id || item.path !== hit.path || item.kind !== hit.kind || item.start !== hit.start || item.end !== hit.end ||
                item.text !== (record.kind === 'section' ? Buffer.from(repo.files[item.path]!).toString('utf8', item.start, item.end) :
                  record.signature)) throw new Error('Unverified historical selection');
            resolved.push(item);
          }
          ranks.push(answerRank(resolved, gold));
        }
        historical[suite]!.push(ranks);
      } finally {
        service.stop();
      }
    });
  }
}

afterAll(async () => {
  try {
    if (costs.length !== families.length) return;
    if (historical['english']!.length !== 3 || historical['multilingual']!.length !== 6) {
      throw new Error('Incomplete historical diagnostics');
    }
    const current = summarize(rows);
    const comparison = gate(id, current, original, ranked);
    const assets = Object.values(recipeFor(id).files).reduce((sum, file) => sum + file.bytes, 0);
    const v4 = Object.fromEntries(Object.entries(historical).map(([suite, ranks]) => [suite,
      { queries: ranks.flat().length, ...metrics(ranks.flat()), macro: macro(ranks) }]));
    const report = { id, dataset: rankingDataset, model, observations: fingerprint(rows), current, comparison, v4,
      originals: { 212: original, 213: ranked },
      assets, coldMs, peakKiB: process.resourceUsage().maxRSS, costs };
    writeFileSync(join('evals/reports', `ranking-${id}.json`), JSON.stringify(report, null, 2) + '\n');
    expect(comparison.failures).toEqual([]);
  } finally {
    try { await embedding?.close?.(); }
    finally { dispose?.(); }
  }
});
