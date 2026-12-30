import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { isFloat32Array } from 'node:util/types';
import { Worker } from 'node:worker_threads';
import pLimit from 'p-limit';
import { tokenizerVersion } from './model-catalog.js';
import type { packStore } from './packs.js';
import type { EmbeddingBatch, EmbeddingLease, EmbeddingRecipe } from './types.js';

function unavailable() {
  return Object.assign(new Error('MODEL_UNAVAILABLE'), { code: 'MODEL_UNAVAILABLE' });
}

function object(bytes: Buffer) {
  const value: unknown = JSON.parse(bytes.toString());
  if (!value || typeof value !== 'object') throw unavailable();
  return value;
}

async function loadTokenizer(files: Map<string, Buffer>) {
  const require = createRequire(import.meta.url);
  const folder = dirname(require.resolve('@huggingface/tokenizers'));
  const manifest = object(await readFile(join(folder, '../package.json')));
  if (!('version' in manifest) || manifest.version !== tokenizerVersion) throw unavailable();
  const { Tokenizer } = require('@huggingface/tokenizers') as {
    Tokenizer: new (tokenizer: object, config: object) => {
      encode(text: string, options: { add_special_tokens: true }): { ids: number[] };
    };
  };
  const tokenizer = new Tokenizer(object(files.get('tokenizer.json')!), object(files.get('tokenizer_config.json')!));
  return (text: string) => {
    try { return tokenizer.encode(text, { add_special_tokens: true }).ids; }
    catch { throw unavailable(); }
  };
}

