import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { snapshotCache } from './cache.js';
import { bindingDigest } from './discovery.js';
import { contextChange, failure, knownHead, observe, requireBinding, scopeOf } from './operations.js';
import type { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

type Context = Awaited<ReturnType<typeof observe>>;
type Store = ReturnType<typeof informationStore>;
type ActiveRead = { id: string; controller: AbortController; cacheKey?: string };

function denied(error: unknown) {
  return failure(error) === 'ACCESS_DENIED' || (error instanceof ApiFailure &&
    ['AUTH_REQUIRED', 'GRANT_REAUTH_REQUIRED', 'NOT_FOUND'].includes(error.code));
}

function rejectedSnapshot(error: Error) {
  if (error instanceof ApiFailure) {
    return ['ACCESS_UNVERIFIED', 'LOCAL_GIT_CHANGED', 'LOCAL_GIT_DRIFT', 'LOCAL_GIT_UNSAFE'].includes(error.code);
  }
  return [
    'STALE', 'BUILDING', 'NOT_INDEXED', 'UNVERIFIED', 'HEAD_CHANGED', 'SOURCE_CHANGED', 'FOREIGN_BRANCH',
    'INCOMPATIBLE', 'MODEL_UNAVAILABLE', 'Repository binding changed', 'Invalid source ref', 'Source ref changed',
  ].includes(error.message);
}

function admission(deps: InformationDeps, store: Store, ctx: Context) {
  requireBinding(deps, ctx);
  const pending = store.pending(ctx.key);
  if (pending) throw new Error(pending.state === 'sent' ? 'UNVERIFIED' : 'BUILDING');
  if (!ctx.head && !store.published(ctx.key)) throw new Error('NOT_INDEXED');
  const receipt = knownHead(store, ctx);
  if (!ctx.head || !receipt?.digest || !receipt.scopeDigest) throw new Error('UNVERIFIED');
  const scope = scopeOf(store, ctx);
  if (!scope.groups.length || receipt.scopeDigest !== scope.digest) throw new Error('UNVERIFIED');
  if (receipt.source !== ctx.pin.commit) throw new Error('STALE');
  const cacheKey = sha256Hex(canonicalJson([bindingDigest(ctx), ctx.author, scope.digest, receipt.sequence,
    receipt.digest, receipt.adopted, ctx.embedding.descriptor]));
  return { cacheKey, groups: scope.groups, head: ctx.head, adopted: !!receipt.adopted };
}

async function checked(deps: InformationDeps, store: Store, owner: Requester, id: string, signal: AbortSignal) {
  const observed = await observe(deps, undefined, owner, id, signal);
  const trust = admission(deps, store, observed);
  const ctx = { ...observed, ...trust, store, check, verify };
  const descriptor = canonicalJson(ctx.embedding.descriptor);
  function check() {
    signal.throwIfAborted();
    if (descriptor !== canonicalJson(deps.embedding.descriptor)) throw new Error('INCOMPATIBLE');
    if (admission(deps, store, ctx).cacheKey !== trust.cacheKey) throw new Error('UNVERIFIED');
  }
  async function verify() {
    check();
    const fresh = await observe(deps, undefined, owner, id, signal);
    const change = contextChange(ctx, fresh);
    if (change === 'ACCESS_DENIED') throw new ApiFailure('ACCESS_DENIED');
    if (change) throw new Error('STALE');
    check();
    // Cold adoption preloads source blobs. Lend only the clean reader from
    // the final observation, not the one that rebuilt the index.
    ctx.reader = fresh.reader;
  }
  return ctx;
}

export function evidenceReader(deps: InformationDeps, store: Store) {
  const cache = snapshotCache();
  const active = new Set<ActiveRead>();
  function invalidate(id: string | undefined, cacheKey: string | undefined, reason: unknown) {
    cache.clear(id, cacheKey);
    for (const request of active) {
      if ((!id || request.id === id) && (!cacheKey || request.cacheKey === cacheKey)) request.controller.abort(reason);
    }
  }
  function clear(id?: string) {
    invalidate(id, undefined, id ? new ApiFailure('ACCESS_DENIED') : undefined);
  }
  function knownKeys(id: string) {
    const keys = new Set(cache.keys(id));
    for (const read of active) {
      if (read.id === id && read.cacheKey) keys.add(read.cacheKey);
    }
    return keys;
  }
  async function current(owner: Requester, id: string, signal: AbortSignal) {
    // A rejected admission can disprove existing evidence, not a newer read
    // that obtained its own binding while this observation was in flight.
    const previous = knownKeys(id);
    const request: ActiveRead = { id, controller: new AbortController() };
    active.add(request);
    signal = AbortSignal.any([signal, request.controller.signal]);
    let borrowed: Disposable | undefined;
    function release() {
      active.delete(request);
      borrowed?.[Symbol.dispose]();
      borrowed = undefined;
    }
    function failed(error: unknown, priorKeys?: ReadonlySet<string>): never {
      if (!signal.aborted) {
        request.controller.abort(error);
        if (denied(error)) clear(id);
        else if (error instanceof Error && rejectedSnapshot(error)) {
          if (request.cacheKey) invalidate(id, request.cacheKey, error);
          // An incompatible descriptor gives the failed hydration a different key.
          if (priorKeys && (!request.cacheKey || error.message === 'INCOMPATIBLE')) {
            for (const key of priorKeys) invalidate(id, key, error);
          }
        }
      }
      throw error;
    }
    try {
      const ctx = await checked(deps, store, owner, id, signal);
      request.cacheKey = ctx.cacheKey;
      const data = await cache.get(ctx, ctx.head, ctx.adopted, signal);
      borrowed = data;
      ctx.check();
      return {
        ctx, signal, corpus: data.corpus, snapshot: data.snapshot, [Symbol.dispose]: release,
        async verify() {
          if (!active.has(request)) throw new Error('UNVERIFIED');
          try {
            await ctx.verify();
          } catch (error) {
            failed(error);
          }
        },
      };
    } catch (error) {
      release();
      return failed(error, previous);
    }
  }
  return { current, clear, stop: () => clear() };
}
