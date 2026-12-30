import { randomUUID } from 'node:crypto';
import type { Requester } from '../../../shared/core/types.js';
import type { InformationCommandDto, InformationDiscoveryDto, InformationPageDto, InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { BeforeDispatchFailure, ProviderFailure } from '../artifacts/module.js';
import { inspectTree, rebuildImported } from './adoption.js';
import { bindingDigest, discoveryCache } from './discovery.js';
import { IndexLimit, selectionDigest, selectInventory } from './inventory.js';
import { policyVersion } from './policy.js';
import { publication, treeDigest } from './publication.js';
import type { evidenceReader } from './reader.js';
import { buildSnapshot, validateSnapshot } from './snapshot.js';
import { type informationStore, receiptFingerprint } from './store.js';
import type { InformationDeps, SnapshotKey, SnapshotTree } from './types.js';

type Context = Awaited<ReturnType<typeof observe>>;
type Store = ReturnType<typeof informationStore>;
type Reader = Pick<ReturnType<typeof evidenceReader>, 'clear' | 'stop' | 'watch'>;
type Reviewed = ReturnType<ReturnType<typeof discoveryCache>['reviewed']>;
type Progress = Pick<InformationStatusDto, 'phase' | 'done' | 'total' | 'operationId'>;
interface FailureNotice {
  binding: string;
  scope: string;
  expires: number;
  failure: ReturnType<typeof operationFailure>;
}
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

export async function observe(deps: InformationDeps, observer: Pick<Reader, 'watch'> & Partial<Pick<Reader, 'clear'>>,
  owner: Requester, id: string, signal = AbortSignal.timeout(30_000)) {
  signal.throwIfAborted();
  const watch = observer.watch(owner, id);
  try {
    // A later probe can stall or fail. Retire mismatches before awaiting it.
    const observedRef = (ref: string) => watch.observed({ refDigest: sha256Hex(ref) });
    const access = await deps.access(owner, id, observedRef);
    const host = access.host ?? 'local';
    const authority = { generation: access.generation, principal: sha256Hex(canonicalJson([host, access.author])) };
    watch.observed(authority);
    if (!access.writable) observer.clear?.(id);
    signal.throwIfAborted();
    const git = publication(access.git);
    const pin = await access.reader.pin(signal, observedRef);
    const key = sha256Hex(canonicalJson([host, pin.repositoryId]));
    const revision = { key, refDigest: sha256Hex(pin.ref), pinDigest: sha256Hex(canonicalJson(pin)) };
    watch.observed(revision);
    signal.throwIfAborted();
    const head = await git.head();
    watch.observed({ head });
    signal.throwIfAborted();
    const source = { ref: pin.ref, commit: pin.commit };
    const binding = { ...authority, ...revision, head };
    return { ...access, git, pin, head, key, source, binding, id, owner, embedding: deps.embedding, rejected: watch.rejected };
  } catch (error) {
    if (!signal.aborted || signal.reason !== error) watch.rejected(error);
    throw error;
  }
}

export function failure(error: unknown): InformationStatusDto['reason'] {
  if (error instanceof BeforeDispatchFailure) return failure(error.failure);
  if (error instanceof ProviderFailure && [401, 403, 404].includes(error.status)) return 'ACCESS_DENIED';
  if (error instanceof ApiFailure) {
    if (error.code === 'LOCAL_GIT_CHECKED_OUT') return 'BRANCH_OCCUPIED';
    return error.code === 'ACCESS_DENIED' ? 'ACCESS_DENIED' : 'FAILED';
  }
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'TIMEOUT';
    if (error.message === 'UNSAFE_CACHE' || error.message === 'CACHE_FULL') return 'CACHE_UNAVAILABLE';
    const reasons = ['FOREIGN_BRANCH', 'INCOMPATIBLE', 'LIMIT_EXCEEDED', 'HEAD_CHANGED',
      'SOURCE_CHANGED', 'UNVERIFIED', 'ACCESS_DENIED', 'PUSH_REFUSED', 'CACHE_UNAVAILABLE', 'MODEL_UNAVAILABLE'] as const;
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

export function scopeOf(store: Store, ctx: Pick<Context, 'id' | 'generation' | 'key' | 'pin'>) {
  return store.scope(ctx.id, ctx.generation, ctx.key, ctx.pin.ref, policyVersion);
}

export function requireBinding(deps: InformationDeps, ctx: Context) {
  if (deps.localGeneration && deps.localGeneration(ctx.owner, ctx.id) !== ctx.generation) throw new ApiFailure('ACCESS_DENIED');
}

export function contextChange(ctx: SnapshotKey['binding'], fresh: Partial<SnapshotKey['binding']>) {
  if (('principal' in fresh && ctx.principal !== fresh.principal) || ('generation' in fresh && ctx.generation !== fresh.generation) ||
      ('key' in fresh && ctx.key !== fresh.key)) return 'ACCESS_DENIED';
  if ('head' in fresh && ctx.head !== fresh.head) return 'HEAD_CHANGED';
  if ('refDigest' in fresh && ctx.refDigest !== fresh.refDigest) return 'SOURCE_CHANGED';
  return 'pinDigest' in fresh && ctx.pinDigest !== fresh.pinDigest ? 'SOURCE_CHANGED' : null;
}

// A verified parent permits a guarded rebuild, not necessarily admission of its contents.
export function knownHead(store: Store, ctx: Pick<Context, 'id' | 'generation' | 'key' | 'head'>) {
  const latest = store.latest(ctx.id, ctx.generation);
  if (latest?.repositoryKey !== ctx.key || !ctx.head || latest.head !== ctx.head) return null;
  return latest;
}

export function inspectSnapshot(store: Store, ctx: Context, tree: SnapshotTree, author: string,
  malformed: 'FOREIGN_BRANCH' | 'UNVERIFIED' = 'FOREIGN_BRANCH') {
  const receipt = knownHead(store, ctx);
  const known = !!receipt;
  let inspected: ReturnType<typeof inspectTree>;
  try {
    inspected = inspectTree(tree, ctx.pin, author, known, ctx.embedding.descriptor);
  } catch (error) {
    // Only a completed tree can fail schema, digest or shard validation. Git outages are not evidence of drift.
    if (failure(error) === 'FAILED') throw new Error(malformed);
    throw error;
  }
  const { manifest, prior } = inspected;
  if (receipt && (receipt.scopeDigest || receipt.digest) && receipt.digest !== treeDigest(tree)) throw new Error('FOREIGN_BRANCH');
  let admitted = false;
  if (prior && receipt?.scopeDigest) {
    const scope = scopeOf(store, ctx);
    admitted = receipt.scopeDigest === scope.digest && prior.manifest.selectionDigest === selectionDigest(scope.groups);
  }
  const verify = !known || (!ctx.writable && !admitted && !!prior && manifest.source.ref === ctx.pin.ref);
  return { manifest, prior, verify, admitted };
}

// A refusal to write is not a revocation of access to trusted evidence.
class WriteDenied extends ApiFailure {}

function requireMatch(ctx: Context, command: InformationCommandDto) {
  if (ctx.generation !== command.generation || ctx.head !== command.expectedHead ||
    canonicalJson(ctx.source) !== canonicalJson(command.expectedSource)) throw new ApiFailure('ACTION_UNAVAILABLE');
  if (!ctx.writable && command.action !== 'adopt') throw new WriteDenied('ACCESS_DENIED');
}

function reserve(store: Store, ctx: Context, command: InformationCommandDto, fingerprint: string, reviewed: Reviewed) {
  const prior = knownHead(store, ctx);
  const verify = !prior || (!ctx.writable && prior.scopeDigest !== reviewed.scopeDigest);
  const expected = ctx.head ? (verify ? 'adopt' : 'reindex') : store.published(ctx.key) ? null : 'index';
  if (command.action !== expected || store.pending(ctx.key)) throw new ApiFailure('ACTION_UNAVAILABLE');
  const row = {
    connectionId: ctx.id, generation: ctx.generation, repositoryKey: ctx.key, fingerprint, requestId: command.requestId,
    source: ctx.pin.commit, parent: ctx.head, marker: randomUUID(), authorHash: sha256Hex(ctx.author),
    adopted: Number(command.action === 'adopt' || !!prior?.adopted), head: null, digest: '', state: 'staging' as const,
  };
  const receipt = store.reserve(row, {
    ref: ctx.pin.ref, policy: policyVersion, expected: reviewed.scopeDigest, groups: reviewed.groups,
  });
  return { ...row, ...receipt };
}

async function previousSnapshot(store: Store, ctx: Context, action: InformationCommandDto['action']) {
  if (!ctx.head) return { previous: new Map<string, string>(), prior: null };
  const previous = await ctx.git.readTree(ctx.head);
  const { author } = await ctx.git.commit(ctx.head);
  const { manifest, prior, verify, admitted } = inspectSnapshot(store, ctx, previous, author);
  if (verify !== (action === 'adopt')) throw new Error('HEAD_CHANGED');
  const { source } = manifest;
  const rebuild = !verify && (!admitted || source.ref !== ctx.pin.ref);
  return { previous, prior: rebuild ? null : prior };
}

export async function openEncoder(ctx: Context, signal: AbortSignal, check: () => void) {
  const encoder = await ctx.embedding.open(signal);
  check();
  if (canonicalJson(encoder.descriptor) !== canonicalJson(ctx.embedding.descriptor)) throw new Error('MODEL_UNAVAILABLE');
  return encoder;
}

async function stage(store: Store, ctx: Context, job: Job, adopted: boolean, action: InformationCommandDto['action'],
  inventory: ReturnType<typeof selectInventory>, check: () => void) {
  const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(15 * 60_000)]);
  const { previous, prior } = await previousSnapshot(store, ctx, action);
  check();
  // An admitted head already binds this exact selection and recipe. execute still rechecks access and both refs.
  if (action === 'reindex' && prior?.manifest.source.commit === ctx.pin.commit &&
    prior.manifest.selectionDigest === selectionDigest(inventory.groups)) return { verifiedDigest: treeDigest(previous) };
  signal.throwIfAborted();
  advance(job, 'embedding');
  const encoder = await openEncoder(ctx, signal, check);
  const input: Parameters<typeof buildSnapshot>[0] = {
    reader: ctx.reader, pin: ctx.pin, author: ctx.author, prior, inventory, encoder, now: () => new Date(),
    // Re-screen an adopted head at a new tip without relying on access to its history.
    rebuildStructure: adopted,
    progress(phase, done, total) {
      advance(job, phase);
      job.done = done;
      job.total = total;
    },
  };
  if (action === 'adopt') {
    if (!prior) throw new Error('INCOMPATIBLE');
    await rebuildImported(prior, input, signal, check);
    return { verifiedDigest: treeDigest(previous) };
  }
  const result = await buildSnapshot(input, signal);
  signal.throwIfAborted();
  const old = new Set(prior?.manifest.indexMetadata.shards.map(shard => shard.digest));
  const { counts, shards } = result.manifest.indexMetadata;
  logEvent('info', 'INFORMATION_STAGED', {
    'files.reused': shards.filter(shard => old.has(shard.digest)).length, 'files.count': counts.files,
    'bytes.count': shards.reduce((n, s) => n + s.bytes, 0),
  });
  return result.kind === 'unchanged' ? { verifiedDigest: treeDigest(previous) } : { tree: result.tree, previous };
}

