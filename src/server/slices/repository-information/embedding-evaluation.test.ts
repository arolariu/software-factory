import { afterAll, expect, it } from 'vitest';
import { pairedRepositories } from '../../core/composition/repository-parity.test-helper.js';
import { embeddingControls, embeddingInputs, overlap } from './evaluation.test-helper.js';
import { closeLocalModel, openLocalModel } from './embeddings.js';

afterAll(closeLocalModel);

it('recovers target passages without shared query terms', async () => {
  const { files, queries } = embeddingControls();
  const pair = await pairedRepositories(files);
  const model = await openLocalModel();
  const signal = new AbortController().signal;
  const rankings = [];
  for (const adapter of [pair.classic, pair.github]) {
    const { records } = await adapter.index();
    const inputs = embeddingInputs(records, files);
    expect(inputs.some(input => input.path === 'README.md')).toBe(false);
    expect(inputs.some(input => input.kind === 'declaration')).toBe(true);
    expect(inputs.length).toBeGreaterThan(8);
    const candidates = [];
    for (const { path, text } of inputs) {
      expect(model.countPassageTokens(text)).toBeLessThanOrEqual(512);
      const [vector] = await model.embed([text], signal);
      candidates.push({ path, vector: vector! });
    }
    const ranks = [];
    for (const [target, query] of queries) {
      const lexicalOverlap = overlap(query, inputs.find(input => input.path === target)!.terms);
      expect(lexicalOverlap).toBe(0);
      const question = await model.query(query, signal);
      const ranked = candidates.map(({ path, vector }) => ({ path, score: model.similarity(question, vector) }))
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
});
