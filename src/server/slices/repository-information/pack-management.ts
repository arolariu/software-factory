import { randomUUID } from 'node:crypto';
import type { Requester } from '../../../shared/core/types.js';
import { maxLanguageBytes, maxPackStorageBytes } from '../../../shared/slices/repository-information/limits.js';
import type { PackCommandDto, PackProblemDto, PackProgressDto, PackReviewDto, PackSelectionDto,
  PackStorageDto } from '../../../shared/slices/repository-information/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { languagePacks } from './catalog.js';
import { bindings, configured, factorySettings } from './configuration.js';
import { ownerReady, recipes } from './model-catalog.js';
import { packFailure } from './operations.js';
import type { informationStore } from './store.js';
import type { InformationDeps, Pack } from './types.js';

type Store = ReturnType<typeof informationStore>['configuration'];
type Packs = NonNullable<InformationDeps['packs']>;
type Installed = Awaited<ReturnType<Packs['storage']>>;
type Review = { view: PackReviewDto; pack: Pack; revision: number; settings: string };
type Active = { progress: PackProgressDto; session: string; controller: AbortController };
const available = [...languagePacks, ...recipes].filter(pack => pack.files.length);

function selected({ packId, action }: PackSelectionDto) {
  const pack = available.find(item => item.id === packId);
  if (!pack || (action === 'download' && 'descriptor' in pack && !ownerReady(pack))) throw new ApiFailure('INVALID_REQUEST');
  return pack;
}

function problem(error: unknown): PackProblemDto {
  if (error instanceof ApiFailure) throw error;
  return { reason: packFailure(error) };
}

function usage(deps: InformationDeps, store: Store, owner: Requester) {
  const defaults = factorySettings(store);
  const connections = bindings(deps, owner).map(binding => configured(store, binding, defaults));
  const digest = sha256Hex(canonicalJson([defaults.revision, connections.map(item =>
    [item.binding, item.revision, item.processingRevision, item.queryRevision])]));
  function impact(pack: Pack) {
    const files = new Set(pack.files.map(file => file.sha256));
    const related = available.filter(item => item.files.some(file => files.has(file.sha256)));
    const affected = connections.filter(({ settings }) => related.some(item => 'descriptor' in item ?
      settings.model === item.id : !settings.formats || settings.formats.includes(item.id))).map(item => item.id);
    return { affected, sharedWith: related.filter(item => item.id !== pack.id).map(item => item.id) };
  }
  return { digest, impact };
}

function installed(current: Installed, pack: Pack, affected: string[]): PackStorageDto['packs'][number] {
  const present = pack.files.filter(file => current.present.has(file.sha256));
  const state = present.some(file => !current.valid.has(file.sha256)) ? 'invalid' :
    !present.length ? 'missing' : present.length === pack.files.length ? 'installed' : 'partial';
  return { id: pack.id, state, affected, busy: present.some(file => current.busy(file.sha256)),
    installedBytes: present.reduce((total, file) => total + current.present.get(file.sha256)!, 0) };
}

function sessionKey(owner: Requester, session: string) {
  return sha256Hex(canonicalJson([owner.id, session]));
}

function requireOwner(deps: InformationDeps, owner: Requester, session: string) {
  if (deps.sessionOwner && deps.sessionOwner(session)?.id !== owner.id) throw new ApiFailure('ACCESS_DENIED');
}

