import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { supportFor } from './admission.js';
import { handle, snapshotCache } from './cache.js';
import { readEligible } from './inventory.js';
import { admitted, observe } from './operations.js';
import { exclusions, rank } from './ranking.js';
import type { informationStore } from './store.js';
import type { EvidenceQuery, EvidenceSelection, InformationDeps } from './types.js';

type Store = ReturnType<typeof informationStore>;

function reasonFor(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return 'CANCELLED';
  if (error instanceof ApiFailure) return 'ACCESS_DENIED';
  if (error instanceof Error) {
    if ('code' in error && error.code === 'MODEL_UNAVAILABLE') return 'MODEL_UNAVAILABLE';
    switch (error.message) {
      case 'LIMIT_EXCEEDED': return error.message;
      case 'UNVERIFIED': case 'BUILDING': case 'STALE': case 'NOT_INDEXED': case 'INCOMPATIBLE': return error.message;
    }
  }
  return 'FAILED';
}

function checkQuery(query: EvidenceQuery) {
  const limit = query.limit ?? 8;
  if (query.text.length > 8192 || !Number.isInteger(limit) || limit < 1 || (query.expanded?.length ?? 0) > 32 ||
    query.expanded?.some(term => term.length > 128)) throw new ApiFailure('INVALID_REQUEST');
}

export function evidenceReader(deps: InformationDeps, store: Store) {
  const cache = snapshotCache();
  let shutdown = new AbortController();
  async function current(owner: Requester, id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const ctx = await observe(deps, owner, id);
    signal.throwIfAborted();
    const pending = store.pending(ctx.key);
    if (pending) throw new Error(pending.state === 'sent' ? 'UNVERIFIED' : 'BUILDING');
    if (!ctx.head && !store.published(ctx.key)) throw new Error('NOT_INDEXED');
    const trust = admitted(store, ctx);
    if (!trust || !ctx.head) throw new Error('UNVERIFIED');
    if (!trust.adopted && trust.source !== ctx.pin.commit) throw new Error('STALE');
    const data = await cache.get(ctx, ctx.head, !!trust.adopted, signal);
    async function verify() {
      signal.throwIfAborted();
      const fresh = await observe(deps, owner, id);
      signal.throwIfAborted();
      if (handle(fresh) !== handle(ctx) || store.pending(ctx.key)) throw new Error('STALE');
    }
    return { ...data, ctx, snapshot: handle(ctx), verify };
  }
  async function search(owner: Requester, id: string, query: EvidenceQuery, signal: AbortSignal) {
    checkQuery(query);
    signal = AbortSignal.any([signal, shutdown.signal]);
    const start = Date.now();
    try {
      using lease = await current(owner, id, signal);
      const { corpus, snapshot, model, verify } = lease;
      if (!corpus.entries.length) return { snapshot, hits: [], reason: 'EMPTY' as const, ...supportFor([]) };
      if (!query.text.trim()) return { snapshot, hits: [], reason: 'NO_MATCH' as const, ...supportFor([]) };
      const vector = await model.query(query.text, signal);
      const { hits, candidates, ...support } = rank(corpus, query, vector, model.similarity);
      await verify();
      const reason = hits.length ? null : candidates ? 'BELOW_THRESHOLD' as const : 'NO_MATCH' as const;
      logEvent('info', 'INFORMATION_SEARCH', { duration_ms: Date.now() - start, 'candidate.count': candidates,
        'selected.count': hits.length, 'score.max': Math.max(0, ...hits.map(hit => hit.score)), 'operation.outcome': reason ?? 'success' });
      return { snapshot, hits, reason, ...support };
    } catch (error) {
      cache.clear();
      const reason = reasonFor(error, signal);
      logEvent('warn', 'INFORMATION_SEARCH_STOPPED', { 'reason.code': reason }, error);
      return { snapshot: null, hits: [], reason, ...supportFor([]) };
    }
  }
  async function resolve(owner: Requester, id: string, selection: EvidenceSelection, signal: AbortSignal) {
    signal = AbortSignal.any([signal, shutdown.signal]);
    try {
      using lease = await current(owner, id, signal);
      const { ctx, corpus, snapshot, verify } = lease;
      const entry = corpus.entries.find(item => item.record.id === selection.id);
      if (!entry || snapshot !== selection.snapshot || exclusions(corpus, selection.excluded).has(entry.key)) {
        throw new ApiFailure('ACTION_UNAVAILABLE');
      }
      const { record, file } = entry;
      const source = await readEligible(ctx.reader, ctx.pin, file, signal);
      if (source === null) throw new ApiFailure('ACCESS_DENIED');
      const text = record.kind === 'section' ? Buffer.from(source).subarray(record.start, record.end).toString() : record.signature;
      if (!text) throw new Error('UNVERIFIED');
      await verify();
      return { snapshot, id: record.id, path: file.path, commit: ctx.pin.commit, blob: file.blob,
        start: record.start, end: record.end, kind: record.kind, text };
    } catch (error) {
      cache.clear();
      throw error;
    }
  }
  function stop() {
    shutdown.abort();
    shutdown = new AbortController();
    cache.clear();
  }
  return { search, resolve, clear: cache.clear, stop };
}
