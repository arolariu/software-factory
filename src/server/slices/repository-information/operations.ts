import { randomUUID } from 'node:crypto';
import type { Requester } from '../../../shared/core/types.js';
import type { InformationCommandDto, InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { inspectTree, rebuildImported } from './adoption.js';
import { IndexLimit } from './inventory.js';
import { publication, treeDigest } from './publication.js';
import { buildSnapshot } from './snapshot.js';
import type { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

type Context = Awaited<ReturnType<typeof observe>>;
type Store = ReturnType<typeof informationStore>;
type Progress = Pick<InformationStatusDto, 'phase' | 'done' | 'total' | 'operationId'>;
interface Job extends Progress {
  controller: AbortController;
  sequence: number;
  sent: boolean;
}

async function observe(deps: InformationDeps, owner: Requester, id: string) {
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
    if (error.name === 'TimeoutError') return 'TIMEOUT';
    switch (error.message) {
      case 'FOREIGN_BRANCH': case 'INCOMPATIBLE': case 'LIMIT_EXCEEDED': case 'HEAD_CHANGED':
      case 'SOURCE_CHANGED': case 'UNVERIFIED': case 'ACCESS_DENIED': return error.message;
    }
  }
  return 'FAILED';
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

async function stage(ctx: Context, job: Job, adopted: boolean, action: InformationCommandDto['action']) {
  const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(15 * 60_000)]);
  const previous = ctx.head ? await ctx.git.readTree(ctx.head) : new Map<string, string>();
  const prior = ctx.head ? inspectTree(previous, ctx.pin, (await ctx.git.commit(ctx.head)).author, action === 'reindex').prior : null;
  const input: Parameters<typeof buildSnapshot>[0] = {
    reader: ctx.reader, pin: ctx.pin, author: ctx.author, prior, now: () => new Date(),
    progress(phase, done, total) { Object.assign(job, { phase, done, total }); },
  };
  if (prior && adopted) {
    await rebuildImported(prior, input, signal);
    if (action === 'adopt' || prior.manifest.source.commit === ctx.pin.commit) return null;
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

async function execute(deps: InformationDeps, store: Store, ctx: Context, job: Job,
  row: ReturnType<typeof reserve>, command: InformationCommandDto) {
  const staged = await stage(ctx, job, !!row.adopted, command.action);
  job.phase = 'verifying';
  const fresh = await observe(deps, ctx.owner, ctx.id);
  if (ctx.key !== fresh.key || ctx.generation !== fresh.generation || fresh.author !== ctx.author) throw new Error('ACCESS_DENIED');
  if (ctx.head !== fresh.head) throw new Error('HEAD_CHANGED');
  if (canonicalJson(ctx.pin) !== canonicalJson(fresh.pin)) throw new Error('SOURCE_CHANGED');
  requireMatch(fresh, command);
  job.controller.signal.throwIfAborted();
  if (!staged) return store.finish(job.sequence, ctx.head);
  const digest = treeDigest(staged.tree);
  const head = await fresh.git.publish({ ...row, digest }, staged.tree, staged.previous, () => {
    job.controller.signal.throwIfAborted();
    store.dispatch(job.sequence, digest);
    job.sent = true;
    job.phase = 'publishing';
  }, () => { job.sent = false; });
  return store.finish(job.sequence, head);
}

function freshness(manifest: ReturnType<typeof inspectTree>['manifest'], source: Context['source']) {
  if (manifest.schemaVersion === 1 || manifest.source.commit !== source.commit) return 'stale';
  return manifest.indexMetadata.counts.files ? 'current' : 'empty';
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
    return { ...status, reason: failure(error) === 'INCOMPATIBLE' ? 'INCOMPATIBLE' : 'FOREIGN_BRANCH' };
  }
}

export function operations(deps: InformationDeps, store: Store) {
  const active = new Map<string, Job>();
  const context = (owner: Requester, id: string) => observe(deps, owner, id);
  const status = async (owner: Requester, id: string) => {
    const ctx = await context(owner, id);
    return describe(store, ctx, active.get(ctx.key));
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
    const job: Job = { controller: new AbortController(), sequence: row.sequence, operationId: command.requestId,
      phase: 'reading', done: 0, total: 0, sent: false };
    active.set(ctx.key, job);
    const started = Date.now();
    let reason: InformationStatusDto['reason'] = null;
    let limit: InformationStatusDto['limit'];
    try {
      await execute(deps, store, ctx, job, row, command);
    } catch (error) {
      if (!job.sent) store.finish(job.sequence, null);
      reason = job.sent ? 'UNVERIFIED' : job.controller.signal.aborted ? 'CANCELLED' : failure(error);
      if (reason === 'LIMIT_EXCEEDED' && error instanceof IndexLimit) limit = error.limit;
      logEvent('warn', 'INFORMATION_OPERATION_FAILED', { 'reason.code': reason }, error);
    } finally {
      active.delete(ctx.key);
      logEvent('info', 'INFORMATION_OPERATION', { 'duration.ms': Date.now() - started, 'operation.outcome': reason ?? 'success' });
    }
    const result = await status(owner, id);
    return reason ? { ...result, reason, ...(limit && { limit }) } : result;
  }
  return { status, start, cancel, recheck };
}
