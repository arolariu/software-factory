import { randomUUID } from 'node:crypto';
import type { Requester } from '../../../shared/core/types.js';
import type { InformationCommandDto, InformationDiscoveryDto, InformationDiscoveryProblemDto, InformationPageDto,
  InformationSelectionDto, InformationStatusDto, PackPlanDto } from '../../../shared/slices/repository-information/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { BeforeDispatchFailure, ProviderFailure } from '../artifacts/module.js';
import { inspectTree, rebuildImported } from './adoption.js';
import { configured } from './configuration.js';
import { bindingDigest, discoveryCache } from './discovery.js';
import { groupId, IndexLimit, selectionDigest, selectInventory } from './inventory.js';
import { policyVersion } from './policy.js';
import { publication, treeDigest } from './publication.js';
import type { evidenceReader } from './reader.js';
import { buildSnapshot, validateSnapshot } from './snapshot.js';
import { type informationStore, receiptFingerprint } from './store.js';
import type { InformationDeps, SnapshotKey, SnapshotTree, SourceObservation } from './types.js';

type Context = Awaited<ReturnType<typeof observe>>;
type Observer = (owner: Requester, id: string, signal?: AbortSignal, session?: string) => Promise<Context>;
type LocalBinding = Pick<Context, 'owner' | 'id' | 'generation' | 'session' | 'reviews'>;
type Store = ReturnType<typeof informationStore>;
interface Reader {
  clear(id?: string): void;
  stop(): void;
  watch(owner: Requester, id: string): {
    observed(binding: Partial<SnapshotKey['binding']>): void;
    rejected(error: unknown): void;
  };
}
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

export function selectionFor(deps: InformationDeps, store: Store, { id, generation, key }: {
  id: string; generation: number; key: string;
}) {
  const { settings, processingRevision, queryRevision } = configured(store.configuration, { id, generation, key });
  const embedding = deps.embedding.forConnection?.(id, settings.model) ?? deps.embedding;
  const settingsDigest = sha256Hex(canonicalJson([processingRevision, queryRevision, settings]));
  return { embedding, requiresModel: !!embedding.pack, recipe: sha256Hex(canonicalJson(embedding.descriptor)),
    settings, formats: settings.formats, processingRevision, queryRevision, settingsDigest };
}

function currentSettings(deps: InformationDeps, store: Store, ctx: Context, sent = false) {
  const current = selectionFor(deps, store, ctx);
  // Once dispatched, the receipt pins processing, not the policy used by future searches.
  return current.recipe === ctx.recipe && (sent ? current.processingRevision === ctx.processingRevision :
    current.settingsDigest === ctx.settingsDigest);
}

function requireSettings(deps: InformationDeps, store: Store, ctx: Context) {
  if (!currentSettings(deps, store, ctx)) throw new Error('PACK_REVIEW_CHANGED');
}

export async function observe(deps: InformationDeps, observer: Pick<Reader, 'watch'> & {
  reviews: ReturnType<typeof discoveryCache>; clear(id: string): void; store: Store;
}, owner: Requester, id: string, signal = AbortSignal.timeout(30_000), session?: string) {
  signal.throwIfAborted();
  const watch = observer.watch(owner, id);
  const { reviews } = observer;
  try {
    // A later probe can stall or fail. Retire mismatches before awaiting it.
    const observed = (fresh: SourceObservation) => {
      reviews.retire(owner, id, { fresh });
      if (fresh.writable === false) observer.clear(id);
      if (fresh.ref) watch.observed({ refDigest: sha256Hex(fresh.ref) });
    };
    const access = await deps.access(owner, id, observed);
    const host = access.host ?? 'local';
    const authority = { generation: access.generation, principal: sha256Hex(canonicalJson([host, access.author])) };
    observed(access);
    watch.observed(authority);
    signal.throwIfAborted();
    const git = publication(access.git);
    const pin = await access.reader.pin(signal, observed);
    const key = sha256Hex(canonicalJson([host, pin.repositoryId]));
    const revision = { key, refDigest: sha256Hex(pin.ref), pinDigest: sha256Hex(canonicalJson(pin)) };
    reviews.retire(owner, id, { fresh: { ...access, key, pin } });
    watch.observed(revision);
    signal.throwIfAborted();
    const head = await git.head();
    watch.observed({ head });
    const source = { ref: pin.ref, commit: pin.commit };
    const binding = { ...authority, ...revision, head };
    const ctx = { ...access, git, pin, head, key, source, binding, id, owner, reviews, packs: deps.packs,
      session: deps.sessionOwner && session, ...selectionFor(deps, observer.store, { id, key, generation: access.generation }),
      rejected: watch.rejected };
    reviews.retire(owner, id, { fresh: ctx });
    signal.throwIfAborted();
    return ctx;
  } catch (error) {
    if (failure(error) === 'ACCESS_DENIED' || invalidClassicBinding(error)) {
      reviews.retire(owner, id);
      observer.clear(id);
    }
    if (!signal.aborted || signal.reason !== error) watch.rejected(error);
    throw error;
  }
}

