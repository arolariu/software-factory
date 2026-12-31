import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as embeddings from './embeddings.js';
import { reserveCpu } from './encoder.test-helper.js';
import { fixtureBytes, fixtureModel } from './fixture-model.test-helper.js';
import { packStore } from './packs.js';

const signal = new AbortController().signal;
const cls = fixtureModel('cls'), mean = fixtureModel('mean');

async function installed() {
  await reserveCpu();
  await mkdir('.tsbuildinfo', { recursive: true });
  const root = await mkdtemp(resolve('.tsbuildinfo', 'cpu-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const store = packStore(root, async url => new Response(new Uint8Array(fixtureBytes.get(
    cls.files.find(file => file.url === url)!.name)!)), [cls, mean]);
  await store.install(await store.plan([cls, mean]), signal);
  const runtime = embeddings.createEmbeddingRuntime(store);
  onTestFinished(() => runtime.close());
  return { runtime, store, root };
}

it('does not encode another repository against the old model', async () => {
  const { runtime, store } = await installed();
  const a = await runtime.open(cls, signal);
  const b = runtime.open(mean, signal);
  const first = await a.query('b', signal);
  expect(first[0]).toBeCloseTo(5 / Math.sqrt(26));
  await expect(store.remove(cls.files[0]!)).rejects.toThrow('PACK_BUSY');
  await a.release();
  await a.release();
  const next = await b;
  await expect(a.query('b', signal)).rejects.toThrow('MODEL_UNAVAILABLE');
  expect(() => a.budget.countTokens('a')).toThrow('MODEL_UNAVAILABLE');
  const vectors = await next.encode(['a', 'a b b'], signal);
  // [CLS] a a [SEP] = 13/4; right padding token 100 must not contribute.
  expect(vectors[0]![0]).toBeCloseTo(13 / Math.hypot(13, 4));
  expect((await next.query('a', signal))[0]).toBeCloseTo(14 / Math.hypot(14, 4));
  await next.release();
  await store.remove(cls.files[0]!);
  await expect(runtime.open(mean, signal)).rejects.toThrow('MODEL_UNAVAILABLE');
});

it('verifies every warm lease, drops damaged files and never reopens after stop', async () => {
  const { root, runtime, store } = await installed();
  const lease = await runtime.open(mean, signal);
  await lease.release();
  const file = mean.files.at(-1)!;
  await writeFile(join(root, (await readdir(root))[0]!, file.sha256), Buffer.alloc(file.bytes));
  await expect(runtime.open(mean, signal)).rejects.toThrow('MODEL_UNAVAILABLE');
  for (const pin of mean.files) await store.remove(pin);
  await runtime.close();
  await expect(runtime.open(cls, signal)).rejects.toThrow('MODEL_UNAVAILABLE');
});

it('bounds queued opens, retaining the current worker for repeated opens of one recipe', async () => {
  const { runtime } = await installed();
  const started = vi.fn();
  process.on('worker', started);
  onTestFinished(() => { process.off('worker', started); });
  const first = await runtime.open(cls, signal);
  const waiting = Array.from({ length: 8 }, () => runtime.open(cls, signal));
  await expect(runtime.open(mean, signal)).rejects.toThrow('MODEL_UNAVAILABLE');
  await first.release();
  for (const pending of waiting) await (await pending).release();
  expect(started).toHaveBeenCalledOnce();
});

async function cancelEight(submit: (signal: AbortSignal) => Promise<unknown>) {
  for (let i = 0; i < 8; i++) {
    const cancel = new AbortController();
    const waiting = submit(cancel.signal);
    cancel.abort();
    await expect(waiting).rejects.toBe(cancel.signal.reason);
  }
}

it('reclaims cancelled open slots before the current lease is released', async () => {
  const { runtime } = await installed();
  const first = await runtime.open(cls, signal);
  await cancelEight(abort => runtime.open(mean, abort));
  const waiting = runtime.open(cls, signal);
  const [next] = await Promise.all([waiting, first.release()]);
  expect((await next.query('b', signal))[0]).toBeCloseTo(5 / Math.sqrt(26));
  await next.release();
});

