import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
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

export async function openLocalModel(load = modelBytes) {
  try {
    const digest = createHash('sha256').update(await load()).digest('hex');
    if (digest !== wasmDigest) throw new Error('Unexpected model revision');
    const { embed } = await import('@ternlight/base');
    return {
      descriptor,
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
