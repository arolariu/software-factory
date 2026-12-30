import { isFloat32Array } from 'node:util/types';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { snapshotCache } from './cache.js';
import { bindingDigest } from './discovery.js';
import { contextChange, failure, knownHead, observe, openEncoder, requireBinding, scopeOf } from './operations.js';
import { checkedExclusions, retrieve } from './retrieval.js';
import { EvidenceFailure, readSelection, selected } from './selection.js';
import type { informationStore } from './store.js';
import {
  SourceFailure, type CandidateResult, type Corpus, type EvidenceQuery, type EvidenceSelection, type InformationDeps,
  type ResolvedEvidence, type SnapshotKey,
} from './types.js';

type Context = Awaited<ReturnType<typeof observe>>;
type Store = ReturnType<typeof informationStore>;
type ActiveRead = { id: string; controller: AbortController; cacheKey?: SnapshotKey };

function denied(error: unknown) {
  return failure(error) === 'ACCESS_DENIED' || (error instanceof ApiFailure &&
    ['AUTH_REQUIRED', 'GRANT_REAUTH_REQUIRED', 'NOT_FOUND'].includes(error.code));
}

function rejectedSnapshot(error: Error) {
  if (error instanceof SourceFailure) return true;
  if (error instanceof ApiFailure) {
    return ['ACCESS_UNVERIFIED', 'LOCAL_GIT_CHANGED', 'LOCAL_GIT_DRIFT', 'LOCAL_GIT_UNSAFE'].includes(error.code);
  }
  return [
    'STALE', 'BUILDING', 'NOT_INDEXED', 'UNVERIFIED', 'HEAD_CHANGED', 'SOURCE_CHANGED', 'FOREIGN_BRANCH',
    'INCOMPATIBLE', 'MODEL_UNAVAILABLE',
  ].includes(error.message);
}

function queryFailure(error: unknown, signal: AbortSignal): NonNullable<CandidateResult['reason']> {
  if (signal.aborted) return signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'CANCELLED';
  if (error instanceof SourceFailure || error instanceof EvidenceFailure) return error.code;
  if (denied(error)) return 'ACCESS_DENIED';
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'CANCELLED';
    if (error instanceof ApiFailure && rejectedSnapshot(error)) return 'UNVERIFIED';
    switch (error.message) {
      case 'BUILDING': case 'NOT_INDEXED': case 'STALE': return error.message;
    }
  }
  return failure(error)!;
}

function checkedQuery(query: EvidenceQuery): EvidenceQuery {
  const limit = query.limit ?? 8;
  if (query.text.length > 8192 || !Number.isInteger(limit) || limit < 1 || (query.expanded?.length ?? 0) > 32 ||
    query.expanded?.some(term => term.length > 128)) throw new ApiFailure('INVALID_REQUEST');
  const excluded = checkedExclusions(query.excluded);
  return { text: query.text, limit, expanded: query.expanded?.slice() ?? [], excluded };
}

