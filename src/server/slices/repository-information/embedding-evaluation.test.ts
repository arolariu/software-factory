import { expect, it } from 'vitest';
import { pairedRepositories } from '../../core/composition/repository-parity.test-helper.js';
import { embeddingControls, embeddingInputs, overlap } from './evaluation.test-helper.js';
import { openLocalModel } from './embeddings.js';
import { localEmbedding } from './module.js';

it('recovers target passages without shared query terms', async () => {
  const { files, queries } = embeddingControls();
  const long = ' a'.repeat(510) + '🚀测量';
  files.set('n.md', long);
  const pair = await pairedRepositories(files, localEmbedding);
  const model = await openLocalModel();
  expect(model.countPassageTokens(long)).toBeGreaterThan(model.maxPassageTokens);
  const signal = new AbortController().signal;
  const rankings = [];
  const published = [];
  for (const adapter of [pair.classic, pair.github]) {
    const { records } = await adapter.index();
    published.push(records);
    const extra = records.find(({ file }) => file.path === 'n.md')!;
    expect(extra.records.length).toBeGreaterThan(1);
    const spans = extra.records.map(({ start, end }) => Buffer.from(long).toString('utf8', start, end));
    expect(spans.join('')).toBe(long);
    for (const span of spans) expect(model.countPassageTokens(span)).toBeLessThanOrEqual(model.maxPassageTokens);
    const inputs = embeddingInputs(records.filter(({ file }) => file.path !== 'n.md'));
    expect(inputs.some(input => input.path === 'README.md')).toBe(false);
    expect(inputs.some(input => input.kind === 'declaration')).toBe(true);
    expect(inputs.length).toBeGreaterThan(8);
    const ranks = [];
    for (const [target, query] of queries) {
      const lexicalOverlap = overlap(query, inputs.find(input => input.path === target)!.terms);
      expect(lexicalOverlap).toBe(0);
      const question = await model.query(query, signal);
      const ranked = inputs.map(({ path, vector }) => ({ path, score: model.similarity(question, vector) }))
        .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
      const answerRank = ranked.findIndex(candidate => candidate.path === target) + 1;
      expect(answerRank).toBeGreaterThan(0);
      expect(answerRank).toBeLessThanOrEqual(8);
      ranks.push(answerRank);
    }
    expect(ranks.filter(rank => rank <= 3).length).toBeGreaterThanOrEqual(5);
    expect(ranks.reduce((sum, rank) => sum + 1 / rank, 0) / ranks.length).toBeGreaterThanOrEqual(0.6);
    rankings.push(ranks);
  }
  expect(rankings[0]).toEqual(rankings[1]);
  expect(published[0]).toEqual(published[1]);
});
