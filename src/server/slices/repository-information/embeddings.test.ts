import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import { MessageChannel, Worker } from 'node:worker_threads';
import { expect, it, onTestFinished, vi } from 'vitest';
import { pool, serveEncoder } from './embedding-runtime.js';
import { cpuFixture, invalidTokenBatch, reserveCpu } from './encoder.test-helper.js';
import { fixtureBytes, fixtureModel } from './fixture-model.test-helper.js';
import { defaultRecipe, selectedRecipe } from './model-catalog.js';
import { localEmbedding } from './module.js';
import { verifyInstalledNative, verifyLoadedNative, verifyNative, verifySignedPayload } from './native-runtime.js';

const signal = new AbortController().signal;
const library = process.platform === 'win32' ? 'onnxruntime.dll' :
  process.platform === 'darwin' ? 'libonnxruntime.1.dylib' : 'libonnxruntime.so.1';

it('resolves only qualified connection settings without opening a missing model or silently falling back', async () => {
  const embedding = localEmbedding(undefined, id => id);
  expect(embedding.descriptor).toBe(defaultRecipe.descriptor);
  expect(embedding.forConnection!('granite311').descriptor).toBe(selectedRecipe('granite311').descriptor);
  for (const id of ['bge', 'arctic', 'unknown']) expect(() => embedding.forConnection!(id)).toThrow('MODEL_UNAVAILABLE');
  await expect(embedding.open(signal)).rejects.toThrow('MODEL_UNAVAILABLE');
  await embedding.close!();
});

it('rejects a replaced native binding or CPU library before loading ONNX', async () => {
  const read = fs.readFile.bind(fs);
  for (const name of ['onnxruntime_binding.node', library]) {
    using changed = vi.spyOn(fs, 'readFile');
    changed.mockImplementation(async file => {
      const bytes = await read(file);
      if (basename(String(file)) === name) bytes[42] = bytes[42]! ^ 1;
      return bytes;
    });
    await expect(verifyInstalledNative()).rejects.toThrow('Native file mismatch');
  }
});

it('verifies the CPU inventory of every target in the locked npm package, and rejects unknown targets', async () => {
  const root = join(process.cwd(), 'node_modules/onnxruntime-node/bin/napi-v6');
  for (const platform of ['linux', 'win32', 'darwin']) {
    for (const arch of platform === 'darwin' ? ['arm64'] : ['arm64', 'x64']) {
      await verifyNative(join(root, platform, arch));
    }
  }
  await expect(verifyNative(join(root, 'darwin/x64'))).rejects.toThrow('Unsupported');
});

it('pins both Mac payloads through re-signing but rejects a malformed signature envelope or changed bytes', async () => {
  const root = join(process.cwd(), 'node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64');
  for (const [name, command] of [['onnxruntime_binding.node', 1864], ['libonnxruntime.1.dylib', 3744]] as const) {
    const file = join(root, name);
    const bytes = await fs.readFile(file);
    await verifySignedPayload(file, Buffer.from(bytes));
    bytes[8192] = bytes[8192]! ^ 1;
    await expect(verifySignedPayload(file, Buffer.from(bytes))).rejects.toThrow('Native payload mismatch');
    bytes.writeUInt32LE(100, command + 12);
    await expect(verifySignedPayload(file, bytes)).rejects.toThrow('Invalid native signature layout');
  }
});

it('rejects partially pruned providers, unexpected sidecars and truncated CPU bindings', async () => {
  await fs.mkdir('.tsbuildinfo', { recursive: true });
  await using temp = await fs.mkdtempDisposable(join('.tsbuildinfo', 'sf-native-'));
  const folder = join(await fs.realpath(temp.path), 'win32', 'x64');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(join(folder, 'DirectML.dll'), '');
  await expect(verifyNative(folder)).rejects.toThrow('Invalid native inventory');
  await fs.writeFile(join(folder, 'dxil.dll'), '');
  await fs.writeFile(join(folder, 'unexpected.dll'), '');
  await expect(verifyNative(folder)).rejects.toThrow('Invalid native inventory');
  await fs.rename(join(folder, 'unexpected.dll'), join(folder, 'dxcompiler.dll'));
  await fs.writeFile(join(folder, 'onnxruntime_binding.node'), '');
  await expect(verifyNative(folder)).rejects.toThrow('Invalid native file');
});

it('requires both loaded CPU files from the verified folder, ignoring unrelated libraries', async () => {
  const folder = await fs.realpath(join(process.cwd(), 'node_modules/onnxruntime-node/bin/napi-v6', process.platform, process.arch));
  const binding = join(folder, 'onnxruntime_binding.node');
  using report = vi.spyOn(process.report, 'getReport');
  report.mockReturnValue({ sharedObjects: [process.execPath, binding] });
  await expect(verifyLoadedNative(folder)).rejects.toThrow('Missing native library');
  report.mockReturnValue({ sharedObjects: [process.execPath, binding, join(folder, library)] });
  await verifyLoadedNative(folder);
  await expect(verifyLoadedNative(join(folder, 'other'))).rejects.toThrow('Unexpected native library');
});