const packReasons = ['PACK_MISSING', 'PACK_REVIEW_CHANGED', 'PACK_BUSY', 'PACK_FULL', 'INVALID_PACK',
  'PACK_DOWNLOAD_FAILED', 'PACK_STORAGE_FAILED', 'PACK_TIMEOUT'] as const;

export function packFailure(error: unknown) {
  if (error instanceof Error && error.name === 'TimeoutError') return 'PACK_TIMEOUT';
  if (error instanceof Error && 'code' in error && error.code === 'ENOSPC') return 'PACK_FULL';
  return packReasons.find(reason => error instanceof Error && reason === error.message) ?? 'PACK_STORAGE_FAILED';
}

function invalidClassicBinding(error: unknown) {
  return error instanceof ApiFailure && ['LOCAL_GIT_CHANGED', 'LOCAL_GIT_DRIFT', 'LOCAL_GIT_UNSAFE'].includes(error.code);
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
      'SOURCE_CHANGED', 'UNVERIFIED', 'ACCESS_DENIED', 'PUSH_REFUSED', 'CACHE_UNAVAILABLE', 'MODEL_UNAVAILABLE', ...packReasons] as const;
    return reasons.find(reason => reason === error.message) ?? 'FAILED';
  }
  return 'FAILED';
}

function operationFailure(job: Job, error: unknown) {
  const signal = job.controller.signal;
  const reason = job.sent ? 'UNVERIFIED' : signal.aborted && signal.reason?.message !== 'PACK_REVIEW_CHANGED' ?
    'CANCELLED' : failure(signal.aborted ? signal.reason : error);
  const limit = reason === 'LIMIT_EXCEEDED' && error instanceof IndexLimit ? error.limit : undefined;
  logEvent('warn', 'INFORMATION_OPERATION_FAILED', { 'reason.code': reason, 'index.phase': job.phase,
    'limit.resource': limit?.resource, 'limit.actual': limit?.actual, 'limit.maximum': limit?.maximum }, error);
  return { reason, ...(limit && { limit }) };
}

export function scopeOf(store: Store, ctx: Pick<Context, 'id' | 'generation' | 'key' | 'pin'>) {
  return store.scope(ctx.id, ctx.generation, ctx.key, ctx.pin.ref, policyVersion);
}

export function contextChange(ctx: SnapshotKey['binding'], fresh: Partial<SnapshotKey['binding']>) {
  if (('principal' in fresh && ctx.principal !== fresh.principal) || ('generation' in fresh && ctx.generation !== fresh.generation) ||
      ('key' in fresh && ctx.key !== fresh.key)) return 'ACCESS_DENIED';
  if ('head' in fresh && ctx.head !== fresh.head) return 'HEAD_CHANGED';
  if ('refDigest' in fresh && ctx.refDigest !== fresh.refDigest) return 'SOURCE_CHANGED';
  return 'pinDigest' in fresh && ctx.pinDigest !== fresh.pinDigest ? 'SOURCE_CHANGED' : null;
}

function bindingCurrent(deps: InformationDeps, ctx: LocalBinding) {
  if (deps.localGeneration && deps.localGeneration(ctx.owner, ctx.id) !== ctx.generation) {
    ctx.reviews.retire(ctx.owner, ctx.id);
    return false;
  }
  if (ctx.session && deps.sessionOwner?.(ctx.session)?.id !== ctx.owner.id) {
    ctx.reviews.retire(ctx.owner, ctx.id, { session: ctx.session });
    return false;
  }
  return true;
}

export function requireBinding(deps: InformationDeps, ctx: LocalBinding) {
  if (!bindingCurrent(deps, ctx)) throw new ApiFailure('ACCESS_DENIED');
}

