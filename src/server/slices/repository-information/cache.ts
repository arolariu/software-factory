import { randomUUID } from 'node:crypto';
import pLimit from 'p-limit';
import { rebuildImported } from './adoption.js';
import { collectInventory, groupId, selectInventory } from './inventory.js';
import { inspectSnapshot, type observe, openEncoder } from './operations.js';
import { prepareCorpus } from './retrieval.js';
import type { informationStore } from './store.js';
import type { Corpus } from './types.js';

type Context = Awaited<ReturnType<typeof observe>> & {
  store: ReturnType<typeof informationStore>;
  cacheKey: string;
  groups: readonly string[];
  check(): void;
  verify(): Promise<void>;
};

const maxSnapshots = 4;
const maxBytes = 80 * 1024 ** 2;

async function verifyAdoption(ctx: Context, prior: NonNullable<ReturnType<typeof inspectSnapshot>['prior']>, signal: AbortSignal) {
  const { pin, reader, author, check } = ctx;
  const inventory = await collectInventory(reader, pin, signal);
  check();
  const approved = new Set(ctx.groups);
  const positions = inventory.groups.filter(group => approved.has(groupId(group))).map(group => group.position);
  const selected = selectInventory(inventory, positions);
  const encoder = await openEncoder(ctx, signal, check);
  await rebuildImported(prior, {
    pin, reader, author, encoder, prior: null, inventory: selected, now: () => new Date(),
  }, signal, check);
}

async function hydrate(ctx: Context, head: string, adopted: boolean, signal: AbortSignal) {
  const tree = await ctx.git.readTree(head);
  ctx.check();
  const { author } = await ctx.git.commit(head);
  ctx.check();
  const { prior, admitted } = inspectSnapshot(ctx.store, ctx, tree, author);
  if (!prior) throw new Error('INCOMPATIBLE');
  if (!admitted) throw new Error('UNVERIFIED');
  const { source, indexMetadata } = prior.manifest;
  if (source.ref !== ctx.pin.ref || source.commit !== ctx.pin.commit) throw new Error('STALE');
  if (adopted) await verifyAdoption(ctx, prior, signal);
  ctx.check();
  let serialized = 0;
  for (const text of tree.values()) serialized += Buffer.byteLength(text);
  const corpus = prepareCorpus(prior.files, indexMetadata.embedding.dimensions);
  return { corpus, bytes: serialized + corpus.bytes };
}

interface Entry {
  id: string;
  snapshot: string;
  corpus: Corpus;
  bytes: number;
  borrowers: number;
  retired: boolean;
}

// Eviction removes eligibility immediately, not the cost of a live borrower.
function pool() {
  const available = new Map<string, Entry>();
  let count = 0;
  let used = 0;
  function dispose(entry: Entry) {
    if (entry.borrowers || !entry.retired) return;
    count--;
    used -= entry.bytes;
    entry.corpus.close();
  }
  function retire(key: string, entry: Entry) {
    available.delete(key);
    entry.retired = true;
    dispose(entry);
  }
  function makeRoom(bytes: number) {
    if (bytes > maxBytes) throw new Error('LIMIT_EXCEEDED');
    const fits = () => count < maxSnapshots && used + bytes <= maxBytes;
    for (const [key, entry] of available) {
      if (fits()) return;
      if (!entry.borrowers) retire(key, entry);
    }
    if (!fits()) throw new Error('CACHE_UNAVAILABLE');
  }
  function borrow(key: string, entry: Entry) {
    available.delete(key);
    available.set(key, entry);
    entry.borrowers++;
    let released = false;
    return {
      corpus: entry.corpus, snapshot: entry.snapshot,
      [Symbol.dispose]() {
        if (released) return;
        released = true;
        entry.borrowers--;
        dispose(entry);
      },
    };
  }
  return {
    clear(id?: string) {
      for (const [key, entry] of available) if (!id || entry.id === id) retire(key, entry);
    },
    get(key: string) {
      const entry = available.get(key);
      return entry && borrow(key, entry);
    },
    makeRoom,
    put(ctx: Context, data: Awaited<ReturnType<typeof hydrate>>) {
      ctx.check();
      makeRoom(data.bytes);
      // A cleared handle must not spring back to life if the same grant is restored.
      const snapshot = randomUUID();
      count++;
      used += data.bytes;
      return borrow(ctx.cacheKey, { ...data, id: ctx.id, snapshot, borrowers: 0, retired: false });
    },
  };
}

export function snapshotCache() {
  const cache = pool();
  const build = pLimit(1);
  async function get(ctx: Context, head: string, adopted: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    const ready = cache.get(ctx.cacheKey);
    if (ready) return ready;
    // A queued caller can leave immediately. Once running, its own hydration
    // keeps the lane until all work (including native disposal) has settled.
    const queued = build.activeCount > 0 || build.pendingCount > 0;
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    const work = build(async () => {
      signal.removeEventListener('abort', cancel);
      signal.throwIfAborted();
      if (queued) await ctx.verify();
      const existing = cache.get(ctx.cacheKey);
      if (existing) return existing;
      cache.makeRoom(0);
      const data = await hydrate(ctx, head, adopted, signal);
      try {
        await ctx.verify();
        return cache.put(ctx, data);
      } catch (error) {
        data.corpus.close();
        throw error;
      }
    });
    return Promise.race([work, cancelled.promise]);
  }
  return { get, clear: cache.clear };
}