// Only the worker can run blocking native calls. Transfer the verified graph; never reopen a path.
async function startWorker(recipe: EmbeddingRecipe, graph: Buffer) {
  const { entry, execArgv } = import.meta.url.endsWith('.ts')
    ? { entry: './inference-worker.ts', execArgv: ['--import', new URL('../../../../scripts/ts-loader.mjs', import.meta.url).href] }
    : { entry: './inference-worker.js', execArgv: [] };
  const worker = new Worker(new URL(entry, import.meta.url), {
    env: {}, execArgv, workerData: { recipe, graph }, transferList: [graph.buffer as ArrayBuffer], stdout: true, stderr: true,
  });
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  worker.on('error', stop).on('exit', stop).on('messageerror', stop);
  async function exchange(request?: EmbeddingBatch | 'dispose') {
    worker.ref();
    const timeout = setTimeout(stop, 120_000);
    try {
      stopped.signal.throwIfAborted();
      if (request) worker.postMessage(request);
      const [reply] = await once(worker, 'message', { signal: stopped.signal }) as [true | null | { data: unknown; dims: number[] }];
      if (!reply || (typeof request === 'object') === (reply === true)) throw unavailable();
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
    try { if (!stopped.signal.aborted) await exchange('dispose'); }
    finally { await worker.terminate(); }
  }
  return { exchange, dispose, stopped: stopped.signal };
}

type Session = Awaited<ReturnType<typeof startWorker>> & {
  recipe: EmbeddingRecipe;
  tokens: Awaited<ReturnType<typeof loadTokenizer>>;
};

async function encode(session: Session, rows: number[][], signal: AbortSignal) {
  const { recipe } = session;
  const length = Math.max(...rows.map(row => row.length));
  if (length > recipe.maxTokens) throw new Error('LIMIT_EXCEEDED');
  const reply = await session.exchange({
    input_ids: rows.map(row => Array.from({ length }, (_, i) => row[i] ?? recipe.pad)),
    attention_mask: rows.map(row => Array.from({ length }, (_, i) => Number(i < row.length))),
  });
  signal.throwIfAborted();
  if (reply === true) throw unavailable();
  const { data, dims } = reply;
  const width = recipe.descriptor.dimensions;
  if (!Array.isArray(dims) || dims.length !== 2 || dims[0] !== rows.length || dims[1] !== width ||
      !isFloat32Array(data) || data.length !== width * rows.length) throw unavailable();
  return rows.map((_, i) => {
    const vector = data.slice(i * width, (i + 1) * width);
    if (!vector.every(Number.isFinite) || Math.abs(Math.hypot(...vector) - 1) > 1e-5) throw unavailable();
    return vector;
  });
}

// Reject queued work immediately, but keep the lane until a dispatched native call drains.
async function enqueue<T>(lane: ReturnType<typeof pLimit>, signal: AbortSignal, task: () => Promise<T>) {
  signal.throwIfAborted();
  if (lane.pendingCount >= 8) throw unavailable();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const work = lane(() => {
    signal.removeEventListener('abort', abort);
    signal.throwIfAborted();
    return task();
  });
  return Promise.race([work, cancelled.promise]);
}

function lease(session: Session, owner: AbortSignal, finish: () => void): EmbeddingLease {
  const { recipe, tokens } = session;
  const lane = pLimit(1);
  const released = new AbortController();
  const lifetime = AbortSignal.any([owner, released.signal]);
  let cleanup: Promise<void> | undefined;
  const abort = () => { void release(); };
  function release() {
    released.abort(unavailable());
    owner.removeEventListener('abort', abort);
    return cleanup ??= lane(finish);
  }
  owner.addEventListener('abort', abort, { once: true });
  function countTokens(text: string) {
    lifetime.throwIfAborted();
    if (session.stopped.aborted) throw unavailable();
    return tokens(recipe.passagePrefix + text).length;
  }
  async function embed(texts: readonly string[], prefix: string, signal: AbortSignal) {
    if (texts.length > 64) throw new Error('LIMIT_EXCEEDED');
    const inputs = texts.slice();
    const combined = AbortSignal.any([lifetime, signal]);
    return enqueue(lane, combined, async () => {
      const vectors: Float32Array[] = [];
      for (let i = 0; i < inputs.length; i += recipe.batch) {
        const rows = inputs.slice(i, i + recipe.batch).map(text => tokens(prefix + text));
        vectors.push(...await encode(session, rows, combined));
      }
      return vectors;
    });
  }
  return {
    descriptor: recipe.descriptor, budget: { maxTokens: recipe.maxTokens, countTokens }, release,
    encode: (texts, signal) => embed(texts, recipe.passagePrefix, signal),
    query: async (text, signal) => (await embed([text], recipe.queryPrefix, signal))[0]!,
    similarity: (a, b) => a.reduce((sum, value, i) => sum + value * b[i]!, 0) / (Math.hypot(...a) * Math.hypot(...b)),
  };
}

export function createEmbeddingRuntime(store: Pick<ReturnType<typeof packStore>, 'lease'> | undefined) {
  const lane = pLimit(1);
  const stopped = new AbortController();
  let session: Session | undefined;
  async function dispose() {
    const previous = session;
    session = undefined;
    await previous?.dispose();
  }
  async function open(recipe: EmbeddingRecipe, signal: AbortSignal) {
    const owner = AbortSignal.any([signal, stopped.signal]);
    const issued = Promise.withResolvers<EmbeddingLease>();
    const work = enqueue(lane, owner, async () => {
      const pins: (() => void)[] = [];
      const files = new Map<string, Buffer>();
      try {
        if (!store) throw unavailable();
        if (session?.recipe !== recipe || session.stopped.aborted) await dispose();
        for (const file of recipe.files) {
          const { bytes, release } = await store.lease(file, owner, !session);
          pins.push(release);
          files.set(file.name, bytes);
        }
        owner.throwIfAborted();
        if (!session) {
          // Let native graph construction finish before allocating the tokenizer's vocabulary.
          const worker = await startWorker(recipe, files.get(recipe.graph)!);
          try {
            owner.throwIfAborted();
            session = { recipe, tokens: await loadTokenizer(files), ...worker };
          } catch (error) {
            await worker.dispose();
            throw error;
          }
        }
        files.clear();
        owner.throwIfAborted();
        const held = Promise.withResolvers<void>();
        issued.resolve(lease(session, owner, () => {
          for (const release of pins.splice(0)) release();
          held.resolve();
        }));
        await held.promise;
      } catch {
        owner.throwIfAborted();
        throw unavailable();
      } finally {
        for (const release of pins) release();
      }
    });
    void work.catch(issued.reject);
    return issued.promise;
  }
  function close() {
    stopped.abort(unavailable());
    return lane(dispose);
  }
  return { open, close };
}