function denied(ctx: Context): InformationStatusDto {
  return { ...baseStatus(ctx), source: null, head: null, reason: 'ACCESS_DENIED' };
}

function operationChange(ctx: Context, fresh: Context): InformationStatusDto['reason'] {
  return contextChange(ctx.binding, fresh.binding) ??
    (ctx.recipe !== fresh.recipe || ctx.settingsDigest !== fresh.settingsDigest ? 'PACK_REVIEW_CHANGED' : null);
}

// A verified parent permits a guarded rebuild, not necessarily admission of its contents.
export function knownHead(store: Store, ctx: Pick<Context, 'id' | 'generation' | 'key' | 'head'>) {
  const latest = store.latest(ctx.id, ctx.generation);
  if (latest?.repositoryKey !== ctx.key || !ctx.head || latest.head !== ctx.head) return null;
  return latest;
}

function checkedTree(ctx: Context, tree: SnapshotTree, author: string, known: boolean, malformed: string) {
  try {
    return inspectTree(tree, ctx.pin, author, known, ctx.embedding.descriptor);
  } catch (error) {
    // Only a completed tree can fail schema, digest or shard validation. Git outages are not evidence of drift.
    if (failure(error) === 'FAILED') throw new Error(malformed);
    throw error;
  }
}

export function inspectSnapshot(store: Store, ctx: Context, tree: SnapshotTree, author: string,
  malformed: 'FOREIGN_BRANCH' | 'UNVERIFIED' = 'FOREIGN_BRANCH') {
  const receipt = knownHead(store, ctx);
  const known = !!receipt;
  const { manifest, prior, structure } = checkedTree(ctx, tree, author, known, malformed);
  if (receipt && (receipt.scopeDigest || receipt.digest) && receipt.digest !== treeDigest(tree)) throw new Error('FOREIGN_BRANCH');
  let admitted = false;
  const supported = prior ?? structure;
  if (supported && receipt?.scopeDigest && receipt.processingRevision === ctx.processingRevision) {
    const scope = scopeOf(store, ctx);
    admitted = receipt.scopeDigest === scope.digest && supported.manifest.selectionDigest === selectionDigest(scope.groups);
  }
  const verify = !known || (!ctx.writable && !admitted && !!supported && manifest.source.ref === ctx.pin.ref);
  return { manifest, prior, structure, verify, admitted: admitted && !!prior };
}

// A refusal to write is not a revocation of access to trusted evidence.
class WriteDenied extends ApiFailure {}

function requireMatch(ctx: Context, command: InformationCommandDto) {
  if (ctx.generation !== command.generation || ctx.head !== command.expectedHead ||
    canonicalJson(ctx.source) !== canonicalJson(command.expectedSource)) throw new ApiFailure('ACTION_UNAVAILABLE');
  if (!ctx.writable && command.action !== 'adopt') throw new WriteDenied('ACCESS_DENIED');
}

function requireAction(store: Store, ctx: Context, action: InformationSelectionDto['action'], reviewed: Reviewed) {
  if (!ctx.writable && action !== 'adopt') throw new WriteDenied('ACCESS_DENIED');
  const prior = knownHead(store, ctx);
  const verify = !prior || (!ctx.writable &&
    (prior.scopeDigest !== reviewed.scopeDigest || prior.processingRevision !== ctx.processingRevision));
  const expected = ctx.head ? (verify ? 'adopt' : 'reindex') : store.published(ctx.key) ? null : 'index';
  if (action !== expected || store.pending(ctx.key)) throw new ApiFailure('ACTION_UNAVAILABLE');
  return prior;
}

function reserve(store: Store, ctx: Context, command: InformationCommandDto, fingerprint: string, reviewed: Reviewed) {
  const prior = requireAction(store, ctx, command.action, reviewed);
  const row = {
    connectionId: ctx.id, generation: ctx.generation, repositoryKey: ctx.key, fingerprint, requestId: command.requestId,
    source: ctx.pin.commit, parent: ctx.head, marker: randomUUID(), authorHash: sha256Hex(ctx.author),
    adopted: Number(command.action === 'adopt' || !!prior?.adopted), head: null, digest: '', state: 'staging' as const,
  };
  const receipt = store.reserve(row, {
    ref: ctx.pin.ref, policy: policyVersion, expected: reviewed.scopeDigest, groups: reviewed.groups,
    processingRevision: ctx.processingRevision,
  });
  return { ...row, ...receipt };
}

