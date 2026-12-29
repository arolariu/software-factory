import { randomUUID } from 'node:crypto';
import type { Requester } from '../../../shared/core/types.js';
import type { InformationCommandDto, InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { inspectTree, rebuildImported } from './adoption.js';
import { openLocalModel } from './embeddings.js';
import { IndexLimit } from './inventory.js';
import { publication, treeDigest } from './publication.js';
import { buildSnapshot, compatible, validateSnapshot } from './snapshot.js';
import type { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

type Context = Awaited<ReturnType<typeof observe>>;
type Store = ReturnType<typeof informationStore>;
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

export async function observe(deps: InformationDeps, owner: Requester, id: string) {
  const access = await deps.access(owner, id);
  const git = publication(access.git);
  const pin = await access.reader.pin(AbortSignal.timeout(30_000));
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
    if ('code' in error && error.code === 'MODEL_UNAVAILABLE') return 'MODEL_UNAVAILABLE';
    if (error.name === 'TimeoutError') return 'TIMEOUT';
    const reasons = ['FOREIGN_BRANCH', 'INCOMPATIBLE', 'LIMIT_EXCEEDED', 'HEAD_CHANGED',
      'SOURCE_CHANGED', 'UNVERIFIED', 'ACCESS_DENIED', 'PUSH_REFUSED'] as const;
    return reasons.find(reason => reason === error.message) ?? 'FAILED';
  }
  return 'FAILED';
}

export function admitted(store: Store, ctx: Context) {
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
  requireMatch(ctx, command);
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
  const prior = inspectTree(previous, ctx.pin, (await ctx.git.commit(ctx.head)).author, action === 'reindex');
  const { source } = prior.manifest;
  if (action === 'adopt' && !compatible(prior.manifest)) throw new Error('INCOMPATIBLE');
  const rebuild = source.ref !== ctx.pin.ref || !compatible(prior.manifest) || (adopted && source.commit !== ctx.pin.commit && action === 'reindex');
  return { previous, prior: rebuild ? null : prior };
}

async function stage(ctx: Context, job: Job, adopted: boolean, action: InformationCommandDto['action']) {
  const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(15 * 60_000)]);
  const { previous, prior } = await previousSnapshot(ctx, adopted, action);
  const model = await openLocalModel();
  if (prior && !adopted && prior.manifest.source.commit === ctx.pin.commit) return null;
  const input: Parameters<typeof buildSnapshot>[0] = {
    reader: ctx.reader, pin: ctx.pin, author: ctx.author, model, prior, now: () => new Date(),
    progress(phase, done, total) {
      advance(job, phase);
      job.done = done;
      job.total = total;
    },
  };
  if (prior && adopted) {
    await rebuildImported(prior, input, signal);
    return null;
  }
  const result = await buildSnapshot({ ...input, prior }, signal);
  signal.throwIfAborted();
  const old = new Map(prior?.files.map(f => [f.file.path, f.file.blob]));
  const reused = prior ? validateSnapshot(result.tree).files
    .filter(f => old.get(f.file.path) === f.file.blob).length : 0;
  logEvent('info', 'INFORMATION_STAGED', {
    'files.reused': reused, 'files.count': result.manifest.indexMetadata.counts.files,
    'bytes.count': result.manifest.indexMetadata.shards.reduce((n, s) => n + s.bytes, 0),
  });
  return result.kind === 'unchanged' ? null : { tree: result.tree, previous };
}

function retryBuffer() {
  type Staged = NonNullable<Awaited<ReturnType<typeof stage>>>;
  let item: { key: string; value: Staged; timer: NodeJS.Timeout } | undefined;
  const key = (ctx: Context) => sha256Hex(canonicalJson([ctx.owner.id, ctx.id, ctx.key, ctx.generation, ctx.pin, ctx.head, ctx.author]));
  function clear() {
    clearTimeout(item?.timer);
    item = undefined;
  }
  return {
    clear,
    save(ctx: Context, value: Staged) {
      clear();
      item = { key: key(ctx), value, timer: setTimeout(clear, 300_000).unref() };
    },
    take(ctx: Context) {
      if (!item || key(ctx) !== item.key) return;
      const { value } = item;
      clear();
      const { manifest } = validateSnapshot(value.tree);
      value.tree.set('manifest.json', canonicalJson({ ...manifest, lastIndexedAt: new Date().toISOString() }));
      logEvent('info', 'INFORMATION_STAGE_REUSED', { 'files.reused': manifest.indexMetadata.counts.files });
      return value;
    },
  };
}

async function execute(deps: InformationDeps, store: Store, ctx: Context, job: Job, retry: ReturnType<typeof retryBuffer>,
  row: ReturnType<typeof reserve>, command: InformationCommandDto) {
  const cached = command.action === 'adopt' ? undefined : retry.take(ctx);
  const staged = cached ?? await stage(ctx, job, !!row.adopted, command.action);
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
      (!deps.localGeneration || deps.localGeneration(ctx.owner, ctx.id) === ctx.generation)) retry.save(ctx, staged);
    throw error;
  });
  return store.finish(job.sequence, head);
}

