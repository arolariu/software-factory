import { locks } from 'node:worker_threads';
import { onTestFinished } from 'vitest';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { createEmbeddingRuntime } from './embeddings.js';
import { fixtureBytes, fixtureModel } from './fixture-model.test-helper.js';
import { fixtureRanking, syntheticDescriptor } from './ranking.test-helper.js';
import type { EmbeddingBatch, EmbeddingLease } from './types.js';

// The weight-free Concat graph requires the same token and mask lengths.
export const invalidTokenBatch: EmbeddingBatch = { input_ids: [[3, 4]], attention_mask: [[1]] };

// Parallel Vitest isolates share one native library. Match the portal's one-encoder lifetime.
export async function reserveCpu() {
  const ready = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const lock = locks.request('factory-test-onnx', () => {
    ready.resolve();
    return done.promise;
  });
  await ready.promise;
  onTestFinished(async () => { done.resolve(); await lock; });
}

export async function cpuFixture() {
  await reserveCpu();
  const pack = fixtureModel('mean');
  const runtime = createEmbeddingRuntime({
    async lease(file) {
      const bytes = Buffer.alloc(file.bytes);
      fixtureBytes.get(file.name)!.copy(bytes);
      return { bytes, release() {} };
    },
  });
  return { descriptor: pack.descriptor, ranking: fixtureRanking(pack.descriptor),
    open: (signal: AbortSignal) => runtime.open(pack, signal), close: runtime.close };
}

export function syntheticEncoder(dimensions = 384): EmbeddingLease {
  function encode(text: string) {
    const vector = new Float32Array(dimensions);
    vector[Number.parseInt(sha256Hex(text).slice(0, 6), 16) % dimensions] = 1;
    return vector;
  }
  return {
    async release() {},
    descriptor: syntheticDescriptor(dimensions),
    budget: { maxTokens: 512, countTokens: text => Math.ceil(text.length / 16) + 2 },
    async encode(inputs, signal) {
      signal.throwIfAborted();
      return inputs.map(encode);
    },
    async query(text, signal) {
      signal.throwIfAborted();
      return encode(text);
    },
    similarity(a, b) {
      let sum = 0;
      for (let i = 0, n = a.length; i < n; i++) sum += a[i]! * b[i]!;
      return sum;
    },
  };
}

export function syntheticEmbedding(encoder = syntheticEncoder()) {
  const ranking = fixtureRanking(syntheticDescriptor(encoder.descriptor.dimensions));
  return { descriptor: encoder.descriptor, open: async () => encoder,
    ...(ranking.matches(canonicalJson(encoder.descriptor)) && { ranking }) };
}