async function previousSnapshot(store: Store, ctx: Context, action: InformationCommandDto['action']) {
  if (!ctx.head) return { previous: new Map<string, string>(), prior: null };
  const previous = await ctx.git.readTree(ctx.head);
  const { author } = await ctx.git.commit(ctx.head);
  const { manifest, prior, structure, verify, admitted } = inspectSnapshot(store, ctx, previous, author);
  if (verify !== (action === 'adopt')) throw new Error('HEAD_CHANGED');
  const { source } = manifest;
  const rebuild = !verify && (!admitted || source.ref !== ctx.pin.ref);
  return { previous, prior: rebuild ? null : prior, structure };
}

export async function withEncoder<T>(ctx: Context, signal: AbortSignal, check: () => void,
  use: (encoder: Awaited<ReturnType<InformationDeps['embedding']['open']>>) => Promise<T>) {
  const encoder = await ctx.embedding.open(signal);
  try {
    check();
    if (sha256Hex(canonicalJson(encoder.descriptor)) !== ctx.recipe) throw new Error('MODEL_UNAVAILABLE');
    return await use(encoder);
  } finally { await encoder.release?.(); }
}

function unchanged(ctx: Context, action: InformationSelectionDto['action'],
  prior: Awaited<ReturnType<typeof previousSnapshot>>['prior'], groups: readonly string[]) {
  return action === 'reindex' && prior?.manifest.indexMetadata.graphVersion === 6 && prior.manifest.source.commit === ctx.pin.commit &&
    prior.manifest.selectionDigest === selectionDigest(groups);
}

async function stage(store: Store, ctx: Context, job: Job, adopted: boolean, action: InformationCommandDto['action'],
  inventory: ReturnType<typeof selectInventory>, check: () => void, localVectors: boolean) {
  const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(15 * 60_000)]);
  const { previous, prior, structure } = await previousSnapshot(store, ctx, action);
  check();
  // An admitted head already binds this exact selection and recipe. execute still rechecks access and both refs.
  if (unchanged(ctx, action, prior, inventory.groups)) return { verifiedDigest: treeDigest(previous) };
  signal.throwIfAborted();
  const input: Omit<Parameters<typeof buildSnapshot>[0], 'encoder'> = {
    checkReview: check,
    reader: ctx.reader, packs: ctx.packs, pin: ctx.pin, author: ctx.author, inventory, now: () => new Date(),
    prior: localVectors ? prior : null,
    // Re-screen an adopted head at a new tip without relying on access to its history.
    rebuildStructure: adopted,
    progress(phase, done, total) {
      advance(job, phase);
      job.done = done;
      job.total = total;
    },
  };
  if (action === 'adopt' && structure) {
    await rebuildImported(structure, input, signal, check);
    return { verifiedDigest: treeDigest(previous) };
  }
  advance(job, 'embedding');
  const result = await withEncoder(ctx, signal, check, async encoder => {
    if (action === 'adopt') {
      if (!prior) throw new Error('INCOMPATIBLE');
      await rebuildImported(prior, { ...input, encoder }, signal, check);
      return null;
    }
    return buildSnapshot({ ...input, encoder }, signal);
  });
  if (!result) return { verifiedDigest: treeDigest(previous) };
  signal.throwIfAborted();
  const old = new Set(prior?.manifest.indexMetadata.shards.map(shard => shard.digest));
  const { counts, shards } = result.manifest.indexMetadata;
  logEvent('info', 'INFORMATION_STAGED', {
    'files.reused': shards.filter(shard => old.has(shard.digest)).length, 'files.count': counts.files,
    'bytes.count': shards.reduce((n, s) => n + s.bytes, 0),
  });
  return result.kind === 'unchanged' ? { verifiedDigest: treeDigest(previous) } : { tree: result.tree, previous };
}

