import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import threads from 'node:worker_threads';

// Fail even on an optional request whose error the library would swallow.
globalThis.fetch = Socket.prototype.connect = () => process.exit(1);
const stage = threads.isMainThread ? `${pathToFileURL(realpathSync(process.argv[3]))}/` : threads.workerData.stage;
let opening = !threads.isMainThread;
registerHooks({
  resolve(name, context, next) {
    if (!opening && (name === '@huggingface/transformers' || name === 'onnxruntime-node')) {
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
      super(file, { ...options, execArgv: ['--import', import.meta.url], workerData: { stage } });
      workers++;
    }
  };
  syncBuiltinESMExports();
  const { openLocalModel, closeLocalModel } = await import(pathToFileURL(entry).href);
  const notice = readFileSync(join(dirname(entry), '../../models/NOTICE.txt'), 'utf8');
  const signal = AbortSignal.timeout(30_000);
  opening = true;
  const model = await openLocalModel();
  try {
    assert.ok(notice.includes(model.descriptor.modelId) && notice.includes(model.descriptor.modelRevision));
    const text = 'Bibliothèque 图书馆';
    const [passage] = await model.embed([text], signal);
    const query = await model.query(text, signal);
    assert.equal(workers, 1);
    assert.ok(query.length === 384 && passage.length === 384 && model.similarity(query, passage) > 0.999);
  } finally {
    await closeLocalModel();
  }
  console.log('Offline multilingual embedding passed');
}
