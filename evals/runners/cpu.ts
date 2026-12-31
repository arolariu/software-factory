import { on } from 'node:events';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { verifyInstalledNative, verifyLoadedNative } from '../../src/server/slices/repository-information/native-runtime.js';
import { recipeFor, runtime, type Recipe } from '../experiments/embedding.js';
import { pool, verifyBytes, type Ready } from './encoder.js';

async function open(recipe: Recipe, read: (name: string) => Promise<Buffer>) {
  const start = performance.now();
  const files = new Map<string, Buffer>();
  for (const [name, pin] of Object.entries(recipe.files)) files.set(name, verifyBytes(await read(name), pin));
  const folder = await verifyInstalledNative();
  const { Tensor, InferenceSession, env } = await import('onnxruntime-node');
  if (env.versions.node !== runtime.onnx) throw new Error('Unexpected runtime');
  await verifyLoadedNative(folder);
  const session = await InferenceSession.create(files.get(recipe.graph)!, {
    executionProviders: ['cpu'], intraOpNumThreads: runtime.intraOpNumThreads,
    interOpNumThreads: runtime.interOpNumThreads, logSeverityLevel: 4,
  });
  const inputs = [...session.inputNames];
  const outputs = [...session.outputNames];
  const keys = ['input_ids', 'attention_mask', 'token_type_ids'];
  if (!inputs.includes('input_ids') || !inputs.includes('attention_mask') || inputs.some(key => !keys.includes(key)) ||
      !outputs.includes('last_hidden_state')) throw new Error('Incompatible ONNX graph');
  const ready: Ready = { inputs, outputs, coldMs: performance.now() - start,
    tokenizer: files.get('tokenizer.json')!, config: files.get('tokenizer_config.json')! };
  files.clear();
  function tensor(rows: number[][]) {
    return new Tensor('int64', BigInt64Array.from(rows.flat(), BigInt), [rows.length, rows[0]!.length]);
  }
  async function run(ids: number[][], mask: number[][]) {
    const feeds: Record<string, InstanceType<typeof Tensor>> = { input_ids: tensor(ids), attention_mask: tensor(mask) };
    if (inputs.includes('token_type_ids')) feeds['token_type_ids'] = tensor(ids.map(row => row.map(() => 0)));
    const out = (await session.run(feeds))['last_hidden_state']!;
    if (!(out.data instanceof Float32Array) || out.dims[2] !== recipe.hidden) throw new Error('Unexpected output');
    return pool(out.data, out.dims, mask, recipe.pooling, recipe.dimensions);
  }
  return { ready, run, close: () => session.release() };
}

// One clean native process per recipe. Never forward native diagnostics or use a model cache.
export async function serve(recipe: Recipe, read: (name: string) => Promise<Buffer>) {
  globalThis.fetch = Socket.prototype.connect = () => process.exit(1);
  try {
    const model = await open(recipe, read);
    process.send!(model.ready);
    try {
      for await (const [request] of on(process, 'message', { close: ['disconnect'] })) {
        if (request === 'close') break;
        process.send!(await model.run(request.ids, request.mask));
      }
    } finally {
      await model.close();
    }
    process.send!(process.resourceUsage().maxRSS);
  } catch {
    if (process.connected) process.send!(false);
  } finally {
    if (process.connected) process.disconnect();
  }
}

if (import.meta.main) {
  const recipe = recipeFor(process.argv[2]!);
  await serve(recipe, async name => {
    const path = join(process.argv[3]!, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size !== recipe.files[name]!.bytes) throw new Error('Invalid file');
    return readFile(path);
  });
}
