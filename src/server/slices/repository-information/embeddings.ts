import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

const descriptor = {
  modelId: '@ternlight/base', modelRevision: '0.1.1', tokenizerVersion: '0.1.1', dimensions: 384,
};
const wasmDigest = '27819b70b83fb24a493792db7bdf6b9cae4a1531df408809d1e57d580a3e9087';

function modelBytes() {
  const root = dirname(createRequire(import.meta.url).resolve('@ternlight/base/package.json'));
  return readFile(join(root, 'pkg-node', 'tern_engine_bg.wasm'));
}

function encoder() {
  const file = import.meta.url.endsWith('.ts') ? './embedding-worker.ts' : './embedding-worker.js';
  const worker = new Worker(new URL(file, import.meta.url), { env: {}, execArgv: [] });
  let failure: Error | undefined;
  let pending: { resolve(vectors: Float32Array[]): void; reject(reason: unknown): void } | undefined;
  function fail() {
    failure = Object.assign(new Error('Embedding worker stopped'), { code: 'MODEL_UNAVAILABLE' });
    pending?.reject(failure);
  }
  worker.on('error', fail).on('exit', fail);
  worker.on('message', (vectors: Float32Array[]) => pending?.resolve(vectors));
  return {
    async run(inputs: readonly string[], signal: AbortSignal) {
      if (failure) throw failure;
      const batch = Promise.withResolvers<Float32Array[]>();
      pending = batch;
      const abort = () => pending?.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try {
        worker.postMessage(inputs);
        const vectors = await batch.promise;
        if (vectors.length !== inputs.length || vectors.some(v => v.length !== descriptor.dimensions || !v.every(Number.isFinite))) {
          throw new Error('Invalid embedding');
        }
        return vectors;
      } finally {
        signal.removeEventListener('abort', abort);
        pending = undefined;
      }
    },
    stop: () => worker.terminate(),
  };
}

function parallel() {
  const count = Math.min(4, Math.max(1, availableParallelism() - 1));
  const workers: ReturnType<typeof encoder>[] = [];
  return {
    async embed(texts: readonly string[], signal: AbortSignal) {
      signal.throwIfAborted();
      if (texts.length > 64) throw new Error('LIMIT_EXCEEDED');
      const width = Math.ceil(texts.length / count);
      const batches: Promise<Float32Array[]>[] = [];
      for (let i = 0; i < texts.length; i += width) {
        const worker = workers[batches.length] ??= encoder();
        batches.push(worker.run(texts.slice(i, i + width), signal));
      }
      return (await Promise.all(batches)).flat();
    },
    async close() { await Promise.all(workers.map(worker => worker.stop())); },
  };
}

export async function openLocalModel(load = modelBytes) {
  try {
    const digest = createHash('sha256').update(await load()).digest('hex');
    if (digest !== wasmDigest) throw new Error('Unexpected model revision');
    const { embed } = await import('@ternlight/base');
    return {
      descriptor,
      parallel,
      async embed(texts: readonly string[], signal: AbortSignal) {
        if (texts.length > 64) throw new Error('LIMIT_EXCEEDED');
        const vectors: Float32Array[] = [];
        for (const text of texts) {
          signal.throwIfAborted();
          const vector = embed(text);
          if (vector.length !== descriptor.dimensions || !vector.every(Number.isFinite)) {
            throw new Error('Invalid embedding');
          }
          vectors.push(vector);
          await setImmediate(undefined, { signal });
        }
        return vectors;
      },
    };
  } catch (cause) {
    throw Object.assign(new Error('Local embedding model unavailable', { cause }), { code: 'MODEL_UNAVAILABLE' });
  }
}