function retryBuffer(reader: Reader) {
  type Staged = Extract<Awaited<ReturnType<typeof stage>>, { tree: SnapshotTree }>;
  let item: { id: string; key: string; value: Staged; timer: NodeJS.Timeout } | undefined;
  const failures = new Map<string, FailureNotice>();
  function clearStage() {
    clearTimeout(item?.timer);
    item = undefined;
  }
  function clear(id?: string) {
    if (id) failures.delete(id);
    else failures.clear();
    if (!id || item?.id === id) clearStage();
  }
  return {
    clear,
    watch(owner: Requester, id: string) {
      const watch = reader.watch(owner, id);
      return {
        observed: watch.observed,
        rejected(error: unknown) {
          if (failure(error) === 'ACCESS_DENIED') clear(id);
          if (!(error instanceof WriteDenied)) watch.rejected(error);
        },
      };
    },
    invalidate(id: string) {
      clear(id);
      reader.clear(id);
    },
    clearFailure(id: string) { failures.delete(id); },
    // Polls outlive the POST. Keep only scoped, public failure details, never the job or its inputs.
    rememberFailure(ctx: Context, scope: string, failure: FailureNotice['failure']) {
      if (failure.reason !== 'MODEL_UNAVAILABLE' && failure.reason !== 'CANCELLED' && failure.reason !== 'LIMIT_EXCEEDED') return;
      const notice = { binding: bindingDigest(ctx), scope, expires: Date.now() + 300_000, failure };
      if (failures.size >= 8) failures.delete(failures.keys().next().value!);
      failures.set(ctx.id, notice);
      return notice;
    },
    recentFailure(ctx: Context, store: Store, notice = failures.get(ctx.id)) {
      if (!notice || notice.expires <= Date.now() || notice.binding !== bindingDigest(ctx)) return;
      if (notice.scope !== scopeOf(store, ctx).digest) return;
      return notice.failure;
    },
    save(id: string, key: string, value: Staged) {
      clearStage();
      item = { id, key, value, timer: setTimeout(clearStage, 300_000).unref() };
    },
    take(key: string) {
      if (!item || key !== item.key) return;
      const { value } = item;
      clearStage();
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
  function check() {
    job.controller.signal.throwIfAborted();
    requireBinding(deps, ctx);
    if (store.pending(ctx.key)?.sequence !== row.sequence || scopeOf(store, ctx).digest !== row.scopeDigest) {
      throw new ApiFailure('ACTION_UNAVAILABLE');
    }
  }
  const inventory = selectInventory(reviewed.inventory, command.selected);
  check();
  const key = sha256Hex(canonicalJson([reviewed.retryDigest, row.scopeDigest, command.selected, ctx.author, ctx.embedding.descriptor]));
  const cached = command.action === 'adopt' ? undefined : retry.take(key);
  const staged = cached ?? await stage(store, ctx, job, !!row.adopted, command.action, inventory, check);
  advance(job, 'verifying');
  const fresh = await observe(deps, retry, ctx.owner, ctx.id);
  const changed = contextChange(ctx.binding, fresh.binding);
  if (changed) throw new Error(changed);
  requireMatch(fresh, command);
  check();
  if ('verifiedDigest' in staged) return store.finish(job.sequence, ctx.head, staged.verifiedDigest);
  const digest = treeDigest(staged.tree);
  const head = await fresh.git.publish({ ...row, digest }, staged.tree, staged.previous, () => {
    check();
    store.dispatch(job.sequence, digest);
    job.sent = true;
    advance(job, 'publishing');
  }, () => { job.sent = false; }, ctx.pin.ref).catch((error: unknown) => {
    if (!job.sent && failure(error) !== 'ACCESS_DENIED') {
      check();
      retry.save(ctx.id, key, staged);
    }
    throw error;
  });
  check();
  return store.finish(job.sequence, head);
}

function freshness(manifest: ReturnType<typeof inspectTree>['manifest'], source: Context['source']) {
  if (manifest.source.ref !== source.ref || manifest.source.commit !== source.commit) return 'stale';
  return manifest.indexMetadata.counts.files ? 'current' : 'empty';
}

function baseStatus({ head, source, generation }: Context, job?: Job): InformationStatusDto {
  return {
    generation, head, source, state: 'blocked', audit: null, counts: null, reason: null,
    phase: job?.phase ?? 'idle', done: job?.done ?? 0, total: job?.total ?? 0, operationId: job?.operationId ?? null,
  };
}

async function describe(deps: InformationDeps, store: Store, ctx: Context, job?: Job): Promise<InformationStatusDto> {
  const { head, source } = ctx;
  const status = baseStatus(ctx, job);
  if (job) return status;
  if (store.pending(ctx.key)) return { ...status, reason: 'UNVERIFIED' };
  if (!head) {
    if (store.published(ctx.key)) return { ...status, reason: 'BRANCH_DELETED' };
    return ctx.writable ? { ...status, state: 'not_indexed' } : { ...status, reason: 'ACCESS_DENIED' };
  }
  try {
    const tree = await ctx.git.readTree(head);
    const { author } = await ctx.git.commit(head);
    requireBinding(deps, ctx);
    const { manifest, verify, admitted } = inspectSnapshot(store, ctx, tree, author);
    const { lastIndexedAt, lastIndexedBy, indexMetadata } = manifest;
    status.audit = { lastIndexedAt, lastIndexedBy, source: manifest.source };
    const { files, sections, symbols, references, skipped } = indexMetadata.counts;
    status.counts = 'coverage' in indexMetadata.counts
      ? indexMetadata.counts : { files, sections, symbols, references, skipped };
    if (verify || !admitted) ctx.rejected(new Error('UNVERIFIED'));
    if (verify) return { ...status, reason: 'ADOPTION_REQUIRED' };
    status.state = admitted ? freshness(manifest, source) : 'stale';
    if (!ctx.writable) status.reason = 'ACCESS_DENIED';
    return status;
  } catch (error) {
    logEvent('warn', 'INFORMATION_INSPECTION_FAILED', {}, error);
    if (error instanceof IndexLimit) return { ...status, reason: 'LIMIT_EXCEEDED', limit: error.limit };
    ctx.rejected(error);
    return { ...status, reason: failure(error) };
  }
}

export function operations(deps: InformationDeps, store: Store, reader: Reader) {
  const active = new Map<string, Job>();
  const retry = retryBuffer(reader);
  const reviews = discoveryCache(ctx => scopeOf(store, ctx));
  let reviewing = new AbortController();
  let epoch = 0;
  function guarded<Args extends unknown[], Result>(operation: (owner: Requester, id: string, ...args: Args) => Promise<Result>) {
    return async (owner: Requester, id: string, ...args: Args) => {
      const watch = retry.watch(owner, id);
      try {
        return await operation(owner, id, ...args);
      } catch (error) {
        const signal = args[0];
        if (!(signal instanceof AbortSignal && signal.aborted && signal.reason === error)) watch.rejected(error);
        throw error;
      }
    };
  }
  async function discover(owner: Requester, id: string, signal: AbortSignal, page?: InformationPageDto): Promise<InformationDiscoveryDto> {
    const combined = AbortSignal.any([signal, reviewing.signal, AbortSignal.timeout(30_000)]);
    const ctx = await observe(deps, retry, owner, id, combined);
    combined.throwIfAborted();
    if (!ctx.writable && (await describe(deps, store, ctx)).reason !== 'ADOPTION_REQUIRED') throw new WriteDenied('ACCESS_DENIED');
    const result = await reviews.discover(ctx, combined, page);
    combined.throwIfAborted();
    requireBinding(deps, ctx);
    return result;
  }
  const status = async (owner: Requester, id: string) => {
    if (deps.localGeneration) {
      for (const job of active.values()) {
        if (job.context.id !== id || job.context.owner.id !== owner.id) continue;
        if (deps.localGeneration(owner, id) !== job.context.generation) throw new ApiFailure('ACCESS_DENIED');
        return describe(deps, store, job.context, job);
      }
    }
    const ctx = await observe(deps, retry, owner, id);
    const job = active.get(ctx.key);
    const result = await describe(deps, store, ctx, job?.context.id === id && job.context.generation === ctx.generation ? job : undefined);
    if (job || result.reason) return result;
    const recent = retry.recentFailure(ctx, store);
    if (!recent) return result;
    requireBinding(deps, ctx);
    return { ...result, ...recent };
  };
  // A failed command needs a terminal outcome even if its notice no longer applies to polls.
  async function failedStatus(ctx: Context, notice: FailureNotice, action: InformationCommandDto['action']): Promise<InformationStatusDto> {
    const fresh = await observe(deps, retry, ctx.owner, ctx.id);
    const result = await describe(deps, store, fresh);
    if (result.reason && result.reason !== 'ADOPTION_REQUIRED') return result;
    requireBinding(deps, fresh);
    const changed = contextChange(ctx.binding, fresh.binding);
    if (changed === 'ACCESS_DENIED') retry.clear(ctx.id);
    if (changed) return { ...result, reason: changed };
    if (result.reason && action !== 'adopt') return result;
    const recent = retry.recentFailure(fresh, store, notice);
    return recent ? { ...result, ...recent } : { ...result, reason: 'FAILED' };
  }
  async function recheck(owner: Requester, id: string) {
    const ctx = await observe(deps, retry, owner, id);
    const pending = store.pending(ctx.key);
    // Reconcile by repository, but confirm only the original binding's receipt.
    if (pending && !active.has(ctx.key)) {
      const head = pending.state === 'sent' ? await ctx.git.reconcile(pending) : null;
      if (head || pending.state === 'staging') store.finish(pending.sequence, head);
    }
    return status(owner, id);
  }
  async function cancel(owner: Requester, id: string, operationId: string) {
    const ctx = await observe(deps, retry, owner, id);
    const job = active.get(ctx.key);
    if (!job || job.operationId !== operationId || !store.previous(id, ctx.generation, operationId)) {
      throw new ApiFailure('ACTION_UNAVAILABLE');
    }
    if (!job.sent) job.controller.abort();
    return describe(deps, store, ctx, job);
  }
  async function start(owner: Requester, id: string, command: InformationCommandDto): Promise<InformationStatusDto> {
    const startedIn = epoch;
    const ctx = await observe(deps, retry, owner, id);
    if (startedIn !== epoch) return { ...baseStatus(ctx), reason: 'CANCELLED' };
    requireBinding(deps, ctx);
    const fingerprint = sha256Hex(canonicalJson([owner.id, ctx.key, command]));
    const existing = store.previous(id, ctx.generation, command.requestId);
    if (existing && existing.fingerprint !== receiptFingerprint(fingerprint, existing.scopeDigest)) throw new ApiFailure('REQUEST_ID_REUSED');
    if (existing?.state === 'failed') throw new ApiFailure('ACTION_UNAVAILABLE');
    if (existing) return describe(deps, store, ctx, active.get(ctx.key));
    requireMatch(ctx, command);
    const reviewed = reviews.reviewed(ctx, command);
    const row = reserve(store, ctx, command, fingerprint, reviewed);
    retry.clearFailure(id);
    if (row.scopeDigest !== reviewed.scopeDigest) retry.invalidate(id);
    const job: Job = { context: ctx, controller: new AbortController(), sequence: row.sequence, operationId: command.requestId,
      phase: 'reading', done: 0, total: 0, sent: false, phaseStart: performance.now(), durations: new Map() };
    active.set(ctx.key, job);
    const started = Date.now();
    let failed: ReturnType<typeof operationFailure> | undefined;
    let notice: FailureNotice | undefined;
    try {
      await execute(deps, store, ctx, job, retry, row, command, reviewed);
    } catch (error) {
      ctx.rejected(error);
      if (!job.sent) store.finish(job.sequence, null);
      failed = operationFailure(job, error);
      notice = retry.rememberFailure(ctx, row.scopeDigest, failed);
    } finally {
      active.delete(ctx.key);
      advance(job, 'idle');
      for (const [phase, duration] of job.durations) {
        logEvent('info', 'INFORMATION_PHASE', { 'index.phase': phase, duration_ms: Math.round(duration) });
      }
      logEvent('info', 'INFORMATION_OPERATION', { duration_ms: Date.now() - started, 'operation.outcome': failed?.reason ?? 'success' });
    }
    if (notice) return failedStatus(ctx, notice, command.action);
    const result = await status(owner, id);
    return failed ? { ...result, ...failed } : result;
  }
  function clearRetry(id?: string) {
    if (id) retry.invalidate(id);
    else {
      reader.stop();
      retry.clear();
    }
    reviewing.abort();
    reviewing = new AbortController();
    reviews.clear();
  }
  function stop() {
    epoch++;
    clearRetry();
    for (const job of active.values()) if (!job.sent) job.controller.abort();
  }
  return { status: guarded(status), discover: guarded(discover), start: guarded(start),
    cancel: guarded(cancel), recheck: guarded(recheck), stop, clearRetry };
}
