import { expect, it } from 'vitest';
import { pairedRepositories } from '../../core/composition/repository-parity.test-helper.js';
import { embeddingControls, embeddingInputs, overlap } from './evaluation.test-helper.js';
import { cpuFixture } from './encoder.test-helper.js';

it('publishes identical budgeted ONNX records for the independent zero-overlap controls on both connectors', async () => {
  const { files, queries } = embeddingControls();
  const long = ' a'.repeat(510) + '🚀测量';
  files.set('n.md', long);
  const localEmbedding = await cpuFixture();
  const pair = await pairedRepositories(files, localEmbedding);
  const signal = new AbortController().signal;
  const published = [];
  for (const adapter of [pair.classic, pair.github]) {
    const { records } = await adapter.index();
    const model = await localEmbedding.open(signal);
    expect(model.budget.countTokens(long)).toBeGreaterThan(model.budget.maxTokens);
    published.push(records);
    const extra = records.find(({ file }) => file.path === 'n.md')!;
    expect(extra.records.length).toBeGreaterThan(1);
    const spans = extra.records.map(({ start, end }) => Buffer.from(long).toString('utf8', start, end));
    expect(spans.join('')).toBe(long);
    for (const span of spans) expect(model.budget.countTokens(span)).toBeLessThanOrEqual(model.budget.maxTokens);
    const inputs = embeddingInputs(records.filter(({ file }) => file.path !== 'n.md'));
    expect(inputs.some(input => input.path === 'README.md')).toBe(false);
    expect(inputs.some(input => input.kind === 'declaration')).toBe(true);
    expect(inputs.length).toBeGreaterThan(8);
    for (const [target, query] of queries) {
      const lexicalOverlap = overlap(query, inputs.find(input => input.path === target)!.terms);
      expect(lexicalOverlap).toBe(0);
      const passage = inputs.find(input => input.path === target)!;
      const [expected] = await model.encode([files.get(target)!], signal);
      expect(passage.vector).toEqual(expected);
    }
    await model.release();
  }
  expect(published[0]).toEqual(published[1]);
});