it('reclaims cancelled inference slots while a native call is still running', async () => {
  const { runtime } = await installed();
  const lease = await runtime.open(cls, signal);
  const submitted = Promise.withResolvers<() => void>();
  const send = Worker.prototype.postMessage;
  using dispatch = vi.spyOn(Worker.prototype, 'postMessage');
  dispatch.mockImplementationOnce(function(this: Worker, request) { submitted.resolve(() => send.call(this, request)); });
  const active = lease.query('a', signal);
  const resume = await submitted.promise;
  let results;
  try {
    await cancelEight(abort => lease.encode(['a'], abort));
    results = Promise.allSettled(Array.from({ length: 9 }, () => lease.query('b', signal)));
    expect(dispatch).toHaveBeenCalledOnce();
  } finally { resume(); await active; }
  const replies = await results;
  expect(replies.filter(reply => reply.status === 'fulfilled')).toHaveLength(8);
  expect(replies[8]).toMatchObject({ status: 'rejected', reason: new Error('MODEL_UNAVAILABLE') });
  expect(dispatch).toHaveBeenCalledTimes(9);
  await lease.release();
});

it('releases a partially opened worker and all file leases when the tokenizer is invalid', async () => {
  await reserveCpu();
  const release = vi.fn();
  const runtime = embeddings.createEmbeddingRuntime({
    async lease(file) {
      const source = file.name === 'tokenizer.json' ? Buffer.from('null') : fixtureBytes.get(file.name)!;
      const bytes = Buffer.alloc(source.length);
      source.copy(bytes);
      return { bytes, release };
    },
  });
  onTestFinished(runtime.close);
  await expect(runtime.open(mean, signal)).rejects.toThrow('MODEL_UNAVAILABLE');
  expect(release).toHaveBeenCalledTimes(mean.files.length);
});

it('counts prefixes and specials exactly and keeps batches file-local under concurrent query traffic', async () => {
  const { runtime } = await installed();
  const lease = await runtime.open(mean, signal);
  const full = 'a '.repeat(509), overflow = `${full}b`;
  expect(lease.budget.countTokens(full)).toBe(512);
  expect(lease.budget.countTokens(overflow)).toBe(513);
  await expect(lease.query(overflow, signal)).rejects.toThrow('LIMIT_EXCEEDED');
  await expect(lease.encode(['a', overflow], signal)).rejects.toThrow('LIMIT_EXCEEDED');
  await expect(lease.encode(Array<string>(65).fill('a'), signal)).rejects.toThrow('LIMIT_EXCEEDED');
  const texts = Array<string>(33).fill('a');
  using dispatch = vi.spyOn(Worker.prototype, 'postMessage');
  await Promise.all([lease.encode(texts, signal), lease.query(full, signal)]);
  expect(dispatch.mock.calls.map(([batch]) => batch.input_ids.length)).toEqual([16, 16, 1, 1]);
  expect(await lease.encode([], signal)).toEqual([]);
  await lease.release();
});

it('cancels queued opens and pending batches immediately, then drains a native call on shutdown', async () => {
  const { runtime, store } = await installed();
  const lease = await runtime.open(cls, signal);
  const abort = new AbortController();
  const waiting = runtime.open(mean, abort.signal);
  abort.abort();
  await expect(waiting).rejects.toBe(abort.signal.reason);
  const submitted = Promise.withResolvers<() => void>();
  const send = Worker.prototype.postMessage;
  using dispatch = vi.spyOn(Worker.prototype, 'postMessage');
  dispatch.mockImplementationOnce(function(this: Worker, request) { submitted.resolve(() => send.call(this, request)); });
  const draining = lease.encode(Array<string>(17).fill('a'), signal);
  const resume = await submitted.promise;
  const cancel = new AbortController();
  const queued = lease.query('a', cancel.signal);
  cancel.abort();
  await expect(queued).rejects.toBe(cancel.signal.reason);
  const second = runtime.open(mean, signal);
  const closing = runtime.close();
  await expect(second).rejects.toThrow('MODEL_UNAVAILABLE');
  await expect(store.remove(cls.files[0]!)).rejects.toThrow('PACK_BUSY');
  resume();
  await expect(draining).rejects.toThrow('MODEL_UNAVAILABLE');
  await closing;
  await store.remove(cls.files[0]!);
  expect(dispatch.mock.calls.filter(([request]) => request !== 'dispose')).toHaveLength(1);
});