function retryBuffer(reader: Reader, reviews: ReturnType<typeof discoveryCache>) {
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
          if (failure(error) === 'ACCESS_DENIED' || invalidClassicBinding(error)) {
            clear(id);
            if (invalidClassicBinding(error) || error instanceof ProviderFailure || error instanceof BeforeDispatchFailure) reviews.retire(owner, id);
          }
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
      const { reason } = failure;
      if (reason !== 'MODEL_UNAVAILABLE' && reason !== 'CANCELLED' && reason !== 'LIMIT_EXCEEDED' &&
        !packReasons.some(code => code !== 'PACK_REVIEW_CHANGED' && code === reason)) return;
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

async function localPlan(ctx: { packs?: InformationDeps['packs'] }, reviewed: Pick<Reviewed, 'inventory'>,
  selection: InformationSelectionDto, model?: InformationDeps['embedding']['pack'] | 'unchanged') {
  if (!ctx.packs) return { reason: 'PACK_MISSING' } as const;
  try {
    const inventory = selectInventory(reviewed.inventory, selection.selected);
    if (model === 'unchanged') return await ctx.packs.plan([]);
    return await ctx.packs.plan(model ? [...inventory.packs, model] : inventory.packs);
  } catch (error) {
    if (error instanceof IndexLimit) return { reason: 'LIMIT_EXCEEDED', limit: error.limit } as const;
    return { reason: packFailure(error) };
  }
}

async function planModel(store: Store, ctx: Context, action: InformationSelectionDto['action'], reviewed: Reviewed) {
  if (!ctx.embedding.pack || !ctx.head) return ctx.embedding.pack;
  // Inspect the pinned head before authorizing any transfer, never select a model from it.
  try {
    const { structure, prior } = await previousSnapshot(store, ctx, action);
    if (unchanged(ctx, action, prior, reviewed.groups.map(groupId))) return 'unchanged' as const;
    return action === 'adopt' && structure ? undefined : ctx.embedding.pack;
  } catch (error) {
    ctx.rejected(error);
    throw new ApiFailure('ACTION_UNAVAILABLE');
  }
}

async function install(job: Job, approved: PackPlanDto, revalidate: () => Promise<Context>,
  checkOwner: (phase: 'request' | 'publish') => void) {
  const { packs } = job.context;
  if (!packs) throw new Error('PACK_MISSING');
  advance(job, 'downloading');
  job.total = approved.files.filter(file => !file.installed).length;
  try {
    await packs.install(approved, job.controller.signal, async completed => {
      job.done = completed;
      await revalidate();
    }, checkOwner);
    job.done = job.total;
  } catch (error) {
    if (error instanceof ApiFailure || !['TIMEOUT', 'FAILED'].includes(failure(error)!)) throw error;
    throw new Error(packFailure(error));
  }
}

async function checkPacks(job: Job, command: InformationCommandDto, reviewed: Reviewed, approved: PackPlanDto,
  revalidate: () => Promise<Context>, checkReview: (phase: 'request' | 'publish') => void) {
  if (approved.missingBytes) await install(job, approved, revalidate, checkReview);
  const model = job.context.embedding.pack;
  const live = await localPlan(job.context, reviewed, command,
    !approved.packs.length ? 'unchanged' : model && approved.packs.some(pack => pack.id === model.id) ? model : undefined);
  if ('reason' in live) throw new Error(live.reason);
  const expected = { ...approved, digest: live.digest, files: approved.files.map(file => ({ ...file, installed: true })),
    missingBytes: 0, storageBytes: 0 };
  if (canonicalJson(live) !== canonicalJson(expected) || (!approved.missingBytes && approved.digest !== live.digest)) {
    throw new Error('PACK_REVIEW_CHANGED');
  }
  return approved.missingBytes ? revalidate() : job.context;
}

// A restored database proves the recipe, not that this runtime reproduces the old float32 bytes.
const encodedHeads = new WeakMap<InformationDeps['embedding'], Map<string, string>>();

function rememberEncodedHead(runtime: InformationDeps['embedding'], id: string, head: string) {
  const heads = encodedHeads.get(runtime) ?? new Map<string, string>();
  heads.delete(id);
  if (heads.size >= 64) heads.delete(heads.keys().next().value!);
  heads.set(id, head);
  encodedHeads.set(runtime, heads);
}

async function execute(deps: InformationDeps, store: Store, observe: Observer, ctx: Context, job: Job, retry: ReturnType<typeof retryBuffer>,
  row: ReturnType<typeof reserve>, command: InformationCommandDto, reviewed: Reviewed, approved?: PackPlanDto) {
  function check() {
    job.controller.signal.throwIfAborted();
    requireBinding(deps, ctx);
    if (store.pending(ctx.key)?.sequence !== row.sequence || scopeOf(store, ctx).digest !== row.scopeDigest ||
      !currentSettings(deps, store, ctx, job.sent)) {
      throw new Error('PACK_REVIEW_CHANGED');
    }
  }
  function checkReview(phase?: 'request' | 'publish') {
    check();
    // The last approved transfer may finish after folder expiry, never the subsequent source processing.
    if (phase !== 'publish') reviewed.check();
  }
  async function revalidate() {
    const fresh = await observe(ctx.owner, ctx.id);
    const changed = operationChange(ctx, fresh);
    if (changed) throw new Error(changed);
    requireMatch(fresh, command);
    check();
    return fresh;
  }
  const inventory = selectInventory(reviewed.inventory, command.selected);
  check();
  const current = approved ? await checkPacks(job, command, reviewed, approved, revalidate, checkReview) : ctx;
  checkReview();
  const key = sha256Hex(canonicalJson([reviewed.retryDigest, row.scopeDigest, command.selected, ctx.author]));
  const cached = command.action === 'adopt' ? undefined : retry.take(key);
  const runtime = deps.embedding;
  const staged = cached ?? await stage(store, current, job, !!row.adopted, command.action, inventory, checkReview,
    encodedHeads.get(runtime)?.get(ctx.id) === ctx.head);
  advance(job, 'verifying');
  const fresh = await revalidate();
  if ('verifiedDigest' in staged) {
    reviewed.check();
    store.finish(job.sequence, ctx.head, staged.verifiedDigest);
    if (command.action === 'adopt' && ctx.head) rememberEncodedHead(runtime, ctx.id, ctx.head);
    return;
  }
  const digest = treeDigest(staged.tree);
  const head = await fresh.git.publish({ ...row, digest }, staged.tree, staged.previous, () => {
    checkReview();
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
  store.finish(job.sequence, head);
  rememberEncodedHead(runtime, ctx.id, head);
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
    requireSettings(deps, store, ctx);
    const { manifest, verify, admitted } = inspectSnapshot(store, ctx, tree, author);
    const { lastIndexedAt, lastIndexedBy, indexMetadata } = manifest;
    status.audit = { lastIndexedAt, lastIndexedBy, source: manifest.source };
    const { files, sections, symbols, references, skipped } = indexMetadata.counts;
    if (verify || !admitted) ctx.rejected(new Error('UNVERIFIED'));
    status.counts = { files, sections, symbols, references, skipped,
      ...(manifest.schemaVersion === 5 && { vectors: manifest.indexMetadata.counts.vectors }),
      ...('coverage' in indexMetadata.counts && { coverage: indexMetadata.counts.coverage }) };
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

export function observationState(store: Store, reader: Reader) {
  const reviews = discoveryCache(ctx => scopeOf(store, ctx));
  const retry = retryBuffer(reader, reviews);
  return { store, retry, reviews, watch: retry.watch, clear: retry.clear };
}

export function operations(deps: InformationDeps, store: Store, reader: ReturnType<typeof evidenceReader>) {
  const active = new Map<string, Job>();
  const { retry, reviews } = reader.observer;
  const read: Observer = observe.bind(null, deps, reader.observer);
  const reviewing = new Map<AbortController, string>();
  let epoch = 0;
  let inspection = 0;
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
  async function discover(owner: Requester, id: string, signal: AbortSignal, page?: InformationPageDto,
    session?: string): Promise<InformationDiscoveryDto> {
    const controller = new AbortController();
    reviewing.set(controller, id);
    try {
      const combined = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(30_000)]);
      return await discoverPage(owner, id, combined, page, session);
    } finally {
      reviewing.delete(controller);
    }
  }
  async function discoverPage(owner: Requester, id: string, combined: AbortSignal, page?: InformationPageDto, session?: string) {
    const ctx = await read(owner, id, combined, session);
    combined.throwIfAborted();
    if (!ctx.writable && (await describe(deps, store, ctx)).reason !== 'ADOPTION_REQUIRED') throw new WriteDenied('ACCESS_DENIED');
    const result = await reviews.discover(ctx, combined, page);
    combined.throwIfAborted();
    requireBinding(deps, ctx);
    if (!currentSettings(deps, store, ctx)) {
      reviews.retire(owner, id, { fresh: { ...ctx, ...selectionFor(deps, store, ctx) } });
      throw new ApiFailure('ACTION_UNAVAILABLE');
    }
    return result;
  }
  async function plan(owner: Requester, id: string, selection: InformationSelectionDto,
    session?: string): Promise<PackPlanDto | InformationDiscoveryProblemDto> {
    const ticket = ++inspection;
    const ctx = await read(owner, id, undefined, session);
    requireBinding(deps, ctx);
    const reviewed = reviews.reviewed(ctx, selection);
    requireAction(store, ctx, selection.action, reviewed);
    const issue = reviewed.inspect(ticket);
    const view = await localPlan(ctx, reviewed, selection, await planModel(store, ctx, selection.action, reviewed));
    const fresh = await read(owner, id, undefined, session);
    requireBinding(deps, fresh);
    requireAction(store, fresh, selection.action, reviewed);
    return 'reason' in view ? view : issue(fresh, view);
  }
  const status = async (owner: Requester, id: string) => {
    if (deps.localGeneration) {
      for (const job of active.values()) {
        if (job.context.id !== id || job.context.owner.id !== owner.id) continue;
        requireBinding(deps, job.context);
        return describe(deps, store, job.context, job);
      }
    }
    const ctx = await read(owner, id);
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
    if (!bindingCurrent(deps, ctx)) return denied(ctx);
    const fresh = await read(ctx.owner, ctx.id, undefined, ctx.session);
    const result = await describe(deps, store, fresh);
    if (!bindingCurrent(deps, ctx)) return denied(ctx);
    if (result.reason && result.reason !== 'ADOPTION_REQUIRED') return result;
    requireBinding(deps, fresh);
    const changed = operationChange(ctx, fresh);
    if (changed === 'ACCESS_DENIED') retry.clear(ctx.id);
    if (changed) return { ...result, reason: changed };
    if (result.reason && action !== 'adopt') return result;
    const recent = retry.recentFailure(fresh, store, notice);
    return recent ? { ...result, ...recent } : { ...result, reason: 'FAILED' };
  }
  async function recheck(owner: Requester, id: string) {
    const ctx = await read(owner, id);
    const pending = store.pending(ctx.key);
    // Reconcile by repository, but confirm only the original binding's receipt.
    if (pending && !active.has(ctx.key)) {
      const head = pending.state === 'sent' ? await ctx.git.reconcile(pending) : null;
      if (head || pending.state === 'staging') store.finish(pending.sequence, head);
    }
    return status(owner, id);
  }
  async function cancel(owner: Requester, id: string, operationId: string) {
    const job = [...active.values()].find(job => job.context.owner.id === owner.id &&
      job.context.id === id && job.operationId === operationId);
    if (!job) throw new ApiFailure('ACTION_UNAVAILABLE');
    const ctx = job.context;
    requireBinding(deps, ctx);
    const receipt = store.previous(id, ctx.generation, operationId);
    if (receipt?.sequence !== job.sequence || receipt.repositoryKey !== ctx.key || receipt.state !== (job.sent ? 'sent' : 'staging')) {
      throw new ApiFailure('ACTION_UNAVAILABLE');
    }
    if (!job.sent) job.controller.abort();
    return { ...baseStatus(ctx, job), source: null, head: null };
  }
  function installedOnly(owner: Requester, id: string, command: InformationCommandDto, session?: string) {
    if (command.planDigest || deps.embedding.pack) return;
    const local = reviews.localFiles(owner, id, deps.sessionOwner && session, command);
    if (!local || store.previous(id, local.generation, command.requestId)) return;
    requireBinding(deps, { owner, id, generation: local.generation, session: deps.sessionOwner && session, reviews });
    return localPlan(deps, local, command).then(view => ({
      confirm: local.confirm,
      plan: 'reason' in view || !view.missingBytes ? view : { reason: 'PACK_MISSING' as const },
    }));
  }
  async function preflight(ctx: Context, reviewed: Reviewed, command: InformationCommandDto) {
    const approved = command.planDigest && reviewed.consume(command.planDigest);
    const view = await localPlan(ctx, reviewed, command, await planModel(store, ctx, command.action, reviewed));
    if ('reason' in view) return view;
    if (!approved) return view.missingBytes ? { reason: 'PACK_MISSING' as const } : view;
    if (approved.digest !== view.digest) throw new ApiFailure('ACTION_UNAVAILABLE');
    return approved;
  }
  async function outcome(ctx: Context, action: InformationCommandDto['action'], failed?: ReturnType<typeof operationFailure>,
    notice?: FailureNotice): Promise<InformationStatusDto> {
    if (notice) return failedStatus(ctx, notice, action);
    if (!bindingCurrent(deps, ctx)) return denied(ctx);
    const result = await status(ctx.owner, ctx.id);
    if (!bindingCurrent(deps, ctx) || result.generation !== ctx.generation) return denied(ctx);
    return failed ? { ...result, ...failed } : result;
  }
  function newRequest(ctx: Context, command: InformationCommandDto) {
    const fingerprint = sha256Hex(canonicalJson([ctx.owner.id, ctx.key, command]));
    const existing = store.previous(ctx.id, ctx.generation, command.requestId);
    if (existing && existing.fingerprint !== receiptFingerprint(fingerprint, existing.scopeDigest)) throw new ApiFailure('REQUEST_ID_REUSED');
    if (existing?.state === 'failed') throw new ApiFailure('ACTION_UNAVAILABLE');
    return existing ? undefined : fingerprint;
  }
  async function start(owner: Requester, id: string, command: InformationCommandDto, session?: string): Promise<InformationStatusDto> {
    const startedIn = epoch;
    // A digestless inspection only hashes local release files. Check live authority and both refs after it.
    const inspected = await installedOnly(owner, id, command, session);
    let ctx = await read(owner, id, undefined, session);
    if (startedIn !== epoch) return { ...baseStatus(ctx), reason: 'CANCELLED' };
    requireBinding(deps, ctx);
    const fingerprint = newRequest(ctx, command);
    if (!fingerprint) return describe(deps, store, ctx, active.get(ctx.key));
    requireMatch(ctx, command);
    const reviewed = reviews.reviewed(ctx, command);
    let approved = inspected?.plan;
    if (command.planDigest || ctx.requiresModel) {
      approved = await preflight(ctx, reviewed, command);
      ctx = await read(owner, id, undefined, session);
      requireBinding(deps, ctx);
      requireMatch(ctx, command);
      reviewed.confirm(ctx);
    } else inspected?.confirm();
    if (approved && 'reason' in approved) return { ...baseStatus(ctx), ...approved };
    if (!currentSettings(deps, store, ctx)) throw new ApiFailure('ACTION_UNAVAILABLE');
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
      await execute(deps, store, read, ctx, job, retry, row, command, reviewed, approved);
    } catch (error) {
      ctx.rejected(error);
      if (!job.sent) store.finish(job.sequence, null);
      failed = operationFailure(job, error);
      if (job.phase === 'downloading' && failed.reason === 'CANCELLED') {
        return { ...baseStatus(ctx), source: null, head: null, ...failed };
      }
      notice = retry.rememberFailure(ctx, row.scopeDigest, failed);
    } finally {
      active.delete(ctx.key);
      advance(job, 'idle');
      for (const [phase, duration] of job.durations) {
        logEvent('info', 'INFORMATION_PHASE', { 'index.phase': phase, duration_ms: Math.round(duration) });
      }
      logEvent('info', 'INFORMATION_OPERATION', { duration_ms: Date.now() - started, 'operation.outcome': failed?.reason ?? 'success' });
    }
    return outcome(ctx, command.action, failed, notice);
  }
  function settingsChanged(id: string, rebuild: boolean) {
    reviews.invalidate(id);
    retry.clear(id);
    reader.settingsChanged(id, rebuild);
    for (const job of active.values()) {
      if (job.context.id === id && !job.sent) job.controller.abort(new Error('PACK_REVIEW_CHANGED'));
    }
  }
  function clearRetry(id?: string) {
    if (id) retry.invalidate(id);
    else {
      reader.stop();
      retry.clear();
    }
    for (const job of active.values()) if ((!id || job.context.id === id) && !job.sent) job.controller.abort();
    for (const [controller, connection] of reviewing) if (!id || id === connection) controller.abort();
    if (id) reviews.invalidate(id);
    else reviews.clear();
  }
  function stop() {
    epoch++;
    clearRetry();
  }
  return { status: guarded(status), discover: guarded(discover), plan: guarded(plan), start: guarded(start),
    cancel: guarded(cancel), recheck: guarded(recheck), stop, clearRetry, settingsChanged };
}
