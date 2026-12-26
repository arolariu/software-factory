import { expect, it, vi } from 'vitest';
import { openLocalModel } from './embeddings.js';

it('preserves file-local batches, rejects overflow and cancels in-flight inference', async () => {
  const local = await openLocalModel();
  const texts = Array.from({ length: 17 }, (_, i) => `document section ${i}`);
  const controller = new AbortController();
  expect(local.countTokens('word '.repeat(600))).toBe(602);
  await expect(local.embed(Array<string>(65).fill('section'), controller.signal)).rejects.toThrow('LIMIT_EXCEEDED');
  const expected = await local.embed(texts, controller.signal);
  expect(await local.embed(texts.slice(0, 16), controller.signal)).toEqual(expected.slice(0, 16));
  expect(await local.embed(texts.slice(16), controller.signal)).toEqual(expected.slice(16));
  const work = local.embed(texts, controller.signal);
  controller.abort();
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
}, 30_000);

it('embeds documents and queries offline and matches a paraphrase over an unrelated term', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  try {
    const model = await openLocalModel();
    const query = await model.query('stop a running task', new AbortController().signal);
    const [passage, similar, other] = await model.embed([
      'stop a running task', 'cancel ongoing work', 'blueberry pie recipe',
    ], new AbortController().signal);
    expect(query).toHaveLength(384);
    expect(query).not.toEqual(passage);
    expect(query!.every(Number.isFinite)).toBe(true);
    const dot = (vector: Float32Array) => vector.reduce((sum, value, i) => sum + value * query![i]!, 0);
    expect(dot(similar!)).toBeGreaterThan(dot(other!));
    expect(network).not.toHaveBeenCalled();
    await expect(model.embed(['stop'], AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    network.mockRestore();
  }
});

it('refuses missing and corrupt assets instead of switching providers', async () => {
  for (const asset of ['missing', 'corrupt']) {
    await expect(openLocalModel(async () => {
      if (asset === 'missing') throw new Error('missing');
      return Buffer.from('not the packaged encoder');
    })).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  }
});
