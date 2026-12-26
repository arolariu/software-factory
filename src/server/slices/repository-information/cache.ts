import { LRUCache } from 'lru-cache';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { inspectTree, rebuildImported } from './adoption.js';
import { openLocalModel } from './embeddings.js';
import type { observe } from './operations.js';
import { prepareCorpus } from './ranking.js';
import { versions } from './snapshot.js';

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
  const model = await openLocalModel();
  const { counts: _counts, shards, ...metadata } = manifest.indexMetadata;
  if (canonicalJson(metadata) !== canonicalJson(versions(model))) throw new Error('INCOMPATIBLE');
  const local = adopted ? await rebuildImported(imported, {
    pin: ctx.pin, reader: ctx.reader, model, author: ctx.author, now: () => new Date(), prior: null,
  }, signal) : imported;
  const bytes = shards.reduce((n, s) => n + s.bytes, 1);
  return { model, bytes, corpus: prepareCorpus(local.files, model.descriptor.dimensions) };
}

export function snapshotCache() {
  const cache = new LRUCache<string, Awaited<ReturnType<typeof hydrate>>>({
    max: 4, maxSize: 80 * 1024 ** 2, sizeCalculation: value => value.bytes,
  });
  return {
    clear: () => cache.clear(),
    async get(ctx: Context, head: string, adopted: boolean, signal: AbortSignal) {
      const key = handle(ctx);
      const cached = cache.get(key);
      if (cached) return cached;
      const value = await hydrate(ctx, head, adopted, signal);
      signal.throwIfAborted();
      cache.set(key, value);
      return value;
    },
  };
}
