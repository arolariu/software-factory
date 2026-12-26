import { expect, it, vi } from 'vitest';
import { openLocalModel } from './embeddings.js';

it('embeds documents and queries offline and matches a paraphrase over an unrelated term', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  try {
    const model = await openLocalModel();
    const [query, similar, other] = await model.embed([
      'stop a running task', 'cancel ongoing work', 'blueberry pie recipe',
    ], new AbortController().signal);
    expect(query).toHaveLength(384);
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
