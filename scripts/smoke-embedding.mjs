import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import threads from 'node:worker_threads';
import { fixtureBytes, fixtureModel } from '../src/server/slices/repository-information/fixture-model.test-helper.ts';

// Fail even on an optional request whose error the library would swallow.
globalThis.fetch = Socket.prototype.connect = () => process.exit(1);
const stage = threads.isMainThread ? `${pathToFileURL(realpathSync(process.argv[3]))}/` : threads.workerData.stage;
let opening = !threads.isMainThread;
registerHooks({
  resolve(name, context, next) {
    if (!opening && (name === '@huggingface/tokenizers' || name === 'onnxruntime-node')) {
      throw new Error('Importing the server must not load the native encoder');
    }
    const found = next(name, context);
    if (found.url.startsWith('file:') && !found.url.startsWith(stage)) throw new Error(`${name} is not in the product`);
    return found;
  },
});

if (threads.isMainThread) {
  // The adapter gives the worker its own empty environment and loader. Guard that realm too.
  const entry = realpathSync(process.argv[2]);
  let workers = 0;
  threads.Worker = class extends threads.Worker {
    constructor(file, options) {
      assert.ok(opening);
      assert.equal(realpathSync(file), join(dirname(entry), 'inference-worker.js'));
      super(file, { ...options, execArgv: ['--import', import.meta.url], workerData: { ...options.workerData, stage } });
      workers++;
    }
  };
  syncBuiltinESMExports();
  const { createEmbeddingRuntime } = await import(pathToFileURL(entry).href);
  const server = join(dirname(entry), '../..');
  assert.ok(!existsSync(join(server, 'models')));
  const notice = readFileSync(join(server, 'INFERENCE-NOTICES.txt'), 'utf8');
  assert.ok(notice.includes('Microsoft Corporation') && notice.includes('IBM') && notice.includes('hotchpotch'));
  const cpu = createEmbeddingRuntime({
    async lease(file) {
      return { bytes: Buffer.from(new Uint8Array(fixtureBytes.get(file.name)).buffer), release() {} };
    },
  });
  const signal = AbortSignal.timeout(30_000);
  opening = true;
  try {
    const model = await cpu.open(fixtureModel('mean'), signal);
    const [passage] = await model.encode(['b', 'a b b'], signal);
    const query = await model.query('a', signal);
    assert.equal(workers, 1);
    assert.ok(Math.abs(query[0] - 14 / Math.hypot(14, 4)) < 1e-6);
    assert.deepEqual(query, passage);
    await model.release();
  } finally {
    await cpu.close();
  }
  console.log('Offline CPU inference passed without weights');
}
