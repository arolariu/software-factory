import { hash } from 'node:crypto';
import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fingerprint, runtime, type Recipe } from '../experiments/embedding.js';
import type { PassageEncoder } from '../../src/server/slices/repository-information/types.js';

export function verifyBytes(data: Buffer, pin: Recipe['files'][string]) {
  if (data.length !== pin.bytes || hash('sha256', data) !== pin.sha256) throw new Error('Asset pin mismatch');
  return data;
}

export function pool(values: Float32Array, shape: readonly number[], mask: number[][],
  pooling: Recipe['pooling'], dimensions: number) {
  const [rows, length, width] = shape as [number, number, number];
  if (shape.length !== 3 || rows !== mask.length || width < dimensions || values.length !== rows * length * width ||
      !values.every(Number.isFinite)) throw new Error('Invalid output');
  return mask.map((tokens, row) => {
    if (tokens.length !== length || tokens[0] !== 1) throw new Error('Invalid mask');
    const vector = new Float64Array(dimensions);
    const count = pooling === 'cls' ? 1 : tokens.reduce((a, b) => a + b, 0);
    for (let i = 0; i < (pooling === 'cls' ? 1 : length); i++) {
      if (!tokens[i]) continue;
      const index = (row * length + i) * width;
      for (let j = 0; j < dimensions; j++) vector[j] = vector[j]! + values[index + j]!;
    }
    const projected = Float32Array.from(vector, n => n / count);
    const norm = Math.hypot(...projected);
    if (!Number.isFinite(norm) || !norm) throw new Error('Invalid norm');
    return projected.map(n => n / norm);
  });
}

export interface Ready {
  tokenizer: Buffer;
  config: Buffer;
  inputs: string[];
  outputs: string[];
  coldMs: number;
}

export async function encoder(child: ChildProcess, recipe: Recipe) {
  const stopped = new AbortController();
  const abort = () => stopped.abort();
  child.on('exit', abort).on('error', abort).on('disconnect', abort);
  async function receive<T>() {
    const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(240_000)]);
    const [result] = await once(child, 'message', { signal });
    if (!result) throw new Error('Offline encoder unavailable');
    return result as T;
  }
  const ready = await receive<Ready>();
  const start = performance.now();
  const require = createRequire(import.meta.url);
  const version = JSON.parse(readFileSync(join(dirname(require.resolve('@huggingface/tokenizers')), '../package.json'), 'utf8')).version;
  if (version !== runtime.tokenizer) throw new Error('Tokenizer version mismatch');
  const { Tokenizer } = require('@huggingface/tokenizers');
  const tokenizer: { encode(text: string, options: { add_special_tokens: true }): { ids: number[] } } =
    new Tokenizer(JSON.parse(ready.tokenizer.toString()), JSON.parse(ready.config.toString()));
  const tokens = (text: string) => tokenizer.encode(text, { add_special_tokens: true }).ids;
  const coldMs = ready.coldMs + performance.now() - start;
  async function encode(texts: readonly string[], signal: AbortSignal) {
    if (texts.length > 64) throw new Error('File batch limit');
    const output: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += runtime.batch) {
      signal.throwIfAborted();
      const rows = texts.slice(i, i + runtime.batch).map(tokens);
      const length = Math.max(...rows.map(row => row.length));
      if (length > runtime.maxTokens) throw new Error('Token limit');
      const mask = rows.map(row => Array.from({ length }, (_, j) => Number(j < row.length)));
      const ids = rows.map(row => Array.from({ length }, (_, j) => row[j] ?? recipe.pad));
      child.send({ ids, mask });
      output.push(...await receive<Float32Array[]>());
      signal.throwIfAborted();
    }
    if (output.length !== texts.length || output.some(v => v.length !== recipe.dimensions ||
        !v.every(Number.isFinite) || Math.abs(Math.hypot(...v) - 1) > 1e-5)) throw new Error('Invalid vectors');
    return output;
  }
  const descriptor = {
    modelId: recipe.model, modelRevision: recipe.revision, tokenizerVersion: `tokenizers@${runtime.tokenizer}`,
    dimensions: recipe.dimensions, inputRecipe: fingerprint({ runtime, recipe }), pooling: recipe.pooling,
    normalization: runtime.normalization, quantization: `${recipe.graph}:onnxruntime-node@${runtime.onnx}:cpu`,
    assetDigest: fingerprint(recipe.files),
  };
  const passage: PassageEncoder = {
    descriptor, encode, budget: { maxTokens: runtime.maxTokens, countTokens: text => tokens(text).length },
  };
  return {
    passage, coldMs, inputs: ready.inputs, outputs: ready.outputs,
    query: async (query: string, signal: AbortSignal) => (await encode([recipe.queryPrefix + query], signal))[0]!,
    async close() {
      child.send('close');
      return receive<number>();
    },
  };
}
