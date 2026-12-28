import { randomUUID } from 'node:crypto';
import type { Requester } from '../../../shared/core/types.js';
import type { InformationCommandDto, InformationDiscoveryDto, InformationPageDto, InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { inspectTree, rebuildImported } from './adoption.js';
import { discoveryCache } from './discovery.js';
import { IndexLimit, selectInventory } from './inventory.js';
import { publication, treeDigest } from './publication.js';
import { buildSnapshot, compatible, validateSnapshot } from './snapshot.js';
import type { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

type Context = Awaited<ReturnType<typeof observe>>;
type Store = ReturnType<typeof informationStore>;
type Reviewed = ReturnType<ReturnType<typeof discoveryCache>['reviewed']>;
type Progress = Pick<InformationStatusDto, 'phase' | 'done' | 'total' | 'operationId'>;
interface Job extends Progress {
  context: Context;
  controller: AbortController;
  sequence: number;
  sent: boolean;
  phaseStart: number;
  durations: Map<Progress['phase'], number>;
}

function advance(job: Job, phase: Progress['phase']) {
  const now = performance.now();
  job.durations.set(job.phase, (job.durations.get(job.phase) ?? 0) + now - job.phaseStart);
  job.phaseStart = now;
  job.phase = phase;
}

async function observe(deps: InformationDeps, owner: Requester, id: string, signal = AbortSignal.timeout(30_000)) {
  signal.throwIfAborted();
  const access = await deps.access(owner, id);
  const git = publication(access.git);
  const pin = await access.reader.pin(signal);
  signal.throwIfAborted();
  const head = await git.head();
  const key = sha256Hex(canonicalJson([access.host ?? 'local', pin.repositoryId]));
  const source = { ref: pin.ref, commit: pin.commit };
  return { ...access, git, pin, head, key, source, id, owner };
}

function failure(error: unknown): InformationStatusDto['reason'] {
  if (error instanceof ApiFailure) {
    if (error.code === 'LOCAL_GIT_CHECKED_OUT') return 'BRANCH_OCCUPIED';
    return error.code === 'ACCESS_DENIED' ? 'ACCESS_DENIED' : 'FAILED';
  }
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'TIMEOUT';
    if (error.message === 'UNSAFE_CACHE' || error.message === 'CACHE_FULL') return 'CACHE_UNAVAILABLE';
    const reasons = ['FOREIGN_BRANCH', 'INCOMPATIBLE', 'LIMIT_EXCEEDED', 'HEAD_CHANGED',
      'SOURCE_CHANGED', 'UNVERIFIED', 'ACCESS_DENIED', 'PUSH_REFUSED', 'CACHE_UNAVAILABLE'] as const;
    return reasons.find(reason => reason === error.message) ?? 'FAILED';
  }
  return 'FAILED';
}

function operationFailure(job: Job, error: unknown) {
  const reason = job.sent ? 'UNVERIFIED' : job.controller.signal.aborted ? 'CANCELLED' : failure(error);
  const limit = reason === 'LIMIT_EXCEEDED' && error instanceof IndexLimit ? error.limit : undefined;
  logEvent('warn', 'INFORMATION_OPERATION_FAILED', { 'reason.code': reason, 'index.phase': job.phase,
    'limit.resource': limit?.resource, 'limit.actual': limit?.actual, 'limit.maximum': limit?.maximum }, error);
  return { reason, ...(limit && { limit }) };
}

function admitted(store: Store, ctx: Context) {
  const latest = store.latest(ctx.id, ctx.generation);
  if (latest?.repositoryKey !== ctx.key || !ctx.head || latest.head !== ctx.head) return null;
  return latest;
}

function requireMatch(ctx: Context, command: InformationCommandDto) {
  if (ctx.generation !== command.generation || ctx.head !== command.expectedHead ||
    canonicalJson(ctx.source) !== canonicalJson(command.expectedSource)) throw new ApiFailure('ACTION_UNAVAILABLE');
  if (!ctx.writable && command.action !== 'adopt') throw new ApiFailure('ACCESS_DENIED');
}

function reserve(store: Store, ctx: Context, command: InformationCommandDto, fingerprint: string) {
  const prior = store.latest(ctx.id, ctx.generation);
  const expected = ctx.head ? (admitted(store, ctx) ? 'reindex' : 'adopt') : store.published(ctx.key) ? null : 'index';
  if (command.action !== expected || store.pending(ctx.key)) throw new ApiFailure('ACTION_UNAVAILABLE');
  const row = {
    connectionId: ctx.id, generation: ctx.generation, repositoryKey: ctx.key, fingerprint, requestId: command.requestId,
    source: ctx.pin.commit, parent: ctx.head, marker: randomUUID(), authorHash: sha256Hex(ctx.author),
    adopted: Number(command.action === 'adopt' || !!prior?.adopted), head: null, digest: '', state: 'staging' as const,
  };
  return { ...row, sequence: store.reserve(row) };
}

async function previousSnapshot(ctx: Context, adopted: boolean, action: InformationCommandDto['action']) {
  if (!ctx.head) return { previous: new Map<string, string>(), prior: null };
  const previous = await ctx.git.readTree(ctx.head);
  const { manifest, prior } = inspectTree(previous, ctx.pin, (await ctx.git.commit(ctx.head)).author, action === 'reindex');
  const { source } = manifest;
  const rebuild = source.ref !== ctx.pin.ref || (action === 'reindex' && adopted && source.commit !== ctx.pin.commit);
  return { previous, prior: rebuild ? null : prior };
}

async function stage(ctx: Context, job: Job, adopted: boolean, action: InformationCommandDto['action'],
  inventory: ReturnType<typeof selectInventory>) {
  const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(15 * 60_000)]);
  const { previous, prior } = await previousSnapshot(ctx, adopted, action);
  const input: Parameters<typeof buildSnapshot>[0] = {
    reader: ctx.reader, pin: ctx.pin, author: ctx.author, prior, inventory, now: () => new Date(),
    progress(phase, done, total) {
      advance(job, phase);
      job.done = done;
      job.total = total;
    },
  };
  if (prior && action === 'adopt') {
    await rebuildImported(prior, input, signal);
    return null;
  }
  const result = await buildSnapshot(input, signal);
  signal.throwIfAborted();
  const old = new Set(prior?.manifest.indexMetadata.shards.map(shard => shard.digest));
  const { counts, shards } = result.manifest.indexMetadata;
  logEvent('info', 'INFORMATION_STAGED', {
    'files.reused': shards.filter(shard => old.has(shard.digest)).length, 'files.count': counts.files,
    'bytes.count': shards.reduce((n, s) => n + s.bytes, 0),
  });
  return result.kind === 'unchanged' ? null : { tree: result.tree, previous };
}