it('projects before L2, checks exact shapes and rejects nonfinite data even outside the projection', () => {
  const recipe = selectedRecipe('granite311');
  const data = new Float32Array(2 * 768);
  data.set([3, 4]);
  data[384] = 99;
  data[768] = 52;
  const pooled = pool(recipe, [[1, 1]], data, [1, 2, 768]);
  expect(pooled.dims).toEqual([1, 384]);
  expect(pooled.data.slice(0, 2)).toEqual(new Float32Array([.6, .8]));
  for (const shape of [[1, 2], [1, 2, 384], [2, 1, 768], [1, 2, 768, 1]]) {
    expect(() => pool(recipe, [[1, 1]], data, shape)).toThrow('MODEL_UNAVAILABLE');
  }
  for (const output of [new Float32Array(data.length), new Uint32Array(data.length), data.slice(1), data.fill(NaN, 768)]) {
    expect(() => pool(recipe, [[1, 1]], output, [1, 2, 768])).toThrow('MODEL_UNAVAILABLE');
  }
});

it('excludes padding from mean pooling and rejects empty, missing and ragged masks', () => {
  const recipe = fixtureModel('mean');
  const data = new Float32Array([3, 0, 0, 4, 40, 30]);
  expect(pool(recipe, [[1, 1, 0]], data, [1, 3, 2]).data).toEqual(new Float32Array([.6, .8]));
  expect(() => pool(recipe, [[0, 0, 0]], data, [1, 3, 2])).toThrow('MODEL_UNAVAILABLE');
  expect(() => pool(recipe, [[1, 1], [1]], new Float32Array(8).fill(1), [2, 2, 2])).toThrow('MODEL_UNAVAILABLE');
});

it('sends only normalized vectors or a fixed failure marker even on a native failure', async () => {
  await reserveCpu();
  const recipe = fixtureModel('cls');
  for (const fault of ['graph', 'width', 'inference', 'none']) {
    const { port1, port2 } = new MessageChannel();
    const graph = fault === 'graph' ? Buffer.from('invalid') : fixtureBytes.get(recipe.graph)!;
    const serving = serveEncoder(port2, { recipe: fault === 'width' ? { ...recipe, hidden: 3 } : recipe, graph });
    try {
      if (fault === 'graph' || fault === 'width') {
        expect(await once(port1, 'message')).toEqual([null]);
        continue;
      }
      expect(await once(port1, 'message')).toEqual([true]);
      port1.postMessage(fault === 'inference' ? invalidTokenBatch : { input_ids: [[3]], attention_mask: [[1]] });
      const [reply] = await once(port1, 'message');
      if (fault === 'inference') expect(reply).toBeNull();
      else {
        expect(reply.dims).toEqual([1, 2]);
        expect(reply.data[0]).toBeCloseTo(3 / Math.sqrt(10));
        port1.postMessage('dispose');
        expect(await once(port1, 'message')).toEqual([true]);
      }
    } finally {
      port1.close();
      await serving;
    }
  }
});

it('recovers after worker exit during loading or inference and prevents stale use', async () => {
  const cpu = await cpuFixture();
  onTestFinished(cpu.close);
  process.once('worker', worker => { void worker.terminate(); });
  await expect(cpu.open(signal)).rejects.toThrow('MODEL_UNAVAILABLE');
  const model = await cpu.open(signal);
  using dispatch = vi.spyOn(Worker.prototype, 'postMessage');
  dispatch.mockImplementationOnce(function(this: Worker) { void this.terminate(); });
  await expect(model.query('a', signal)).rejects.toThrow('MODEL_UNAVAILABLE');
  expect(() => model.budget.countTokens('a')).toThrow('MODEL_UNAVAILABLE');
  await model.release();
  const fresh = await cpu.open(signal);
  const answer = await fresh.query('a', signal);
  expect(fresh.similarity(answer, answer)).toBeCloseTo(1);
  await fresh.release();
});

it('rejects invalid native results and never propagates a diagnostic', async () => {
  const cpu = await cpuFixture();
  const lease = await cpu.open(signal);
  using dispatch = vi.spyOn(Worker.prototype, 'postMessage');
  for (const output of [
    { data: new Float32Array(2) },
    { dims: [2, 1], data: new Float32Array(2) },
    { dims: [1, 2], data: new Float32Array(2) },
    { dims: [1, 2], data: new Float32Array(2).fill(NaN) },
    { dims: [1, 2], data: new Uint8Array(2) },
  ]) {
    dispatch.mockImplementationOnce(function(this: Worker) { queueMicrotask(() => this.emit('message', output)); });
    await expect(lease.query('a', signal)).rejects.toThrow('MODEL_UNAVAILABLE');
  }
  dispatch.mockImplementationOnce(function(this: Worker) {
    queueMicrotask(() => this.emit('error', new Error('diagnostic')));
  });
  await expect(cpu.close()).rejects.toThrow('MODEL_UNAVAILABLE');
});
