import { basename, dirname, sep } from 'node:path';
import { isFloat32Array } from 'node:util/types';
import pLimit from 'p-limit';
import { assetDigest, assets, graph, modelDirectory, verifyModelAssets } from './model-assets.js';
import type { EmbeddingModel } from './types.js';

const maxPassageTokens = 512;
const batchSize = 16;
const transformers = '4.3.2';
const runtime = '1.30.0';
const descriptor = Object.freeze({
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

// The upstream declarations include browser-only APIs. Keep the native boundary text-only.
interface Encoder {
  tokenizer: { encode(text: string): number[] };
  (texts: readonly string[], options: { pooling: 'cls'; normalize: true }): Promise<{ data: unknown; dims: number[] }>;
  dispose(): Promise<void>;
}

function unavailable() {
  return Object.assign(new Error('MODEL_UNAVAILABLE'), { code: 'MODEL_UNAVAILABLE' });
}

async function load() {
  await verifyModelAssets(modelDirectory);
  const name = '@huggingface/transformers';
  const { env, pipeline, cos_sim, LogLevel } = await import(name) as {
    env: {
      version: string; backends: { onnx: { versions: { node: string } } };
      allowRemoteModels: boolean; useFSCache: boolean; localModelPath: string; logLevel: number;
    };
    LogLevel: { NONE: number };
    pipeline(task: 'feature-extraction', model: string, options: {
      model_file_name: string; device: 'cpu'; local_files_only: true;
      session_options: { intraOpNumThreads: number; interOpNumThreads: number; executionProviders: ['cpu'] };
    }): Promise<Encoder>;
    cos_sim: EmbeddingModel['similarity'];
  };
  if (env.version !== transformers || env.backends.onnx.versions.node !== runtime) throw unavailable();
  env.allowRemoteModels = false;
  env.useFSCache = false;
  env.localModelPath = dirname(modelDirectory) + sep;
  env.logLevel = LogLevel.NONE;
  const encoder = await pipeline('feature-extraction', basename(modelDirectory), {
    model_file_name: graph, device: 'cpu', local_files_only: true,
    session_options: { intraOpNumThreads: 2, interOpNumThreads: 1, executionProviders: ['cpu'] },
  });
  return { model: createModel(encoder, cos_sim), dispose: () => encoder.dispose() };
}

async function encode(encoder: Encoder, batch: readonly string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const { data, dims } = await encoder(batch, { pooling: descriptor.pooling, normalize: true })
    .catch(() => { throw unavailable(); });
  signal.throwIfAborted();
  const width = descriptor.dimensions;
  if (dims.length !== 2 || dims[0] !== batch.length || dims[1] !== width ||
      !isFloat32Array(data) || data.length !== width * batch.length) throw unavailable();
  return batch.map((_, i) => {
    const vector = data.slice(i * width, (i + 1) * width);
    if (!vector.every(Number.isFinite) || Math.abs(Math.hypot(...vector) - 1) > 1e-5) throw unavailable();
    return vector;
  });
}

// Opening, inference and disposal share a lane. Shutdown cannot release a running native session.
const run = pLimit(1);
let session: Awaited<ReturnType<typeof load>> | undefined;

function createModel(encoder: Encoder, similarity: EmbeddingModel['similarity']): EmbeddingModel {
  function countPassageTokens(text: string) {
    if (session?.model !== model) throw unavailable();
    try {
      return encoder.tokenizer.encode(text).length;
    } catch {
      throw unavailable();
    }
  }
  async function embed(texts: readonly string[], signal: AbortSignal) {
    signal.throwIfAborted();
    if (texts.length > 64) throw new Error('LIMIT_EXCEEDED');
    const inputs = texts.slice();
    // Reject queued work immediately. Once started, wait for the native call before releasing its lane.
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const work = run(async () => {
      signal.removeEventListener('abort', abort);
      signal.throwIfAborted();
      if (inputs.some(text => countPassageTokens(text) > maxPassageTokens)) throw new Error('LIMIT_EXCEEDED');
      const vectors: Float32Array[] = [];
      for (let i = 0; i < inputs.length; i += batchSize) {
        vectors.push(...await encode(encoder, inputs.slice(i, i + batchSize), signal));
      }
      return vectors;
    });
    return Promise.race([work, cancelled.promise]);
  }
  const model: EmbeddingModel = {
    descriptor, maxPassageTokens, countPassageTokens, embed, similarity,
    query: async (text, signal) => (await embed([text], signal))[0]!,
  };
  return model;
}

export function openLocalModel(): Promise<EmbeddingModel> {
  return run(async () => {
    session ??= await load().catch(() => { throw unavailable(); });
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
