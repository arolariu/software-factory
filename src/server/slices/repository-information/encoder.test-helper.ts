import { sha256Hex } from '../../core/security/digest.js';
import type { EmbeddingBatch, InformationDeps } from './types.js';

// Valid int64 tensor shapes, but Granite's vocabulary ends at token 179999.
export const invalidTokenBatch: EmbeddingBatch = { input_ids: [[180000]], attention_mask: [[1]] };

export function syntheticEncoder(dimensions = 384): Awaited<ReturnType<InformationDeps['embedding']['open']>> {
  function encode(text: string) {
    const vector = new Float32Array(dimensions);
    vector[Number.parseInt(sha256Hex(text).slice(0, 6), 16) % dimensions] = 1;
    return vector;
  }
  return {
    descriptor: {
      modelId: 'fixture', modelRevision: 'a'.repeat(40), tokenizerVersion: 'fixture@1', dimensions,
      inputRecipe: 'fixture:batch16', pooling: 'fixture', normalization: 'l2', quantization: 'fixture', assetDigest: 'b'.repeat(64),
    },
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
  return { descriptor: encoder.descriptor, open: async () => encoder };
}