function inspectedStatus(status: InformationStatusDto, trusted: boolean, writable: boolean,
  manifest: ReturnType<typeof inspectTree>['manifest']): InformationStatusDto {
  const { lastIndexedAt, lastIndexedBy, indexMetadata } = manifest;
  status.audit = { lastIndexedAt, lastIndexedBy, source: manifest.source };
  status.counts = indexMetadata.counts;
  if (!compatible(manifest)) {
    return { ...status, state: trusted ? 'stale' : 'blocked', reason: trusted && !writable ? 'ACCESS_DENIED' : 'INCOMPATIBLE' };
  }
  if (!trusted) return { ...status, reason: 'ADOPTION_REQUIRED' };
  status.state = canonicalJson(manifest.source) !== canonicalJson(status.source)
    ? 'stale' : status.counts.files ? 'current' : 'empty';
  if (!writable) status.reason = 'ACCESS_DENIED';
  return status;
}

async function describe(store: Store, ctx: Context, job?: Job): Promise<InformationStatusDto> {
  const { head, source, generation } = ctx;
  const status: InformationStatusDto = {
    generation, head, source, state: 'blocked', audit: null, counts: null, reason: null,
    phase: job?.phase ?? 'idle', done: job?.done ?? 0, total: job?.total ?? 0, operationId: job?.operationId ?? null,
  };
  if (job) return status;
  if (store.pending(ctx.key)) return { ...status, reason: 'UNVERIFIED' };
  if (!head) {
    if (store.published(ctx.key)) return { ...status, reason: 'BRANCH_DELETED' };
    return ctx.writable ? { ...status, state: 'not_indexed' } : { ...status, reason: 'ACCESS_DENIED' };
  }
  try {
    const trusted = !!admitted(store, ctx);
    const { manifest } = inspectTree(await ctx.git.readTree(head), ctx.pin, (await ctx.git.commit(head)).author, trusted);
    return inspectedStatus(status, trusted, ctx.writable, manifest);
  } catch (error) {
    logEvent('warn', 'INFORMATION_INSPECTION_FAILED', {}, error);
    return { ...status, reason: 'FOREIGN_BRANCH' };
  }
}

export function operations(deps: InformationDeps, store: Store) {
  const active = new Map<string, Job>();
  const retry = retryBuffer();
  const context = (owner: Requester, id: string) => observe(deps, owner, id);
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
    const ctx = await context(owner, id);
    const fingerprint = sha256Hex(canonicalJson(command));
    const existing = store.previous(id, ctx.generation, command.requestId);
    if (existing && existing.fingerprint !== fingerprint) throw new ApiFailure('REQUEST_ID_REUSED');
    if (existing?.state === 'failed') throw new ApiFailure('ACTION_UNAVAILABLE');
    if (existing) return describe(store, ctx, active.get(ctx.key));
    const row = reserve(store, ctx, command, fingerprint);
    const job: Job = { context: ctx, controller: new AbortController(), sequence: row.sequence, operationId: command.requestId,
      phase: 'reading', done: 0, total: 0, sent: false, phaseStart: performance.now(), durations: new Map() };
    active.set(ctx.key, job);
    const started = Date.now();
    let reason: InformationStatusDto['reason'] = null;
    let limit: InformationStatusDto['limit'];
    try {
      await execute(deps, store, ctx, job, retry, row, command);
    } catch (error) {
      if (!job.sent) store.finish(job.sequence, null);
      reason = job.sent ? 'UNVERIFIED' : job.controller.signal.aborted ? 'CANCELLED' : failure(error);
      if (error instanceof IndexLimit) limit = error.limit;
      logEvent('warn', 'INFORMATION_OPERATION_FAILED', { 'reason.code': reason, 'index.phase': job.phase,
        'limit.resource': limit?.resource, 'limit.actual': limit?.actual, 'limit.maximum': limit?.maximum }, error);
    } finally {
      active.delete(ctx.key);
      advance(job, 'idle');
      for (const [phase, duration] of job.durations) {
        logEvent('info', 'INFORMATION_PHASE', { 'index.phase': phase, duration_ms: Math.round(duration) });
      }
      logEvent('info', 'INFORMATION_OPERATION', { duration_ms: Date.now() - started, 'operation.outcome': reason ?? 'success' });
    }
    const result = await status(owner, id);
    return reason ? { ...result, reason, ...(limit && { limit }) } : result;
  }
  function stop() {
    retry.clear();
    for (const job of active.values()) if (!job.sent) job.controller.abort();
  }
  return { status, start, cancel, recheck, stop, clearRetry: retry.clear };
}
