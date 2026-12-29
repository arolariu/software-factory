import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import pLimit from 'p-limit';
import { assets, descriptor } from './model-assets.js';

const models = resolve(import.meta.dirname, '../../..', import.meta.url.endsWith('.ts') ? '../dist/models' : 'models');
const prefix = 'Represent this sentence for searching relevant passages: ';
const readAsset = (file: string) => readFile(join(models, 'bge', file));

// The upstream declarations pull in browser-only APIs and extensionless ESM imports.
// Keep the Node text-only boundary narrow, without disabling project library checks.
interface TextEncoderPipeline {
  tokenizer: { encode(text: string): number[] };
  (texts: readonly string[], options: { pooling: 'cls'; normalize: true }): Promise<{ data: unknown }>;
}

function unavailable(cause: unknown) {
  return Object.assign(new Error('Local embedding model unavailable', { cause }), { code: 'MODEL_UNAVAILABLE' });
}

async function loadEncoder() {
  const packageName = '@huggingface/transformers';
  const { env, pipeline, cos_sim } = await import(packageName) as {
    env: { allowRemoteModels: boolean; useFSCache: boolean; localModelPath: string };
    pipeline(task: 'feature-extraction', model: string, options: {
      dtype: 'int8'; device: 'cpu'; local_files_only: true;
      session_options: { intraOpNumThreads: number; interOpNumThreads: number };
    }): Promise<TextEncoderPipeline>;
    cos_sim(a: Float32Array, b: Float32Array): number;
  };
  env.allowRemoteModels = false;
  env.useFSCache = false;
  env.localModelPath = models + sep;
  const encoder = await pipeline('feature-extraction', 'bge', {
    dtype: 'int8', device: 'cpu', local_files_only: true,
    session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 },
  });
  const run = pLimit(1);
  const countTokens = (text: string) => encoder.tokenizer.encode(text).length;
  async function embed(texts: readonly string[], signal: AbortSignal) {
    signal.throwIfAborted();
    if (texts.length > 64) throw new Error('LIMIT_EXCEEDED');
    const vectors: Float32Array[] = [];
    // Dynamic INT8 quantization depends on adjacent inputs. Never batch across files or requests.
    for (let i = 0; i < texts.length; i += 16) {
      const batch = texts.slice(i, i + 16);
      await run(async () => {
        signal.throwIfAborted();
        const output = await encoder(batch, { pooling: 'cls', normalize: true });
        const { data } = output;
        if (!(data instanceof Float32Array) || data.length !== batch.length * descriptor.dimensions || !data.every(Number.isFinite)) {
          throw unavailable(new Error('Invalid embedding'));
        }
        for (let j = 0; j < data.length; j += descriptor.dimensions) vectors.push(data.slice(j, j + descriptor.dimensions));
      });
      signal.throwIfAborted();
    }
    return vectors;
  }
  async function query(text: string, signal: AbortSignal) {
    if (countTokens(prefix + text) > 512) throw new Error('LIMIT_EXCEEDED');
    return (await embed([prefix + text], signal))[0]!;
  }
  return { descriptor, embed, query, countTokens, similarity: cos_sim };
}

let session: ReturnType<typeof loadEncoder> | undefined;

export async function openLocalModel(load = readAsset) {
  try {
    if (!session || load !== readAsset) {
      for (const [file, digest] of Object.entries(assets)) {
        if (createHash('sha256').update(await load(file)).digest('hex') !== digest) throw new Error('Unexpected model revision');
      }
    }
    return await (session ??= loadEncoder());
  } catch (cause) {
    session = undefined;
    throw unavailable(cause);
  }
}
