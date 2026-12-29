import { promises as fs } from 'node:fs';
import { basename } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { closeLocalModel, openLocalModel } from './embeddings.js';

const signal = new AbortController().signal;
const batch = ['library', 'Quand faut-il rendre les livres empruntés à la bibliothèque ?', '地震发生时躲在坚固的桌子下面。'];

afterAll(closeLocalModel);

it('rejects damaged or swapped assets even at identical dimensions', async () => {
  using network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  const read = fs.readFile.bind(fs);
  for (const name of ['config.json', 'tokenizer_config.json', 'special_tokens_map.json',
    'tokenizer.json', 'model_quint8_avx2.onnx', 'LICENSE.txt', 'assets.json']) {
    using damaged = vi.spyOn(fs, 'readFile');
    damaged.mockImplementation(async (file) => {
      const bytes = await read(file);
      if (basename(String(file)) === name) bytes[0] = bytes[0]! ^ 1;
      return bytes;
    });
    await expect(openLocalModel()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  }
  using missing = vi.spyOn(fs, 'lstat');
  missing.mockRejectedValueOnce(new Error('missing'));
  await expect(openLocalModel()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  expect(network.mock.calls.length).toBe(0);
});

it('refuses unexpected directory entries and non-files before starting the runtime', async () => {
  using listing = vi.spyOn(fs, 'readdir');
  listing.mockResolvedValueOnce([]);
  await expect(openLocalModel()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  const directory = await fs.lstat(import.meta.dirname);
  using stat = vi.spyOn(fs, 'lstat');
  stat.mockResolvedValueOnce(directory).mockResolvedValueOnce(directory).mockResolvedValueOnce(directory);
  await expect(openLocalModel()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
});

it('shares a cold CPU session and reproduces masked, normalized CLS on a padded batch offline', async () => {
  using network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  const [model, second] = await Promise.all([openLocalModel(), openLocalModel()]);
  expect(second === model).toBe(true);
  const vectors = await model.embed(batch, signal);
  expect(vectors.length).toBe(3);
  for (const vector of vectors) {
    expect(vector.length).toBe(384);
    expect(vector.every(Number.isFinite)).toBe(true);
    expect(Math.hypot(...vector)).toBeCloseTo(1, 5);
  }
  // Independent CPU graph reference: right-padded attention lengths 3, 15, 16,
  // cosine of raw last_hidden_state[:, 0, :]. Masked mean would give .654, .460, .560.
  for (const [i, j, expected] of [[0, 1, .793], [0, 2, .638], [1, 2, .698]] as const) {
    expect(Math.abs(model.similarity(vectors[i]!, vectors[j]!) - expected)).toBeLessThan(.035);
  }
  const warm = await openLocalModel();
  const query = await warm.query(batch[1]!, signal);
  const [passage] = await model.embed([batch[1]!], signal);
  expect(query.every((value, i) => value === passage![i])).toBe(true);
  expect(network.mock.calls.length).toBe(0);
});

it('counts special tokens and rejects overflowing queries and passages instead of truncating', async () => {
  const model = await openLocalModel();
  const full = ' a'.repeat(510);
  const overflow = `${full} a`;
  expect(model.countPassageTokens(full)).toBe(model.maxPassageTokens);
  expect(model.countPassageTokens(overflow)).toBe(513);
  expect((await model.query(full, signal)).length).toBe(384);
  await expect(model.query(overflow, signal)).rejects.toThrow('LIMIT_EXCEEDED');
  await expect(model.embed(['short', overflow], signal)).rejects.toThrow('LIMIT_EXCEEDED');
  await expect(model.embed(Array<string>(65).fill('word'), signal)).rejects.toThrow('LIMIT_EXCEEDED');
  expect((await model.embed([], signal)).length).toBe(0);
});

it('keeps quantization local to each file and its 16-input batches, even with a concurrent query', async () => {
  const model = await openLocalModel();
  const texts = Array.from({ length: 64 }, (_, i) => `${batch[i % batch.length]} ${i}`);
  const [all, answer] = await Promise.all([model.embed(texts, signal), model.query('library', signal)]);
  expect(all.length).toBe(64);
  for (let start = 0; start < texts.length; start += 16) {
    const group = await model.embed(texts.slice(start, start + 16), signal);
    expect(group.every((v, i) => v.every((x, j) => x === all[start + i]![j]))).toBe(true);
  }
  const single = await model.query('library', signal);
  expect(answer.every((x, j) => x === single[j])).toBe(true);
});

it('cancels a queued query and discards a native result on abort, without poisoning the session', async () => {
  const model = await openLocalModel();
  await expect(model.embed([], AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  const active = new AbortController();
  const queued = new AbortController();
  let done = false;
  const work = model.embed(batch, active.signal).finally(() => { done = true; });
  const waiting = model.query('library', queued.signal);
  await Promise.resolve();
  queued.abort();
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  expect(done).toBe(false);
  active.abort();
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  expect((await model.query('library', signal)).length).toBe(384);
});

it('drains pending work before disposal and does not reuse a closed encoder', async () => {
  const model = await openLocalModel();
  const pending = model.query('library', signal);
  await Promise.all([closeLocalModel(), closeLocalModel()]);
  expect((await pending).length).toBe(384);
  await expect(model.query('library', signal)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
});

it('refuses a different inference runtime even with the correct weights', async () => {
  await closeLocalModel();
  vi.doMock('@huggingface/transformers', async original => {
    const actual = await original<{ env: { version: string } }>();
    return { ...actual, env: { ...actual.env, backends: { onnx: { versions: { node: 'other' } } } } };
  });
  try {
    await expect(openLocalModel()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  } finally {
    vi.doUnmock('@huggingface/transformers');
  }
});

it('rejects invalid native results and never propagates native or tokenizer diagnostic text', async () => {
  const diagnostic = new Error('synthetic diagnostic');
  const tokenize = vi.fn(() => [0, 1]);
  const infer = vi.fn();
  vi.doMock('@huggingface/transformers', async original => ({
    ...await original<object>(),
    pipeline: () => Object.assign(infer, {
      tokenizer: { encode: tokenize }, dispose: () => Promise.reject(diagnostic),
    }),
  }));
  try {
    const model = await openLocalModel();
    for (const output of [
      { dims: [384, 1], data: new Float32Array(384) },
      { dims: [1, 384], data: new Float32Array(384) },
      { dims: [1, 384], data: new Float32Array(384).fill(NaN) },
      { dims: [1, 384], data: new Uint8Array(384) },
    ]) {
      infer.mockResolvedValueOnce(output);
      await expect(model.query('library', signal)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    }
    infer.mockRejectedValueOnce(diagnostic);
    await expect(model.query('library', signal)).rejects.toThrow('MODEL_UNAVAILABLE');
    tokenize.mockImplementationOnce(() => { throw diagnostic; });
    expect(() => model.countPassageTokens('library')).toThrow('MODEL_UNAVAILABLE');
    await expect(closeLocalModel()).rejects.toThrow('MODEL_UNAVAILABLE');
  } finally {
    vi.doUnmock('@huggingface/transformers');
  }
});
