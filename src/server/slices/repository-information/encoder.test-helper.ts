import { sha256Hex } from '../../core/security/digest.js';
import type { PassageEncoder } from './types.js';

export function syntheticEncoder(dimensions = 384): PassageEncoder {
  return {
    descriptor: {
      modelId: 'fixture', modelRevision: 'a'.repeat(40), tokenizerVersion: 'fixture@1', dimensions,
      inputRecipe: 'fixture:batch16', pooling: 'fixture', normalization: 'l2', quantization: 'fixture', assetDigest: 'b'.repeat(64),
    },
    budget: { maxTokens: 512, countTokens: text => Math.ceil(text.length / 16) + 2 },
    async encode(inputs, signal) {
      signal.throwIfAborted();
      return inputs.map(text => {
        const vector = new Float32Array(dimensions);
        vector[Number.parseInt(sha256Hex(text).slice(0, 6), 16) % dimensions] = 1;
        return vector;
      });
    },
  };
}

export function syntheticEmbedding(encoder = syntheticEncoder()) {
  return { descriptor: encoder.descriptor, open: async () => encoder };
}