function retryBuffer() {
  type Staged = NonNullable<Awaited<ReturnType<typeof stage>>>;
  let item: { key: string; value: Staged; timer: NodeJS.Timeout } | undefined;
  function clear() {
    clearTimeout(item?.timer);
    item = undefined;
  }
  return {
    clear,
    save(key: string, value: Staged) {
      clear();
      item = { key, value, timer: setTimeout(clear, 300_000).unref() };
    },
    take(key: string) {
      if (!item || key !== item.key) return;
      const { value } = item;
      clear();
      const { manifest } = validateSnapshot(value.tree);
      const tree = new Map(value.tree);
      tree.set('manifest.json', canonicalJson({ ...manifest, lastIndexedAt: new Date().toISOString() }));
      logEvent('info', 'INFORMATION_STAGE_REUSED', { 'files.reused': manifest.indexMetadata.counts.files });
      return { tree, previous: value.previous };
    },
  };
}

async function execute(deps: InformationDeps, store: Store, ctx: Context, job: Job, retry: ReturnType<typeof retryBuffer>,
  row: ReturnType<typeof reserve>, command: InformationCommandDto, reviewed: Reviewed) {
  const inventory = selectInventory(reviewed.inventory, command.selected);
  const key = sha256Hex(canonicalJson([reviewed.retryDigest, command.selected, ctx.author]));
  const cached = command.action === 'adopt' ? undefined : retry.take(key);
  const staged = cached ?? await stage(ctx, job, !!row.adopted, command.action, inventory);
  advance(job, 'verifying');
  const fresh = await observe(deps, ctx.owner, ctx.id);
  if (ctx.key !== fresh.key || ctx.generation !== fresh.generation || fresh.author !== ctx.author) throw new Error('ACCESS_DENIED');
  if (ctx.head !== fresh.head) throw new Error('HEAD_CHANGED');
  if (canonicalJson(ctx.pin) !== canonicalJson(fresh.pin)) throw new Error('SOURCE_CHANGED');
  requireMatch(fresh, command);
  job.controller.signal.throwIfAborted();
  if (command.action === 'adopt' || !staged) return store.finish(job.sequence, ctx.head);
  const digest = treeDigest(staged.tree);
  const head = await fresh.git.publish({ ...row, digest }, staged.tree, staged.previous, () => {
    job.controller.signal.throwIfAborted();
    store.dispatch(job.sequence, digest);
    job.sent = true;
    advance(job, 'publishing');
  }, () => { job.sent = false; }, ctx.pin.ref).catch((error: unknown) => {
    if (!job.sent && !job.controller.signal.aborted && !(error instanceof ApiFailure && error.code === 'ACCESS_DENIED') &&
      (!deps.localGeneration || deps.localGeneration(ctx.owner, ctx.id) === ctx.generation)) retry.save(key, staged);
    throw error;
  });
  return store.finish(job.sequence, head);
}

