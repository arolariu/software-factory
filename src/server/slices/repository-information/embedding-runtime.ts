import { on } from 'node:events';
import { basename, dirname, sep } from 'node:path';
import type { MessagePort } from 'node:worker_threads';
import { graph, modelDirectory } from './model-assets.js';
import { runtime, verifyInstalledNative, verifyLoadedNative } from './native-runtime.js';
import type { EmbeddingBatch, EmbeddingModel } from './types.js';

export const transformers = '4.3.2';

// The upstream declarations include browser-only APIs. Describe just the CPU recipe.
interface Tokenizer {
  encode(text: string): number[];
  (texts: readonly string[], options: { padding: true; truncation: false; return_tensor: false }): EmbeddingBatch;
}

interface Encoder {
  (inputs: { input_ids: unknown; attention_mask: unknown }): Promise<{
    last_hidden_state: { slice(rows: null, token: 0): { normalize(p: 2, dim: -1): { data: unknown; dims: number[] } } };
  }>;
  dispose(): Promise<void>;
}

async function localTransformers() {
  const folder = await verifyInstalledNative();
  const name = '@huggingface/transformers';
  const library = await import(name) as {
    env: {
      version: string; backends: { onnx: { versions: { node: string } } };
      allowRemoteModels: boolean; useFSCache: boolean; localModelPath: string; logLevel: number;
    };
    LogLevel: { NONE: number };
    AutoTokenizer: { from_pretrained(model: string, options: { local_files_only: true }): Promise<Tokenizer> };
    AutoModel: { from_pretrained(model: string, options: {
      model_file_name: string; device: 'cpu'; local_files_only: true;
      session_options: { intraOpNumThreads: number; interOpNumThreads: number; executionProviders: ['cpu'] };
    }): Promise<Encoder> };
    Tensor: new (type: 'int64', data: BigInt64Array, dims: number[]) => unknown;
    cos_sim: EmbeddingModel['similarity'];
  };
  const { env, LogLevel } = library;
  if (env.version !== transformers || env.backends.onnx.versions.node !== runtime) throw new Error('MODEL_UNAVAILABLE');
  env.allowRemoteModels = false;
  env.useFSCache = false;
  env.localModelPath = dirname(modelDirectory) + sep;
  env.logLevel = LogLevel.NONE;
  return { library, folder };
}

export async function loadTokenizer() {
  const { library: { AutoTokenizer, cos_sim } } = await localTransformers();
  const tokenizer = await AutoTokenizer.from_pretrained(basename(modelDirectory), { local_files_only: true });
  return { tokenizer, similarity: cos_sim };
}

async function loadEncoder() {
  const { library: { AutoModel, Tensor }, folder } = await localTransformers();
  await verifyLoadedNative(folder);
  const model = await AutoModel.from_pretrained(basename(modelDirectory), {
    model_file_name: graph, device: 'cpu', local_files_only: true,
    session_options: { intraOpNumThreads: 2, interOpNumThreads: 1, executionProviders: ['cpu'] },
  });
  function tensor(rows: number[][]) {
    return new Tensor('int64', BigInt64Array.from(rows.flat(), BigInt), [rows.length, rows[0]!.length]);
  }
  async function infer({ input_ids, attention_mask }: EmbeddingBatch) {
    const output = await model({ input_ids: tensor(input_ids), attention_mask: tensor(attention_mask) });
    const { data, dims } = output.last_hidden_state.slice(null, 0).normalize(2, -1);
    return { data, dims };
  }
  return { infer, dispose: () => model.dispose() };
}

export async function serveEncoder(port: MessagePort) {
  try {
    const encoder = await loadEncoder();
    try {
      port.postMessage(true);
      for await (const [request] of on(port, 'message', { close: ['close'] })) {
        if (request === 'dispose') break;
        port.postMessage(await encoder.infer(request));
      }
    } finally {
      await encoder.dispose();
    }
    port.postMessage(true);
  } catch {
    // Native diagnostics can contain inputs. Only the failure marker crosses the port.
    port.postMessage(null);
  } finally {
    port.close();
  }
}
