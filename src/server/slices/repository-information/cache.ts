import { LRUCache } from 'lru-cache';
import pLimit from 'p-limit';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { inspectTree, rebuildImported } from './adoption.js';
import { openLocalModel } from './embeddings.js';
import type { observe } from './operations.js';
import { prepareCorpus } from './ranking.js';
import { compatible } from './snapshot.js';

type Context = Awaited<ReturnType<typeof observe>>;

export function handle(ctx: Context) {
  return sha256Hex(canonicalJson([ctx.owner.id, ctx.id, ctx.generation, ctx.key, ctx.pin, ctx.head]));
}

async function hydrate(ctx: Context, head: string, adopted: boolean, signal: AbortSignal) {
  const tree = await ctx.git.readTree(head);
  signal.throwIfAborted();
  const imported = inspectTree(tree, ctx.pin, (await ctx.git.commit(head)).author);
  const { manifest } = imported;
  if (manifest.source.commit !== ctx.pin.commit) throw new Error('STALE');
  if (!compatible(manifest)) throw new Error('INCOMPATIBLE');
  const model = await openLocalModel();
  const local = adopted ? await rebuildImported(imported, {
    pin: ctx.pin, reader: ctx.reader, model, author: ctx.author, now: () => new Date(), prior: null,
  }, signal) : imported;
  signal.throwIfAborted();
  const bytes = manifest.indexMetadata.shards.reduce((n, s) => n + s.bytes, 1);
  const corpus = prepareCorpus(local.files, model.descriptor.dimensions);
  let borrowers = 0;
  let retired = false;
  return {
    bytes: bytes + corpus.bytes,
    retire() {
      retired = true;
      if (!borrowers) corpus.close();
    },
    borrow() {
      borrowers++;
      return {
        model, corpus,
        [Symbol.dispose]() {
          borrowers--;
          if (!borrowers && retired) corpus.close();
        },
      };
    },
  };
}

export function snapshotCache() {
  // Serialize cold builds, then check again: queued callers can reuse the first
  // corpus without inheriting its request's cancellation or authorization.
  const build = pLimit(1);
  const cache = new LRUCache<string, Awaited<ReturnType<typeof hydrate>>>({
    max: 4, maxSize: 80 * 1024 ** 2, sizeCalculation: value => value.bytes,
    dispose: value => value.retire(),
  });
  return {
    clear: () => cache.clear(),
    async get(ctx: Context, head: string, adopted: boolean, signal: AbortSignal) {
      const key = handle(ctx);
      const cached = cache.get(key);
      if (cached) return cached.borrow();
      return build(async () => {
        signal.throwIfAborted();
        const ready = cache.get(key);
        if (ready) return ready.borrow();
        const value = await hydrate(ctx, head, adopted, signal);
        const lease = value.borrow();
        if (signal.aborted || value.bytes > cache.maxSize) value.retire();
        else cache.set(key, value);
        return lease;
      });
    },
  };
}