function freshness(manifest: ReturnType<typeof inspectTree>['manifest'], source: Context['source']) {
  if (manifest.schemaVersion === 1 || !compatible(manifest) ||
    manifest.source.ref !== source.ref || manifest.source.commit !== source.commit) return 'stale';
  return manifest.indexMetadata.counts.files ? 'current' : 'empty';
}

function baseStatus({ head, source, generation }: Context, job?: Job): InformationStatusDto {
  return {
    generation, head, source, state: 'blocked', audit: null, counts: null, reason: null,
    phase: job?.phase ?? 'idle', done: job?.done ?? 0, total: job?.total ?? 0, operationId: job?.operationId ?? null,
  };
}

async function describe(store: Store, ctx: Context, job?: Job): Promise<InformationStatusDto> {
  const { head, source } = ctx;
  const status = baseStatus(ctx, job);
  if (job) return status;
  if (store.pending(ctx.key)) return { ...status, reason: 'UNVERIFIED' };
  if (!head) {
    if (store.published(ctx.key)) return { ...status, reason: 'BRANCH_DELETED' };
    return ctx.writable ? { ...status, state: 'not_indexed' } : { ...status, reason: 'ACCESS_DENIED' };
  }
  try {
    const trusted = !!admitted(store, ctx);
    const { manifest } = inspectTree(await ctx.git.readTree(head), ctx.pin, (await ctx.git.commit(head)).author, trusted);
    const { lastIndexedAt, lastIndexedBy, indexMetadata } = manifest;
    status.audit = { lastIndexedAt, lastIndexedBy, source: manifest.source };
    const { files, sections, symbols, references, skipped } = indexMetadata.counts;
    status.counts = { files, sections, symbols, references, skipped };
    if (!trusted) return { ...status, reason: 'ADOPTION_REQUIRED' };
    status.state = freshness(manifest, source);
    if (!ctx.writable) status.reason = 'ACCESS_DENIED';
    return status;
  } catch (error) {
    logEvent('warn', 'INFORMATION_INSPECTION_FAILED', {}, error);
    if (error instanceof IndexLimit) return { ...status, reason: 'LIMIT_EXCEEDED', limit: error.limit };
    const reason = failure(error);
    return { ...status, reason: reason === 'FAILED' ? 'FOREIGN_BRANCH' : reason };
  }
}

