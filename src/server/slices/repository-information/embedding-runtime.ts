import { on } from 'node:events';
import { isFloat32Array } from 'node:util/types';
import type { MessagePort } from 'node:worker_threads';
import { processing } from './model-catalog.js';
import { runtime, verifyInstalledNative, verifyLoadedNative } from './native-runtime.js';
import type { EmbeddingBatch, EmbeddingRecipe } from './types.js';

// The package declarations also require browser-only WebGL and ImageData globals.
interface TensorInfo { isTensor: boolean; type: string; shape: (number | string)[] }
interface CpuSession {
  inputNames: string[];
  outputNames: string[];
  inputMetadata: TensorInfo[];
  outputMetadata: TensorInfo[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { type: string; data: unknown; dims: number[] }>>;
  release(): Promise<void>;
}

function check(valid: boolean): asserts valid {
  if (!valid) throw new Error('MODEL_UNAVAILABLE');
}

function checkGraph(session: CpuSession, hidden: number) {
  const { inputNames, outputNames, inputMetadata, outputMetadata } = session;
  check(inputNames.length === 2 && inputNames[0] === 'input_ids' && inputNames[1] === 'attention_mask' &&
    outputNames.length === 1 && outputNames[0] === 'last_hidden_state');
  check(inputMetadata.length === 2 && inputMetadata.every(input =>
    input.isTensor && input.type === 'int64' && input.shape.length === 2));
  const output = outputMetadata[0]!;
  check(output.isTensor && output.type === 'float32' && output.shape.length === 3 &&
    (typeof output.shape[2] === 'string' || output.shape[2] === hidden));
}

export function pool(recipe: EmbeddingRecipe, mask: number[][], data: unknown, dims: readonly number[]) {
  const { hidden, descriptor: { dimensions }, pooling } = recipe;
  const rows = mask.length, length = mask[0]!.length;
  check(dims.length === 3 && dims[0] === rows && dims[1] === length && dims[2] === hidden && hidden >= dimensions);
  check(isFloat32Array(data) && data.length === rows * length * hidden && data.every(Number.isFinite));
  const output = new Float32Array(rows * dimensions);
  for (const [row, tokens] of mask.entries()) {
    check(tokens.length === length && tokens[0] === 1);
    const sum = new Float64Array(dimensions);
    const count = pooling === 'cls' ? 1 : tokens.reduce((a, b) => a + b, 0);
    for (let i = 0; i < (pooling === 'cls' ? 1 : length); i++) {
      if (!tokens[i]) continue;
      const offset = (row * length + i) * hidden;
      for (let j = 0; j < dimensions; j++) sum[j] = sum[j]! + data[offset + j]!;
    }
    const projected = Float32Array.from(sum, n => n / count);
    const norm = Math.hypot(...projected);
    check(Number.isFinite(norm) && norm > 0);
    output.set(projected.map(n => n / norm), row * dimensions);
  }
  return { data: output, dims: [rows, dimensions] };
}

async function run(port: MessagePort, recipe: EmbeddingRecipe, session: CpuSession,
  tensor: (rows: number[][]) => unknown) {
  checkGraph(session, recipe.hidden);
  port.postMessage(true);
  for await (const [request] of on(port, 'message', { close: ['close'] })) {
    if (request === 'dispose') break;
    const { input_ids, attention_mask }: EmbeddingBatch = request;
    const output = await session.run({ input_ids: tensor(input_ids), attention_mask: tensor(attention_mask) });
    const state = output['last_hidden_state']!;
    check(state.type === 'float32');
    port.postMessage(pool(recipe, attention_mask, state.data, state.dims));
  }
}

export async function serveEncoder(port: MessagePort, input: { recipe: EmbeddingRecipe; graph: Uint8Array }) {
  try {
    const folder = await verifyInstalledNative();
    const name = 'onnxruntime-node';
    const { Tensor, InferenceSession, env } = await import(name) as {
      Tensor: new (type: 'int64', data: BigInt64Array, dims: number[]) => unknown;
      InferenceSession: { create(bytes: Uint8Array, options: object): Promise<CpuSession> };
      env: { versions: { node: string } };
    };
    check(env.versions.node === runtime);
    await verifyLoadedNative(folder);
    const { intraOpNumThreads, interOpNumThreads } = processing;
    const session = await InferenceSession.create(input.graph, {
      executionProviders: ['cpu'], intraOpNumThreads, interOpNumThreads, logSeverityLevel: 4,
    });
    input.graph = new Uint8Array();
    try {
      await run(port, input.recipe, session, rows =>
        new Tensor('int64', BigInt64Array.from(rows.flat(), BigInt), [rows.length, rows[0]!.length]));
    } finally {
      await session.release();
    }
    port.postMessage(true);
  } catch {
    // Never forward native diagnostics or inputs to the server.
    port.postMessage(null);
  } finally {
    port.close();
  }
}
