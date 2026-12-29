import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { isMainThread, Worker, workerData } from 'node:worker_threads';

if (!isMainThread) {
  // The worker has its own loader. Do not let a development checkout mask missing production packages.
  registerHooks({
    resolve(name, context, next) {
      const found = next(name, context);
      if (found.url.startsWith('file:') && !found.url.startsWith(workerData.stage)) throw new Error(`${name} is not in the stage`);
      return found;
    },
  });
} else {
  const stage = `${pathToFileURL(realpathSync(process.argv[3]))}/`;
  const id = 'a'.repeat(64);
  const source = createHash('sha256').update('view.tsx').digest('hex');
  const inputs = [
    { path: 'api.ts', text: 'export function run() {}', targets: [{ start: 16, end: 19, id }] },
    { path: 'view.tsx', text: 'import {run} from "./api.ts"; run();', targets: [] },
  ];
  const worker = new Worker(resolve(process.argv[2]), {
    workerData: { inputs, version: '6.0.3', stage }, execArgv: ['--import', import.meta.url],
  });
  try {
    const [result] = await once(worker, 'message', { signal: AbortSignal.timeout(30_000) });
    assert.deepEqual(result, { references: [{ source, start: 30, end: 33, state: 'resolved', target: id }] });
  } finally {
    await worker.terminate();
  }
}
