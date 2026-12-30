import { once } from 'node:events';
import { isFloat32Array } from 'node:util/types';
import { Worker } from 'node:worker_threads';
import pLimit from 'p-limit';
import { loadTokenizer, transformers } from './embedding-runtime.js';
import { assetDigest, assets, graph, modelDirectory, verifyModelAssets } from './model-assets.js';
import { runtime } from './native-runtime.js';
import type { EmbeddingBatch, EmbeddingModel } from './types.js';

const maxPassageTokens = 512;
const batchSize = 16;
export const descriptor = Object.freeze({
  modelId: assets.model,
  modelRevision: assets.revision,
  tokenizerVersion: `transformers.js@${transformers}:${assets.files['tokenizer.json'].sha256}`,
  dimensions: 384,
  inputRecipe: `no-prefix:query-single:passage-file-batch${batchSize}:specials-included:max${maxPassageTokens}`,
  pooling: 'cls',
  normalization: 'l2',
  quantization: `${graph}:onnxruntime-node@${runtime}:cpu`,
  assetDigest,
});

function unavailable() {
  return Object.assign(new Error('MODEL_UNAVAILABLE'), { code: 'MODEL_UNAVAILABLE' });
}

// ONNX Runtime Node wraps a blocking native call in setImmediate. Only the worker runs it.
async function startWorker() {
  const { entry, execArgv } = import.meta.url.endsWith('.ts')
    ? { entry: './inference-worker.ts', execArgv: ['--import', new URL('../../../../scripts/ts-loader.mjs', import.meta.url).href] }
    : { entry: './inference-worker.js', execArgv: [] };
  const worker = new Worker(new URL(entry, import.meta.url), {
    env: {}, execArgv,
    // Don't forward diagnostics or read the streams: reading refs a second port even when idle.
    stdout: true, stderr: true,
  });
  const stopped = new AbortController();
  const stop = () => {
    stopped.abort();
    if (session?.worker === worker) session = undefined;
  };
  worker.on('error', stop).on('exit', stop).on('messageerror', stop);

  // The shared lane permits just one outstanding reply, including startup and disposal.
  async function exchange(request?: EmbeddingBatch | 'dispose') {
    worker.ref();
    const timeout = setTimeout(stop, 120_000);
    try {
      if (request) worker.postMessage(request);
      const [reply] = await once(worker, 'message', { signal: stopped.signal }) as [true | null | { data: unknown; dims: number[] }];
      if (!reply) throw unavailable();
      return reply;
    } catch {
      stop();
      await worker.terminate();
      throw unavailable();
    } finally {
      clearTimeout(timeout);
      worker.unref();
    }
  }
  await exchange();
  async function dispose() {
    await exchange('dispose');
    await worker.terminate();
  }
  return { worker, exchange, dispose };
}

async function load() {
  await verifyModelAssets(modelDirectory);
  const tokenizer = await loadTokenizer();
  const { worker, exchange, dispose } = await startWorker();
  return { model: createModel(tokenizer, exchange), worker, dispose };
}

type Exchange = Awaited<ReturnType<typeof startWorker>>['exchange'];

async function encode(exchange: Exchange, batch: EmbeddingBatch, signal: AbortSignal) {
  signal.throwIfAborted();
  const reply = await exchange(batch);
  signal.throwIfAborted();
  if (reply === true) throw unavailable();
  const { data, dims } = reply;
  const width = descriptor.dimensions;
  if (!Array.isArray(dims) || dims.length !== 2 || dims[0] !== batch.input_ids.length || dims[1] !== width ||
      !isFloat32Array(data) || data.length !== width * batch.input_ids.length) throw unavailable();
  return batch.input_ids.map((_, i) => {
    const vector = data.slice(i * width, (i + 1) * width);
    if (!vector.every(Number.isFinite) || Math.abs(Math.hypot(...vector) - 1) > 1e-5) throw unavailable();
    return vector;
  });
}

// Opening, inference and disposal share a lane. Shutdown cannot release a running native session.
const run = pLimit(1);
let session: Awaited<ReturnType<typeof load>> | undefined;

// Reject immediately while queued. Once started, keep the lane until the native call settles.
async function enqueue<T>(signal: AbortSignal | undefined, task: () => Promise<T>) {
  if (!signal) return run(task);
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const work = run(() => {
    signal.removeEventListener('abort', abort);
    signal.throwIfAborted();
    return task();
  });
  return Promise.race([work, cancelled.promise]);
}

function createModel({ tokenizer, similarity }: Awaited<ReturnType<typeof loadTokenizer>>, exchange: Exchange): EmbeddingModel {
  function countPassageTokens(text: string) {
    if (session?.model !== model) throw unavailable();
    try {
      return tokenizer.encode(text).length;
    } catch {
      throw unavailable();
    }
  }
  function tokenize(inputs: readonly string[]) {
    if (session?.model !== model) throw unavailable();
    const batches: EmbeddingBatch[] = [];
    for (let i = 0; i < inputs.length; i += batchSize) {
      let batch: EmbeddingBatch;
      try {
        batch = tokenizer(inputs.slice(i, i + batchSize), { padding: true, truncation: false, return_tensor: false });
      } catch {
        throw unavailable();
      }
      if (batch.input_ids.some(row => row.length > maxPassageTokens)) throw new Error('LIMIT_EXCEEDED');
      batches.push({ input_ids: batch.input_ids, attention_mask: batch.attention_mask });
    }
    return batches;
  }
  async function embed(texts: readonly string[], signal: AbortSignal) {
    signal.throwIfAborted();
    if (texts.length > 64) throw new Error('LIMIT_EXCEEDED');
    const inputs = texts.slice();
    return enqueue(signal, async () => {
      const vectors: Float32Array[] = [];
      for (const batch of tokenize(inputs)) vectors.push(...await encode(exchange, batch, signal));
      return vectors;
    });
  }
  const model: EmbeddingModel = {
    descriptor, maxPassageTokens, countPassageTokens, embed, similarity,
    query: async (text, signal) => (await embed([text], signal))[0]!,
  };
  return model;
}

export function openLocalModel(signal?: AbortSignal): Promise<EmbeddingModel> {
  return enqueue(signal, async () => {
    session ??= await load().catch(() => { throw unavailable(); });
    signal?.throwIfAborted();
    return session.model;
  });
}

export function closeLocalModel(): Promise<void> {
  return run(async () => {
    const active = session;
    session = undefined;
    await active?.dispose().catch(() => { throw unavailable(); });
  });
}