export function operations(deps: InformationDeps, store: Store) {
  const active = new Map<string, Job>();
  const retry = retryBuffer();
  const reviews = discoveryCache();
  let reviewing = new AbortController();
  let epoch = 0;
  const context = (owner: Requester, id: string) => observe(deps, owner, id);
  async function discover(owner: Requester, id: string, signal: AbortSignal, page?: InformationPageDto): Promise<InformationDiscoveryDto> {
    const combined = AbortSignal.any([signal, reviewing.signal, AbortSignal.timeout(30_000)]);
    const ctx = await observe(deps, owner, id, combined);
    combined.throwIfAborted();
    if (!ctx.writable && (!ctx.head || admitted(store, ctx))) throw new ApiFailure('ACCESS_DENIED');
    const result = await reviews.discover(ctx, combined, page);
    combined.throwIfAborted();
    if (deps.localGeneration && deps.localGeneration(owner, id) !== ctx.generation) throw new ApiFailure('ACCESS_DENIED');
    return result;
  }
  const status = async (owner: Requester, id: string) => {
    if (deps.localGeneration) {
      for (const job of active.values()) {
        if (job.context.id !== id || job.context.owner.id !== owner.id) continue;
        if (deps.localGeneration(owner, id) !== job.context.generation) throw new ApiFailure('ACCESS_DENIED');
        return describe(store, job.context, job);
      }
    }
    const ctx = await context(owner, id);
    const job = active.get(ctx.key);
    return describe(store, ctx, job?.context.id === id && job.context.generation === ctx.generation ? job : undefined);
  };
  async function recheck(owner: Requester, id: string) {
    const ctx = await context(owner, id);
    const pending = store.pending(ctx.key);
    // Reconcile by repository, but confirm only the original binding's receipt.
    if (pending && !active.has(ctx.key)) {
      const head = pending.state === 'sent' ? await ctx.git.reconcile(pending) : null;
      if (head || pending.state === 'staging') store.finish(pending.sequence, head);
    }
    return status(owner, id);
  }
  async function cancel(owner: Requester, id: string, operationId: string) {
    const ctx = await context(owner, id);
    const job = active.get(ctx.key);
    if (!job || job.operationId !== operationId || !store.previous(id, ctx.generation, operationId)) {
      throw new ApiFailure('ACTION_UNAVAILABLE');
    }
    if (!job.sent) job.controller.abort();
    return describe(store, ctx, job);
  }
  async function start(owner: Requester, id: string, command: InformationCommandDto): Promise<InformationStatusDto> {
    const startedIn = epoch;
    const ctx = await context(owner, id);
    if (startedIn !== epoch) return { ...baseStatus(ctx), reason: 'CANCELLED' };
    const fingerprint = sha256Hex(canonicalJson([owner.id, ctx.key, command]));
    const existing = store.previous(id, ctx.generation, command.requestId);
    if (existing && existing.fingerprint !== fingerprint) throw new ApiFailure('REQUEST_ID_REUSED');
    if (existing?.state === 'failed') throw new ApiFailure('ACTION_UNAVAILABLE');
    if (existing) return describe(store, ctx, active.get(ctx.key));
    requireMatch(ctx, command);
    const reviewed = reviews.reviewed(ctx, command);
    const row = reserve(store, ctx, command, fingerprint);
    const job: Job = { context: ctx, controller: new AbortController(), sequence: row.sequence, operationId: command.requestId,
      phase: 'reading', done: 0, total: 0, sent: false, phaseStart: performance.now(), durations: new Map() };
    active.set(ctx.key, job);
    const started = Date.now();
    let failed: ReturnType<typeof operationFailure> | undefined;
    try {
      await execute(deps, store, ctx, job, retry, row, command, reviewed);
    } catch (error) {
      if (!job.sent) store.finish(job.sequence, null);
      failed = operationFailure(job, error);
    } finally {
      active.delete(ctx.key);
      advance(job, 'idle');
      for (const [phase, duration] of job.durations) {
        logEvent('info', 'INFORMATION_PHASE', { 'index.phase': phase, duration_ms: Math.round(duration) });
      }
      logEvent('info', 'INFORMATION_OPERATION', { duration_ms: Date.now() - started, 'operation.outcome': failed?.reason ?? 'success' });
    }
    const result = await status(owner, id);
    return failed ? { ...result, ...failed } : result;
  }
  function clearRetry() {
    retry.clear();
    reviewing.abort();
    reviewing = new AbortController();
    reviews.clear();
  }
  function stop() {
    epoch++;
    clearRetry();
    for (const job of active.values()) if (!job.sent) job.controller.abort();
  }
  return { status, discover, start, cancel, recheck, stop, clearRetry };
}
