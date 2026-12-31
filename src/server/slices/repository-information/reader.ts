import { isFloat32Array } from 'node:util/types';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { snapshotCache } from './cache.js';
import { bindingDigest } from './discovery.js';
import { recipes } from './model-catalog.js';
import { contextChange, failure, knownHead, observationState, observe, requireBinding, scopeOf, selectionFor, withEncoder } from './operations.js';
import { checkedRankingPolicy, defaultRankingPolicy, queryPolicyVersion, rank } from './ranking.js';
import { checkedExclusions, checkedRetrievalPolicy, maxReaders, retrievalChannels, retrieve } from './retrieval.js';
import { EvidenceFailure, readSelection, selected } from './selection.js';
import type { informationStore } from './store.js';
import {
  SourceFailure, type CandidateResult, type Corpus, type EvidenceCandidate, type EvidenceQuery, type EvidenceResult,
  type EvidenceSelection, type InformationDeps,
  type RankingAdapter, type RankingPolicy, type ResolvedEvidence, type RetrievalPolicy, type SnapshotKey,
} from './types.js';

type Context = Awaited<ReturnType<typeof observe>>;
type Store = ReturnType<typeof informationStore>;
type ActiveRead = { id: string; controller: AbortController; cacheKey?: SnapshotKey };

function searchReason(corpus: Corpus, matches: readonly EvidenceCandidate[], hits: EvidenceResult['hits']): EvidenceResult['reason'] {
  if (!corpus.entries.length) return 'EMPTY';
  if (!matches.length) return 'NO_MATCH';
  return hits.length ? null : 'BELOW_THRESHOLD';
}

function reportSearch(start: number, matches: readonly EvidenceCandidate[], result: EvidenceResult) {
  const counts = { exact: 0, lexical: 0, semantic: 0, graph: 0 };
  for (const match of matches) {
    for (const { channel } of match.observations) counts[channel]++;
  }
  logEvent('debug', 'INFORMATION_SEARCH', {
    duration_ms: performance.now() - start, outcome: result.reason ?? result.support,
    count: matches.length, selected: result.hits.length, 'search.rejected': result.rejected,
    'search.policy_version': result.queryPolicyVersion, 'search.exact': counts.exact,
    'search.lexical': counts.lexical, 'search.semantic': counts.semantic, 'search.graph': counts.graph,
  });
  return result;
}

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
  const { limit } = query;
  if (query.text.length > 8192 || (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) || (query.expanded?.length ?? 0) > 32 ||
    query.expanded?.some(term => term.length > 128)) throw new ApiFailure('INVALID_REQUEST');
  const excluded = checkedExclusions(query.excluded);
  return { text: query.text, ...(limit !== undefined && { limit }), expanded: query.expanded?.slice() ?? [], excluded };
}

async function discover(ctx: Awaited<ReturnType<typeof checked>>, corpus: Corpus, query: EvidenceQuery, signal: AbortSignal,
  policy: RetrievalPolicy, channels: typeof retrievalChannels) {
  if (!corpus.entries.length || !query.text.trim()) return [];
  if (!policy.semantic) return retrieve(corpus, query, signal, { policy, channels });
  return withEncoder(ctx, signal, ctx.check, async encoder => {
    if (!encoder.query || !encoder.similarity) throw new Error('MODEL_UNAVAILABLE');
    if (encoder.budget.countTokens(query.text) > encoder.budget.maxTokens) throw new Error('LIMIT_EXCEEDED');
    const vector = await encoder.query(query.text, signal);
    ctx.check();
    if (!isFloat32Array(vector) || vector.length !== ctx.embedding.descriptor.dimensions ||
        !vector.every(Number.isFinite) || Math.abs(Math.hypot(...vector) - 1) > 1e-5) throw new Error('MODEL_UNAVAILABLE');
    return retrieve(corpus, query, signal, { policy, channels, model: { vector, similarity: encoder.similarity } });
  });
}