function reviewCache(deps: InformationDeps, store: Store) {
  // One outstanding decision per session. A later inspection also supersedes a slow one.
  const pending = new Map<string, { review?: Review }>();
  function check(owner: Requester, session: string, review: Review, removed = 0) {
    requireOwner(deps, owner, session);
    if (Date.now() >= review.view.expiresAt || deps.packs?.revision() !== review.revision + removed ||
      usage(deps, store, owner).digest !== review.settings) throw new ApiFailure('ACTION_UNAVAILABLE');
  }
  async function plan(owner: Requester, session: string, input: PackSelectionDto): Promise<PackReviewDto | PackProblemDto> {
    const key = sessionKey(owner, session);
    pending.delete(key);
    const pack = selected(input);
    if (!deps.packs) return { reason: 'PACK_MISSING' };
    if (pending.size >= 8) pending.delete(pending.keys().next().value!);
    const ticket: { review?: Review } = {};
    pending.set(key, ticket);
    const revision = deps.packs.revision();
    const { digest: settings, impact } = usage(deps, store, owner);
    const expiresAt = Date.now() + 300_000;
    try {
      const remove = input.action === 'remove';
      const plan = remove ? await deps.packs.removalPlan(pack) : await deps.packs.plan([pack]);
      if (pending.get(key) !== ticket || (remove && !plan.files.some(file => file.installed))) {
        throw new ApiFailure('ACTION_UNAVAILABLE');
      }
      const digest = sha256Hex(canonicalJson([key, input, plan.digest, settings, revision, randomUUID()]));
      const view = { ...input, ...impact(pack), digest, expiresAt, plan };
      const review = { view, pack, revision, settings };
      check(owner, session, review);
      ticket.review = review;
      return view;
    } catch (error) { return problem(error); }
  }
  const reserve = deps.db.transaction((owner: Requester, session: string, command: PackCommandDto) => {
    const key = sessionKey(owner, session);
    if (!store.begin(command.requestId, ['packs', key, command])) return;
    const review = pending.get(key)?.review;
    if (!review || review.view.digest !== command.digest) throw new ApiFailure('ACTION_UNAVAILABLE');
    pending.delete(key);
    check(owner, session, review);
    return review;
  });
  return { plan, reserve: reserve.immediate, check, clear: () => pending.clear() };
}

function progress(requestId: string, review?: Review): PackProgressDto {
  if (!review) return { version: 1, requestId, state: 'confirmed', done: 0, total: 0 };
  const remove = review.view.action === 'remove';
  const total = review.view.plan.files.filter(file => file.installed === remove).length;
  return { version: 1, requestId, state: remove ? 'removing' : 'downloading', done: 0, total };
}

export function packManagement(deps: InformationDeps, store: Store) {
  const reviews = reviewCache(deps, store);
  const active = new Map<string, Active>();
  function operation(owner: Requester, session: string, requestId: string) {
    const job = active.get(requestId);
    if (!job || job.session !== sessionKey(owner, session)) throw new ApiFailure('ACTION_UNAVAILABLE');
    return job;
  }
  async function storage(owner: Requester, session: string): Promise<PackStorageDto | PackProblemDto> {
    if (!deps.packs) return { reason: 'PACK_MISSING' };
    try {
      const current = await deps.packs.storage();
      requireOwner(deps, owner, session);
      const { impact } = usage(deps, store, owner);
      return { version: 1, storageBytes: current.bytes, languageBytes: current.language,
        maxStorageBytes: maxPackStorageBytes, maxLanguageBytes,
        packs: available.map(pack => installed(current, pack, impact(pack).affected)) };
    } catch (error) { return problem(error); }
  }
  async function start(owner: Requester, session: string, command: PackCommandDto): Promise<PackProgressDto | PackProblemDto> {
    const packs = deps.packs;
    if (!packs) return { reason: 'PACK_MISSING' };
    const { requestId } = command;
    const review = reviews.reserve(owner, session, command);
    const status = progress(requestId, review);
    if (!review) return status;
    const controller = new AbortController();
    active.set(requestId, { progress: status, session: sessionKey(owner, session), controller });
    try {
      const { plan, action } = review.view;
      if (action === 'remove') {
        await packs.removeReviewed(review.pack, plan.digest, removed => {
          status.done = removed;
          reviews.check(owner, session, review, removed);
          controller.signal.throwIfAborted();
        });
      } else {
        await packs.install(plan, controller.signal, async done => { status.done = done; }, () => reviews.check(owner, session, review));
      }
      store.finish(requestId, true);
      return progress(requestId);
    } catch (error) {
      store.finish(requestId, false);
      return controller.signal.aborted ? { reason: 'CANCELLED' } : problem(error);
    } finally { active.delete(requestId); }
  }
  return {
    storage, plan: reviews.plan, start,
    status: (owner: Requester, session: string, id: string) => operation(owner, session, id).progress,
    cancel(owner: Requester, session: string, id: string) {
      const job = operation(owner, session, id);
      if (job.progress.state !== 'downloading') throw new ApiFailure('ACTION_UNAVAILABLE');
      job.controller.abort();
      return job.progress;
    },
    stop() {
      reviews.clear();
      for (const job of active.values()) job.controller.abort();
    },
  };
}
