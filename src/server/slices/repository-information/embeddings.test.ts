import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { MessageChannel, Worker } from 'node:worker_threads';
import { afterAll, expect, it, vi } from 'vitest';
import { extractDocument, sectionDigest } from './documents.js';
import { serveEncoder } from './embedding-runtime.js';
import { closeLocalModel, openLocalModel } from './embeddings.js';
import { invalidTokenBatch } from './encoder.test-helper.js';
import { localEmbedding } from './module.js';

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

it('rejects a replaced native binding or CPU library before loading Transformers', async () => {
  const read = fs.readFile.bind(fs);
  for (const name of ['onnxruntime_binding.node', process.platform === 'win32' ? 'onnxruntime.dll' :
    process.platform === 'darwin' ? 'libonnxruntime.1.dylib' : 'libonnxruntime.so.1']) {
    using changed = vi.spyOn(fs, 'readFile');
    changed.mockImplementation(async file => {
      const bytes = await read(file);
      if (basename(String(file)) === name) bytes[42] = bytes[42]! ^ 1;
      return bytes;
    });
    await expect(openLocalModel()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  }
});

it('verifies the CPU inventory of every target in the locked npm package, and rejects unknown targets', async () => {
  const { verifyNative } = await import('./native-runtime.js');
  const root = join(process.cwd(), 'node_modules/onnxruntime-node/bin/napi-v6');
  for (const platform of ['linux', 'win32', 'darwin']) {
    for (const arch of platform === 'darwin' ? ['arm64'] : ['arm64', 'x64']) {
      await verifyNative(join(root, platform, arch));
    }
  }
  await expect(verifyNative(join(root, 'darwin/x64'))).rejects.toThrow('Unsupported');
});

it('rejects partially pruned providers, unexpected sidecars and truncated CPU bindings', async () => {
  const { verifyNative } = await import('./native-runtime.js');
  await using temp = await fs.mkdtempDisposable(join(tmpdir(), 'sf-native-'));
  const folder = join(await fs.realpath(temp.path), 'win32', 'x64');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(join(folder, 'DirectML.dll'), '');
  await expect(verifyNative(folder)).rejects.toThrow('Invalid native inventory');
  await fs.writeFile(join(folder, 'dxil.dll'), '');
  await fs.writeFile(join(folder, 'unexpected.dll'), '');
  await expect(verifyNative(folder)).rejects.toThrow('Invalid native inventory');
  await fs.rename(join(folder, 'unexpected.dll'), join(folder, 'dxcompiler.dll'));
  await fs.writeFile(join(folder, 'onnxruntime_binding.node'), '');
  await expect(verifyNative(folder)).rejects.toThrow('Invalid native file');
});

it('requires both loaded CPU files from the verified folder, ignoring unrelated libraries', async () => {
  const { verifyLoadedNative } = await import('./native-runtime.js');
  const folder = await fs.realpath(join(process.cwd(), 'node_modules/onnxruntime-node/bin/napi-v6', process.platform, process.arch));
  const binding = join(folder, 'onnxruntime_binding.node');
  const library = join(folder, process.platform === 'win32' ? 'onnxruntime.dll' :
    process.platform === 'darwin' ? 'libonnxruntime.1.dylib' : 'libonnxruntime.so.1');
  using report = vi.spyOn(process.report, 'getReport');
  report.mockReturnValue({ sharedObjects: [process.execPath, binding] });
  await expect(verifyLoadedNative(folder)).rejects.toThrow('Missing native library');
  report.mockReturnValue({ sharedObjects: [process.execPath, binding, library] });
  await verifyLoadedNative(folder);
  await expect(verifyLoadedNative(join(folder, 'other'))).rejects.toThrow('Unexpected native library');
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

it('loads the native encoder and infers without fetching from inside its own worker', async () => {
  await closeLocalModel();
  const guard = `
    import { parentPort } from 'node:worker_threads';
    globalThis.fetch = async () => {
      parentPort.postMessage('unexpected fetch');
      throw new Error('offline');
    };
  `;
  const loader = new URL('../../../../scripts/ts-loader.mjs', import.meta.url);
  const worker = new Worker(new URL('./inference-worker.ts', import.meta.url), {
    env: {}, execArgv: ['--import', loader.href, '--import', `data:text/javascript,${encodeURIComponent(guard)}`],
  });
  try {
    expect(await once(worker, 'message')).toEqual([true]);
    worker.postMessage({ input_ids: [[179934, 179938]], attention_mask: [[1, 1]] });
    const [result] = await once(worker, 'message');
    expect(result?.dims).toEqual([1, 384]);
    worker.postMessage('dispose');
    expect(await once(worker, 'message')).toEqual([true]);
  } finally {
    await worker.terminate();
  }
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

it('keeps Granite passage boundaries and copy digests stable across trailing whitespace', async () => {
  const { budget } = await localEmbedding.open(signal);
  const content = 'book '.repeat(598) + 'reading';
  for (const suffix of ['', '\n', ' \t\r\n']) {
    const text = content + suffix;
    const file = { path: 'guide.md', size: Buffer.byteLength(text), blob: 'a'.repeat(40) };
    const { records, passages } = extractDocument(file, text, budget);
    expect(records).toMatchObject([
      { start: 0, end: 1495, digest: sectionDigest('book '.repeat(299)) },
      { start: 1495, end: file.size, digest: sectionDigest('book '.repeat(299) + 'reading') },
    ]);
    expect(passages.join('')).toBe(text);
    for (const span of passages) expect(budget.countTokens(span)).toBeLessThanOrEqual(budget.maxTokens);
  }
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

it('cancels a queued encoder open before inference drains and never starts the cancelled session', async () => {
  const model = await openLocalModel();
  const queued = new AbortController();
  using dispatch = vi.spyOn(Worker.prototype, 'postMessage');
  let done = false;
  const active = model.query('library', signal).finally(() => { done = true; });
  const closing = closeLocalModel();
  const waiting = localEmbedding.open(queued.signal);
  queued.abort();
  await expect(waiting).rejects.toBe(queued.signal.reason);
  expect(done).toBe(false);
  await expect(openLocalModel(queued.signal)).rejects.toBe(queued.signal.reason);
  expect((await active).length).toBe(384);
  await closing;
  await closeLocalModel();
  expect(dispatch.mock.calls.filter(([request]) => request === 'dispose')).toHaveLength(1);
});

it('services a real deadline during a full native batch and discards its result', async () => {
  const model = await openLocalModel();
  const full = Array<string>(16).fill(' a'.repeat(510));
  using dispatch = vi.spyOn(Worker.prototype, 'postMessage');
  const deadline = AbortSignal.timeout(100);
  let fired: number | undefined;
  deadline.addEventListener('abort', () => { fired = performance.now(); }, { once: true });
  const outcome = await model.embed([...full, 'tail'], deadline).then(() => 'success', (error: unknown) => error);
  const drained = performance.now();
  expect(outcome).toBe(deadline.reason);
  expect(drained - fired!).toBeGreaterThan(100);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect((await model.query('library', signal)).length).toBe(384);
});

it('drains pending work before disposal and does not reuse a closed encoder', async () => {
  const model = await openLocalModel();
  const pending = model.query('library', signal);
  await Promise.all([closeLocalModel(), closeLocalModel()]);
  expect((await pending).length).toBe(384);
  await expect(model.query('library', signal)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
});

it('keeps Node alive for active inference but not for an idle encoder', () => {
  const result = spawnSync(process.execPath, ['--import', './scripts/ts-loader.mjs', '--input-type=module', '-e', `
    import { openLocalModel } from './src/server/slices/repository-information/embeddings.ts';
    const model = await openLocalModel();
    const answer = await model.query('library', new AbortController().signal);
    process.stdout.write(String(answer.length));
  `], { env: {}, encoding: 'utf8', timeout: 20_000 });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('384');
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

it('reaches the native Gather kernel with the failure fixture without logging diagnostics', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { AutoModel, Tensor, env, LogLevel } from '@huggingface/transformers';
    import { graph, modelDirectory } from './src/server/slices/repository-information/model-assets.ts';
    env.logLevel = LogLevel.NONE;
    env.allowRemoteModels = env.useFSCache = false;
    const model = await AutoModel.from_pretrained(modelDirectory, {
      model_file_name: graph, device: 'cpu', local_files_only: true,
      session_options: { intraOpNumThreads: 2, interOpNumThreads: 1, executionProviders: ['cpu'] },
    });
    const feeds = Object.fromEntries(Object.entries(${JSON.stringify(invalidTokenBatch)}).map(([key, rows]) =>
      [key, new Tensor('int64', BigInt64Array.from(rows.flat(), BigInt), [rows.length, rows[0].length])]));
    try {
      await model(feeds);
      process.exitCode = 1;
    } catch (error) {
      if (!/Gather.*indices.*out of data bounds/s.test(error.message)) process.exitCode = 2;
    } finally {
      await model.dispose();
    }
  `], { env: {}, timeout: 20_000 });
  expect(result.status).toBe(0);
  expect(result.stdout.length + result.stderr.length).toBe(0);
});

it('recovers after worker exit during loading or inference', async () => {
  await closeLocalModel();
  process.once('worker', worker => { void worker.terminate(); });
  await expect(openLocalModel()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  const model = await openLocalModel();
  const send = Worker.prototype.postMessage;
  using dispatch = vi.spyOn(Worker.prototype, 'postMessage');
  dispatch.mockImplementationOnce(function(this: Worker) { void this.terminate(); });
  await expect(model.query('library', signal)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  const fresh = await openLocalModel();
  expect((await fresh.query('library', signal)).length).toBe(384);
  expect(() => model.countPassageTokens('library')).toThrow('MODEL_UNAVAILABLE');
  dispatch.mockImplementationOnce(function(this: Worker) { send.call(this, invalidTokenBatch); });
  await expect(fresh.query('library', signal)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  expect(() => fresh.countPassageTokens('library')).toThrow('MODEL_UNAVAILABLE');
});

it('sends only normalized CLS or a fixed failure marker over the encoder port', async () => {
  await closeLocalModel();
  const diagnostic = new Error('synthetic diagnostic');
  const infer = Object.assign(vi.fn(), { dispose: vi.fn() });
  const load = vi.fn().mockResolvedValue(infer);
  vi.doMock('@huggingface/transformers', async original => {
    const library = await original<{ Tensor: new (type: string, data: Float32Array, dims: number[]) => unknown }>();
    const hidden = new library.Tensor('float32', new Float32Array([3, 4, 4, 3]), [1, 2, 2]);
    infer.mockResolvedValue({ last_hidden_state: hidden });
    return { ...library, AutoModel: { from_pretrained: load } };
  });
  try {
    for (const fault of ['load', 'infer', 'dispose', 'none']) {
      if (fault === 'load') load.mockRejectedValueOnce(diagnostic);
      if (fault === 'infer') infer.mockRejectedValueOnce(diagnostic);
      if (fault === 'dispose') infer.dispose.mockRejectedValueOnce(diagnostic);
      const { port1, port2 } = new MessageChannel();
      const serving = serveEncoder(port2);
      try {
        expect(await once(port1, 'message')).toEqual([fault === 'load' ? null : true]);
        if (fault === 'load') continue;
        port1.postMessage({ input_ids: [[1, 2]], attention_mask: [[1, 1]] });
        const [reply] = await once(port1, 'message');
        if (fault === 'infer') {
          expect(reply).toBeNull();
          continue;
        }
        expect(reply).toEqual({ data: new Float32Array([.6, .8]), dims: [1, 2] });
        port1.postMessage('dispose');
        expect(await once(port1, 'message')).toEqual([fault === 'dispose' ? null : true]);
      } finally {
        port1.close();
        await serving;
      }
    }
  } finally {
    vi.doUnmock('@huggingface/transformers');
  }
});

it('rejects invalid native results and never propagates native or tokenizer diagnostic text', async () => {
  await closeLocalModel();
  const diagnostic = new Error('synthetic diagnostic');
  const tokenize = vi.fn(() => [0, 1]);
  const padded = vi.fn(() => ({ input_ids: [[0, 1]], attention_mask: [[1, 1]] }));
  vi.doMock('@huggingface/transformers', async original => ({
    ...await original<object>(),
    AutoTokenizer: { from_pretrained: () => Object.assign(padded, { encode: tokenize }) },
  }));
  try {
    const model = await openLocalModel();
    using dispatch = vi.spyOn(Worker.prototype, 'postMessage');
    for (const output of [
      true,
      { data: new Float32Array(384) },
      { dims: [384, 1], data: new Float32Array(384) },
      { dims: [1, 384], data: new Float32Array(384) },
      { dims: [1, 384], data: new Float32Array(384).fill(NaN) },
      { dims: [1, 384], data: new Uint8Array(384) },
    ]) {
      dispatch.mockImplementationOnce(function(this: Worker) {
        queueMicrotask(() => this.emit('message', output));
      });
      await expect(model.query('library', signal)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    }
    tokenize.mockImplementationOnce(() => { throw diagnostic; });
    expect(() => model.countPassageTokens('library')).toThrow('MODEL_UNAVAILABLE');
    padded.mockImplementationOnce(() => { throw diagnostic; });
    await expect(model.query('library', signal)).rejects.toThrow('MODEL_UNAVAILABLE');
    dispatch.mockImplementationOnce(function(this: Worker) {
      queueMicrotask(() => this.emit('error', diagnostic));
    });
    await expect(closeLocalModel()).rejects.toThrow('MODEL_UNAVAILABLE');
  } finally {
    vi.doUnmock('@huggingface/transformers');
  }
});