function rankingModel(embedding: InformationDeps['embedding'], descriptor: string) {
  const { pack, ranking } = embedding;
  if (ranking) {
    if (pack || !ranking.matches(descriptor) || recipes.some(recipe => recipe.descriptor.modelId === embedding.descriptor.modelId)) {
      throw new EvidenceFailure('INCOMPATIBLE');
    }
    return ranking.model;
  }
  const selected = recipes.find(recipe => canonicalJson(recipe.descriptor) === descriptor);
  if (!selected || (pack && (pack.id !== selected.id || canonicalJson(pack.descriptor) !== descriptor))) {
    throw new EvidenceFailure('INCOMPATIBLE');
  }
  return selected.id;
}

class InvalidRanking extends ApiFailure {}

function checkedRanking(input: RankingPolicy | undefined, policy: RetrievalPolicy | undefined, adapter?: RankingAdapter) {
  if (input === undefined) return;
  try {
    if (adapter && input.model === adapter.model) return adapter.checked(input, policy);
    return checkedRankingPolicy(input, policy);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new InvalidRanking('INVALID_REQUEST');
  }
}

async function rankedDiscovery(ctx: Awaited<ReturnType<typeof checked>>, corpus: Corpus, query: EvidenceQuery, signal: AbortSignal,
  policy: RetrievalPolicy, channels: typeof retrievalChannels, input: RankingPolicy | undefined, configured: boolean) {
  const model = rankingModel(ctx.embedding, ctx.descriptor);
  if (input && input.model !== model) throw new EvidenceFailure('INCOMPATIBLE');
  const adapter = ctx.embedding.ranking;
  const defaults = adapter ? adapter.defaults(policy) : defaultRankingPolicy(model, policy);
  // A trusted evaluation adapter supplies its own calibration, not the owner's release model's floors.
  const saved: RankingPolicy | undefined = configured ? { ...ctx.settings.ranking, version: queryPolicyVersion, model,
    ...(model !== ctx.settings.model && { threshold: defaults.threshold, corroboration: defaults.corroboration }) } : undefined;
  const ranking = checkedRanking(input ?? saved, policy, adapter) ?? defaults;
  const matches = await discover(ctx, corpus, query, signal, policy, channels);
  return { matches, model, adapter, ranked: rank(query, matches, ranking, adapter) };
}

function admission(deps: InformationDeps, store: Store, ctx: Context) {
  requireBinding(deps, ctx);
  const pending = store.pending(ctx.key);
  if (pending) throw new Error(pending.state === 'sent' ? 'UNVERIFIED' : 'BUILDING');
  if (!ctx.head && !store.published(ctx.key)) throw new Error('NOT_INDEXED');
  const receipt = knownHead(store, ctx);
  if (!ctx.head || !receipt?.digest || !receipt.scopeDigest || receipt.processingRevision !== ctx.processingRevision) {
    throw new Error('UNVERIFIED');
  }
  const scope = scopeOf(store, ctx);
  if (!scope.groups.length || receipt.scopeDigest !== scope.digest) throw new Error('UNVERIFIED');
  if (receipt.source !== ctx.pin.commit) throw new Error('STALE');
  const cacheKey = sha256Hex(canonicalJson([bindingDigest({ ...ctx, writable: undefined, settingsDigest: ctx.processingRevision ?? '' }),
    ctx.author, scope.digest, receipt.sequence,
    receipt.digest, receipt.adopted, ctx.embedding.descriptor]));
  return { cacheKey, groups: scope.groups, head: ctx.head, adopted: !!receipt.adopted };
}

async function checked(deps: InformationDeps, store: Store, read: () => Promise<Context>, signal: AbortSignal) {
  const observed = await read();
  const trust = admission(deps, store, observed);
  const descriptor = canonicalJson(observed.embedding.descriptor);
  const ctx = { ...observed, ...trust, descriptor, store, check, verify };
  function check() {
    signal.throwIfAborted();
    const selected = selectionFor(deps, store, ctx);
    if (ctx.recipe !== selected.recipe) throw new Error('INCOMPATIBLE');
    if (ctx.settingsDigest !== selected.settingsDigest) throw new Error('UNVERIFIED');
    if (admission(deps, store, ctx).cacheKey !== trust.cacheKey) throw new Error('UNVERIFIED');
    return selected.embedding;
  }
  async function verify() {
    check();
    const fresh = await read();
    check();
    // Cold adoption preloads source blobs. Lend only the clean reader from
    // the final observation, not the one that rebuilt the index.
    ctx.reader = fresh.reader;
  }
  return ctx;
}

