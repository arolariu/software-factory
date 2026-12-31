import { randomUUID } from 'node:crypto';
import { rebuildImported } from './adoption.js';
import { collectInventory, groupId, selectInventory } from './inventory.js';
import { inspectSnapshot, type observe, withEncoder } from './operations.js';
import { maxCorpusBytes, prepareCorpus } from './retrieval.js';
import { EvidenceFailure, grantBytes, queryGrants } from './selection.js';
import type { informationStore } from './store.js';
import type { Corpus, SnapshotKey } from './types.js';

type Context = Awaited<ReturnType<typeof observe>> & {
  store: ReturnType<typeof informationStore>;
  head: string;
  adopted: boolean;
  groups: readonly string[];
  check(): void;
  verify(): Promise<void>;
};

const maxSnapshots = 4;
const maxWaiters = 8;

async function verifyAdoption(ctx: Context, prior: NonNullable<ReturnType<typeof inspectSnapshot>['prior']>, signal: AbortSignal) {
  const { pin, reader, author, check } = ctx;
  const inventory = await collectInventory(reader, pin, signal, undefined, ctx.formats);
  check();
  const approved = new Set(ctx.groups);
  const positions = inventory.groups.filter(group => approved.has(groupId(group))).map(group => group.position);
  const selected = selectInventory(inventory, positions);
  await withEncoder(ctx, signal, check, encoder => rebuildImported(prior, {
    pin, reader, author, encoder, packs: ctx.packs, prior: null, inventory: selected, now: () => new Date(),
  }, signal, check));
}

async function hydrate(ctx: Context, head: string, adopted: boolean, signal: AbortSignal) {
  const tree = await ctx.git.readTree(head, signal);
  ctx.check();
  const { author } = await ctx.git.commit(head);
  ctx.check();
  const { prior, admitted } = inspectSnapshot(ctx.store, ctx, tree, author, 'UNVERIFIED');
  if (!prior) throw new Error('INCOMPATIBLE');
  if (!admitted) throw new Error('UNVERIFIED');
  const { source, indexMetadata } = prior.manifest;
  if (source.ref !== ctx.pin.ref || source.commit !== ctx.pin.commit) throw new Error('STALE');
  if (adopted) await verifyAdoption(ctx, prior, signal);
  ctx.check();
  // Graph 5 stored only label offsets, so only a whole-file passage proves the definition is present.
  if (indexMetadata.graphVersion === 5) {
    for (const shard of prior.files) {
      const [first] = shard.records;
      if (first?.kind === 'section' && (first.start !== 0 || first.end !== shard.file.size)) {
        shard.edges = shard.edges.filter(edge => edge.kind !== 'link');
      }
    }
  }
  return prepareCorpus(prior.files, indexMetadata.embedding.dimensions);
}

interface Entry {
  snapshot: string;
  corpus: Corpus;
  grants: ReturnType<typeof queryGrants>;
  queryRevision: string | null;
  borrowers: number;
  retired: boolean;
}

// Eviction removes eligibility immediately, not the cost of a live borrower.
function pool() {
  const available = new Map<SnapshotKey, Entry>();
  let count = 0;
  let used = 0;
  function dispose(entry: Entry) {
    if (entry.borrowers || !entry.retired) return;
    count--;
    used -= entry.corpus.bytes + grantBytes;
    entry.corpus.close();
  }
  function retire(key: SnapshotKey, entry: Entry) {
    available.delete(key);
    entry.grants.clear();
    entry.retired = true;
    dispose(entry);
  }
  function victims(bytes: number) {
    if (bytes > maxCorpusBytes) throw new Error('LIMIT_EXCEEDED');
    const idle: [SnapshotKey, Entry][] = [];
    let projected = used + bytes;
    for (const [key, entry] of available) {
      if (count - idle.length < maxSnapshots && projected <= maxCorpusBytes) break;
      if (entry.borrowers) continue;
      idle.push([key, entry]);
      projected -= entry.corpus.bytes + grantBytes;
    }
    if (count - idle.length >= maxSnapshots || projected > maxCorpusBytes) throw new Error('CACHE_UNAVAILABLE');
    return idle;
  }
  function borrow(key: SnapshotKey, entry: Entry) {
    available.delete(key);
    available.set(key, entry);
    entry.borrowers++;
    let released = false;
    return {
      corpus: entry.corpus, snapshot: entry.snapshot, grants: entry.grants,
      [Symbol.dispose]() {
        if (released) return;
        released = true;
        entry.borrowers--;
        dispose(entry);
      },
    };
  }
  return {
    keys: () => available.keys(),
    clear(id?: string, cacheKey?: SnapshotKey) {
      for (const [key, entry] of available) {
        if ((!id || key.id === id) && (!cacheKey || key === cacheKey)) retire(key, entry);
      }
    },
    revoke(id: string) {
      for (const [key, entry] of available) if (key.id === id) entry.grants.clear();
    },
    get(key: SnapshotKey, queryRevision: string | null) {
      const entry = available.get(key);
      if (entry && entry.queryRevision !== queryRevision) {
        entry.grants.clear();
        entry.queryRevision = queryRevision;
      }
      return entry && borrow(key, entry);
    },
    victims,
    put(key: SnapshotKey, ctx: Context, corpus: Corpus) {
      ctx.check();
      for (const [victim, entry] of victims(corpus.bytes + grantBytes)) retire(victim, entry);
      // A cleared handle must not spring back to life if the same grant is restored.
      const snapshot = randomUUID();
      count++;
      used += corpus.bytes + grantBytes;
      return borrow(key, { corpus, snapshot, grants: queryGrants(), queryRevision: ctx.queryRevision, borrowers: 0, retired: false });
    },
  };
}

export function snapshotCache() {
  const cache = pool();
  const waiting = new Set<() => void>();
  let busy = false;
  function wait(signal: AbortSignal) {
    if (waiting.size >= maxWaiters) throw new Error('CACHE_UNAVAILABLE');
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    function cancel() {
      waiting.delete(resume);
      reject(signal.reason);
    }
    function resume() {
      signal.removeEventListener('abort', cancel);
      resolve();
    }
    waiting.add(resume);
    signal.addEventListener('abort', cancel, { once: true });
    return promise;
  }
  async function get(key: SnapshotKey, ctx: Context, signal: AbortSignal, warmOnly = false) {
    signal.throwIfAborted();
    const ready = cache.get(key, ctx.queryRevision);
    if (ready) return ready;
    if (warmOnly) throw new EvidenceFailure('UNVERIFIED');
    const queued = busy;
    if (queued) await wait(signal);
    busy = true;
    try {
      signal.throwIfAborted();
      if (queued) await ctx.verify();
      const existing = cache.get(key, ctx.queryRevision);
      if (existing) return existing;
      // Do not revoke idle grants until the new corpus has passed verification.
      cache.victims(0);
      const corpus = await hydrate(ctx, ctx.head, ctx.adopted, signal);
      try {
        await ctx.verify();
        return cache.put(key, ctx, corpus);
      } catch (error) {
        corpus.close();
        throw error;
      }
    } finally {
      // Hand off only after active work and disposal settle, even on abort.
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next();
      } else busy = false;
    }
  }
  return { get, clear: cache.clear, revoke: cache.revoke, keys: cache.keys };
}