async function discover(ctx: Awaited<ReturnType<typeof checked>>, corpus: Corpus, query: EvidenceQuery, signal: AbortSignal) {
  if (!corpus.entries.length || !query.text.trim()) return [];
  const encoder = await openEncoder(ctx, signal, ctx.check);
  if (encoder.budget.countTokens(query.text) > encoder.budget.maxTokens) throw new Error('LIMIT_EXCEEDED');
  const vector = await encoder.query(query.text, signal);
  ctx.check();
  if (!isFloat32Array(vector) || vector.length !== ctx.embedding.descriptor.dimensions ||
      !vector.every(Number.isFinite) || Math.abs(Math.hypot(...vector) - 1) > 1e-5) throw new Error('MODEL_UNAVAILABLE');
  return retrieve(corpus, query, vector, encoder.similarity, signal);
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
  const descriptor = canonicalJson(observed.embedding.descriptor);
  const ctx = { ...observed, ...trust, descriptor, store, check, verify };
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
  function invalidate(id: string | undefined, cacheKey: SnapshotKey | undefined, reason: unknown) {
    cache.clear(id, cacheKey);
    for (const request of active) {
      if ((!id || request.id === id) && (!cacheKey || request.cacheKey === cacheKey)) request.controller.abort(reason);
    }
  }
  function clear(id?: string) {
    invalidate(id, undefined, id ? new ApiFailure('ACCESS_DENIED') : undefined);
  }
  function knownKeys(owner: Requester, id: string) {
    const keys = new Set(cache.keys());
    for (const read of active) {
      if (read.cacheKey && !read.controller.signal.aborted) keys.add(read.cacheKey);
    }
    return [...keys].filter(key => key.id === id && key.owner === owner.id);
  }
  function watch(owner: Requester, id: string) {
    const previous = knownKeys(owner, id);
    return {
      observed(ctx: Parameters<typeof bindingDigest>[0] & { author: string }) {
        if (!previous.length) return;
        const binding = bindingDigest(ctx);
        const principal = sha256Hex(ctx.author);
        for (const key of previous) {
          if (key.principal !== principal) invalidate(id, key, new Error('UNVERIFIED'));
          else if (key.binding !== binding) invalidate(id, key, new Error('STALE'));
        }
      },
      rejected(error: unknown) {
        if (denied(error) || (error instanceof Error && rejectedSnapshot(error))) {
          for (const key of previous) invalidate(id, key, error);
        }
      },
    };
  }
  async function current(owner: Requester, id: string, signal: AbortSignal, warmOnly = false) {
    // Capture identities, not just digests: an old observation must not
    // retire a new incarnation of the same binding after restoration.
    const previous = knownKeys(owner, id);
    const request: ActiveRead = { id, controller: new AbortController() };
    active.add(request);
    signal = AbortSignal.any([signal, request.controller.signal]);
    let borrowed: Disposable | undefined;
    function release() {
      active.delete(request);
      borrowed?.[Symbol.dispose]();
      borrowed = undefined;
    }
    function failed(error: unknown): never {
      // A caller cancellation must not mask a distinct, definitive provider denial.
      if (request.controller.signal.aborted || (signal.aborted && signal.reason === error)) throw signal.reason;
      if (!(error instanceof EvidenceFailure)) {
        request.controller.abort(error);
        if (denied(error) || (error instanceof Error && rejectedSnapshot(error))) {
          if (request.cacheKey) invalidate(id, request.cacheKey, error);
          else for (const key of previous) invalidate(id, key, error);
        }
      }
      throw error;
    }
    try {
      const ctx = await checked(deps, store, owner, id, signal);
      for (const key of previous) {
        if (key.digest !== ctx.cacheKey) invalidate(id, key, new Error(key.model === ctx.descriptor ? 'UNVERIFIED' : 'INCOMPATIBLE'));
      }
      request.cacheKey = knownKeys(owner, id).find(key => key.digest === ctx.cacheKey) ??
        { id, owner: owner.id, digest: ctx.cacheKey, model: ctx.descriptor,
          binding: bindingDigest(ctx), principal: sha256Hex(ctx.author) };
      const data = await cache.get(request.cacheKey, ctx, signal, warmOnly);
      borrowed = data;
      ctx.check();
      return {
        ctx, signal, corpus: data.corpus, snapshot: data.snapshot, grants: data.grants, failed, [Symbol.dispose]: release,
        check() {
          try {
            ctx.check();
          } catch (error) {
            failed(error);
          }
        },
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
      return failed(error);
    }
  }
  async function candidates(owner: Requester, id: string, input: EvidenceQuery, signal: AbortSignal): Promise<CandidateResult> {
    const query = checkedQuery(input);
    let count = 0;
    try {
      using lease = await current(owner, id, signal);
      const matches = await discover(lease.ctx, lease.corpus, query, lease.signal).catch(lease.failed);
      await lease.verify();
      lease.check();
      const reason = !lease.corpus.entries.length ? 'EMPTY' : matches.length ? null : 'NO_MATCH';
      const snapshot = lease.grants.issue(matches, query.excluded);
      count = matches.length;
      return { snapshot, reason, candidates: matches };
    } catch (error) {
      return { snapshot: null, reason: queryFailure(error, signal), candidates: [] };
    } finally {
      logEvent('debug', 'INFORMATION_CANDIDATES', { count });
    }
  }
  async function resolve(owner: Requester, id: string, input: EvidenceSelection, signal: AbortSignal): Promise<ResolvedEvidence> {
    const { snapshot, id: evidence } = input;
    if (typeof snapshot !== 'string' || snapshot.length !== 36) throw new ApiFailure('INVALID_REQUEST');
    const excluded = checkedExclusions(input.excluded);
    checkedExclusions([evidence]);
    let count = 0;
    try {
      using lease = await current(owner, id, signal, true);
      const grant = lease.grants.check(snapshot);
      const entry = await selected(lease.corpus, grant, { snapshot, id: evidence, excluded }, lease.signal);
      lease.check();
      lease.grants.check(snapshot);
      const result = await readSelection(lease.ctx, entry, snapshot, lease.signal).catch(lease.failed);
      await lease.verify();
      lease.check();
      lease.grants.check(snapshot);
      count = 1;
      return result;
    } catch (error) {
      throw new EvidenceFailure(queryFailure(error, signal));
    } finally {
      logEvent('debug', 'INFORMATION_RESOLUTION', { count });
    }
  }
  return { current, candidates, resolve, watch, clear, stop: () => clear() };
}