export function evidenceReader(deps: InformationDeps, store: Store, channels = retrievalChannels) {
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
  function settingsChanged(id: string, rebuild: boolean) {
    if (rebuild) return invalidate(id, undefined, new Error('UNVERIFIED'));
    cache.revoke(id);
    for (const request of active) if (request.id === id) request.controller.abort(new Error('UNVERIFIED'));
  }
  function knownKeys(owner: Requester, id: string): SnapshotKey[] {
    const keys = new Set(cache.keys());
    for (const read of active) {
      if (read.cacheKey && !read.controller.signal.aborted) keys.add(read.cacheKey);
    }
    return [...keys].filter(key => key.id === id && key.owner === owner.id);
  }
  function watchKeys(keys: SnapshotKey[], verifying?: SnapshotKey) {
    const previous = new Set(keys);
    return {
      observed(binding: Partial<SnapshotKey['binding']>) {
        for (const key of previous) {
          const change = contextChange(key.binding, binding);
          if (!change) continue;
          previous.delete(key);
          if (change === 'ACCESS_DENIED') {
            invalidate(key.id, key, key === verifying ? new ApiFailure('ACCESS_DENIED') : new Error('UNVERIFIED'));
          } else {
            // A superseded local receipt is unverified, not just behind the source.
            const trusted = knownHead(store, { id: key.id, ...key.binding });
            invalidate(key.id, key, new Error(trusted ? 'STALE' : 'UNVERIFIED'));
          }
        }
      },
      rejected(error: unknown) {
        if (denied(error) || (error instanceof Error && rejectedSnapshot(error))) {
          for (const key of previous) invalidate(key.id, key, error);
          previous.clear();
        }
      },
    };
  }
  function watch(owner: Requester, id: string) {
    return watchKeys(knownKeys(owner, id));
  }
  const stop = () => clear();
  const observer = observationState(store, { watch, clear, stop });
  async function current(owner: Requester, id: string, signal: AbortSignal, purpose: 'candidates' | 'search' | 'resolve' = 'candidates') {
    if (active.size >= maxReaders) throw new Error('CACHE_UNAVAILABLE');
    // Capture identities, not just digests: an old observation must not
    // retire a new incarnation of the same binding after restoration.
    const previous = knownKeys(owner, id);
    const initial = watchKeys(previous);
    const request: ActiveRead = { id, controller: new AbortController() };
    active.add(request);
    signal = AbortSignal.any([signal, request.controller.signal]);
    let borrowed: Disposable | undefined;
    function read() {
      const watch = () => request.cacheKey ? watchKeys(knownKeys(owner, id), request.cacheKey) : initial;
      return observe(deps, { ...observer, watch }, owner, id, signal);
    }
    function release() {
      active.delete(request);
      borrowed?.[Symbol.dispose]();
      borrowed = undefined;
    }
    function failed(error: unknown): never {
      // A caller cancellation must not mask a distinct, definitive provider denial.
      if (request.controller.signal.aborted || (signal.aborted && signal.reason === error)) throw signal.reason;
      if (denied(error)) {
        observer.reviews.retire(owner, id);
        observer.clear(id);
      }
      if (!(error instanceof EvidenceFailure)) {
        request.controller.abort(error);
        if (request.cacheKey) watchKeys([request.cacheKey]).rejected(error);
        else initial.rejected(error);
      }
      throw error;
    }
    try {
      const ctx = await checked(deps, store, read, signal);
      for (const key of previous) {
        if (key.digest !== ctx.cacheKey) invalidate(id, key, new Error(key.model === ctx.descriptor ? 'UNVERIFIED' : 'INCOMPATIBLE'));
      }
      request.cacheKey = knownKeys(owner, id).find(key => key.digest === ctx.cacheKey) ??
        { id, owner: owner.id, digest: ctx.cacheKey, model: ctx.descriptor, binding: ctx.binding };
      const data = await cache.get(request.cacheKey, ctx, signal, purpose === 'resolve').catch(async (error: unknown) => {
        if (!ctx.adopted || failure(error) !== 'MODEL_UNAVAILABLE') throw error;
        // Another reader can hydrate this key during the recheck. Only a failed
        // binding check can retire its grants, not this reader's encoder overload.
        await ctx.verify();
        throw new EvidenceFailure('MODEL_UNAVAILABLE');
      });
      borrowed = data;
      ctx.check();
      return {
        ctx, signal, corpus: data.corpus, snapshot: data.snapshot, grants: data.grants, failed, [Symbol.dispose]: release,
        check() {
          try {
            return ctx.check();
          } catch (error) {
            return failed(error);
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
  async function candidates(owner: Requester, id: string, input: EvidenceQuery, signal: AbortSignal,
    selection?: RetrievalPolicy): Promise<CandidateResult> {
    const query = checkedQuery(input);
    const policy = selection === undefined ? undefined : checkedRetrievalPolicy(selection);
    let count = 0;
    try {
      using lease = await current(owner, id, signal);
      const matches = await discover(lease.ctx, lease.corpus, query, lease.signal, policy ?? lease.ctx.settings.retrieval, channels).catch((error: unknown) => {
        // A busy query encoder says nothing about the snapshot. Recheck its binding before reporting the failure.
        if (error instanceof Error && error.message === 'MODEL_UNAVAILABLE') return error;
        return lease.failed(error);
      });
      await lease.verify();
      lease.check();
      if (matches instanceof Error) throw matches;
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
  async function search(owner: Requester, id: string, input: EvidenceQuery, signal: AbortSignal,
    selection?: RetrievalPolicy, settings?: RankingPolicy): Promise<EvidenceResult> {
    const query = checkedQuery(input);
    const policy = selection === undefined ? undefined : checkedRetrievalPolicy(selection);
    // A connection-specific adapter is known only after acquiring the authorized lease.
    const ranking = settings && deps.embedding.forConnection
      ? { ...settings, weights: { ...settings.weights } }
      : checkedRanking(settings, policy, deps.embedding.ranking);
    const start = performance.now();
    try {
      using lease = await current(owner, id, signal, 'search');
      // Don't abort the lease on a model or ranking error before checking for a newer denial or drift.
      const result = await rankedDiscovery(lease.ctx, lease.corpus, query, lease.signal,
        policy ?? lease.ctx.settings.retrieval, channels, ranking, !selection && !settings)
        .catch((error: unknown) => ({ error }));
      await lease.verify();
      const binding = lease.check();
      if ('error' in result) {
        if (result.error instanceof Error && result.error.message === 'MODEL_UNAVAILABLE') throw result.error;
        return lease.failed(result.error);
      }
      if (binding.ranking !== result.adapter || rankingModel(binding, lease.ctx.descriptor) !== result.model) {
        throw new EvidenceFailure('INCOMPATIBLE');
      }
      const { matches, ranked } = result;
      const reason = searchReason(lease.corpus, matches, ranked.hits);
      const snapshot = ranked.hits.length ? lease.grants.issue(ranked.hits, query.excluded) : null;
      return reportSearch(start, matches, { ...ranked, reason, snapshot });
    } catch (error) {
      if (error instanceof InvalidRanking) throw error;
      return reportSearch(start, [], {
        reason: queryFailure(error, signal), snapshot: null, hits: [], support: 'none',
        warning: null, gaps: [], rejected: 0, queryPolicyVersion,
      });
    }
  }
  async function resolve(owner: Requester, id: string, input: EvidenceSelection, signal: AbortSignal): Promise<ResolvedEvidence> {
    const { snapshot, id: evidence } = input;
    if (typeof snapshot !== 'string' || snapshot.length !== 36) throw new ApiFailure('INVALID_REQUEST');
    const excluded = checkedExclusions(input.excluded);
    checkedExclusions([evidence]);
    let count = 0;
    try {
      using lease = await current(owner, id, signal, 'resolve');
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
  return { current, candidates, search, resolve, observer, watch, clear, settingsChanged, stop };
}
