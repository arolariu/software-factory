import type { Requester } from '../../../../shared/core/types.js';
import type { CopilotCatalogDto } from '../../../../shared/slices/identity/schemas.js';
import { modelProvider } from '../../../../shared/slices/insights/analytics.js';
import type {
  BrainstormAcceptedDto, BrainstormCommandDto, BrainstormMember, BrainstormNoticeDto, BrainstormOptionsDto, BrainstormRecoveryDto,
  StartBrainstormDto,
} from '../../../../shared/slices/issues/brainstorm.js';
import { BRAINSTORM_MAX_AGENTS } from '../../../../shared/slices/issues/constants.js';
import type { DraftedIssueDto } from '../../../../shared/slices/issues/schemas.js';
import type { ConnectionsDto } from '../../../../shared/slices/repositories/schemas.js';
import { deadline } from '../../../core/copilot/runtime.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { recordSafeFailure } from '../../../core/telemetry/errors.js';
import { BRAINSTORM_PRUNE_BATCH_SIZE } from '../constants.js';
import type { IssueDraftCoordinator } from '../drafting/coordinator.js';
import type { DiscussionDesktopReads, DraftContext, IssueIdentityPort } from '../types.js';
import { issueUpdateFingerprint } from '../updates-store.js';
import { discussionProblem, runDiscussion } from './discussion.js';
import { createSdkWorkerFactory, resolveRoster, validateModels } from './peer.js';
import { createBrainstormPool, type BrainstormWorkerFactory, type PeerLease } from './pool.js';
import type { createBrainstormPublisher } from './publisher.js';
import type { BoardBinding, BrainstormStore, LibraryQuery, RecoveryContext, RoundKey } from './store.js';

interface Recovery {
  context: DraftContext;
  evidence: RecoveryContext;
  plan: BrainstormRecoveryDto;
  required: BrainstormMember[];
  key: RoundKey;
}

export interface BrainstormServiceDeps {
  connections(owner: Requester): { items: readonly Pick<ConnectionsDto['items'][number], 'id' | 'repoId' | 'state' | 'access'>[] };
  store: BrainstormStore;
  identity: Omit<IssueIdentityPort, 'readTokens'>;
  catalog?: ((owner: Requester, accountId: string) => Promise<Pick<CopilotCatalogDto, 'models'>>) | undefined;
  workerFactory?: BrainstormWorkerFactory | undefined;
  loadDraftContext: IssueDraftCoordinator['loadDraftContext'];
  prepareCandidate(draft: DraftedIssueDto, provider: BoardBinding['provider']): DraftedIssueDto;
  publisher: ReturnType<typeof createBrainstormPublisher>;
  now?: () => number;
}

const retention = 30 * 86_400_000;

export function createBrainstormService(deps: BrainstormServiceDeps) {
  const { store, identity, catalog, now = Date.now } = deps;
  const pool = createBrainstormPool(deps.workerFactory ?? createSdkWorkerFactory());
  const active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  let closed = false;
  let pruneTimer: ReturnType<typeof setTimeout> | undefined;

  function bindingFor(owner: Requester, connectionId: string): BoardBinding {
    const connection = identity.repositoryContext(connectionId, owner);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    const access = identity.readGrant(connectionId, owner);
    if (access !== 'valid') throw new ApiFailure(access === 'denied' ? 'ACCESS_DENIED' : 'ACCESS_UNVERIFIED');
    const { provider, generation, repositoryId } = connection;
    if (provider !== 'local_git' && !(provider === 'github' && connection.target.host === 'github.com')) {
      throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    }
    return { ownerId: owner.id, connectionId, generation, repositoryId, provider };
  }

  function checkBinding(binding: BoardBinding) {
    const current = bindingFor({ id: binding.ownerId }, binding.connectionId);
    if (current.generation !== binding.generation || current.repositoryId !== binding.repositoryId ||
      current.provider !== binding.provider) throw new ApiFailure('ACCESS_UNVERIFIED');
  }

  function accessible(owner: Requester, only?: string) {
    return deps.connections(owner).items.flatMap(c => {
      if ((only && c.id !== only) || c.state !== 'connected' || c.access !== 'checked') return [];
      try { return [{ ...bindingFor(owner, c.id), repoId: c.repoId }]; }
      catch (error) {
        if (error instanceof ApiFailure && ['ACCESS_UNVERIFIED', 'ACCESS_DENIED', 'NOT_FOUND', 'CAPABILITY_UNAVAILABLE'].includes(error.code)) return [];
        throw error;
      }
    });
  }

  function accountFor(owner: Requester, pinned?: string) {
    const accounts = identity.copilotAccounts(owner);
    const eligible = accounts.items.filter(a =>
      a.host === 'github.com' && a.state === 'connected' && a.entitlement !== 'unavailable');
    const selected = pinned ?? accounts.defaultAccountId ?? eligible[0]?.id;
    return eligible.find(a => a.id === selected);
  }

  async function optionsFor(owner: Requester, binding: BoardBinding, pinned?: string): Promise<BrainstormOptionsDto> {
    const account = accountFor(owner, pinned);
    const result: BrainstormOptionsDto = {
      accountId: account?.id ?? null, available: 0, total: BRAINSTORM_MAX_AGENTS, models: [],
      availability: { available: false, reasonCode: account ? 'MODELS_UNAVAILABLE' : 'COPILOT_REAUTH_REQUIRED' },
    };
    if (!account || !catalog) return result;
    const { models } = await catalog(owner, account.id);
    checkBinding(binding);
    result.models = (models ?? []).filter(m => m.policy === 'enabled' && m.id.length <= 128 &&
      !/^(auto|unknown)$/i.test(m.id)).map(({ id, name, reasoning, defaultReasoning, tokenPricing }) => {
      const family = modelProvider(id);
      return { id, name, reasoning, defaultReasoning, ...(tokenPricing && { tokenPricing }),
        family: family === 'unknown' || family === 'other' ? null : family };
    });
    if (!result.models.length) return result;
    await pool.warm();
    checkBinding(binding);
    result.available = pool.available();
    result.availability = { available: true };
    return result;
  }

  async function recoveryFor(binding: BoardBinding, id: string): Promise<Recovery> {
    const { input, accountId } = store.seed(binding, id);
    const owner = { id: binding.ownerId };
    if (!store.read(binding, id).recovery) throw new ApiFailure('BRAINSTORM_CHANGED');
    if (!accountFor(owner, accountId)) throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
    const signal = AbortSignal.timeout(85_000);
    const context = await deadline(deps.loadDraftContext(owner, binding.connectionId, input, signal), 85_000, signal);
    checkBinding(binding);
    const evidence = { digest: issueUpdateFingerprint(context), verified: !context.missingContext?.length };
    const plan = store.preview(binding, id, evidence);
    const { round, guidanceSequence, roster, progress } = store.read(binding, id);
    // The plan names just the opening stage. Every proposal still needs the whole ballot, then the writer.
    const required = roster.filter(({ peer }) =>
      plan.stage === 'propose' || plan.peers.includes(peer) || peer === progress?.writer);
    return { context, evidence, plan, required, key: { id, round, guidanceSequence, attempt: plan.attempt + 1 } };
  }

  async function work(binding: BoardBinding, id: string, lease: PeerLease, controller: AbortController, recovery?: Recovery) {
    const { signal } = controller;
    const owner = { id: binding.ownerId };
    const { accountId, input } = store.seed(binding, id);
    const checkAccess = () => {
      signal.throwIfAborted();
      checkBinding(binding);
      if (!accountFor(owner, accountId)) throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
    };
    // A detached view cannot signal revocation while the SDK is awaiting a reply.
    const accessTimer = setInterval(() => {
      try { checkAccess(); }
      catch (error) { controller.abort(error); }
    }, 5_000).unref();
    try {
      checkAccess();
      const loadContext = () => deadline(deps.loadDraftContext(owner, binding.connectionId, input, signal), 85_000, signal);
      let context = recovery?.context ?? await loadContext();
      checkAccess();
      store.setMissingContext(id, context.missingContext);
      const token = await deadline(identity.readCopilotToken(accountId, owner), 20_000, signal);
      checkAccess();
      await lease.open(store.read(binding, id).roster, token, signal, checkAccess, recovery?.plan.peers);
      checkAccess();
      if (recovery) {
        // Token retrieval and session setup can outlive the reviewed repository snapshot.
        context = await loadContext();
        checkAccess();
        if (issueUpdateFingerprint(context) !== recovery.evidence.digest) throw new ApiFailure('BRAINSTORM_CHANGED');
      }
      await runDiscussion({
        id, store, binding, lease, context, checkAccess, ...(recovery && { resume: recovery.key }),
        prepareCandidate: draft => deps.prepareCandidate(draft, binding.provider),
      }, signal);
    } finally { clearInterval(accessTimer); }
  }

  function launch(binding: BoardBinding, id: string, lease: PeerLease, recovery?: Recovery) {
    const controller = new AbortController();
    const done = work(binding, id, lease, controller, recovery)
      .catch((error: unknown) => store.pauseIfDiscussing(id, discussionProblem(error)))
      // oxlint-disable-next-line typescript/no-misused-promises -- finally() waits for the promise
      .finally(async () => {
        try { await lease.release(); }
        catch { recordSafeFailure('BRAINSTORM_CLEANUP_FAILED'); }
        // A spare slot is not proof the previous writer stopped. Do not block shutdown on a late stop.
        void lease.stopped.then(() => active.delete(id));
      });
    active.set(id, { controller, done });
  }

  async function launchCommand(owner: Requester, binding: BoardBinding, id: string | null,
    command: StartBrainstormDto | BrainstormCommandDto, config: StartBrainstormDto): Promise<BrainstormAcceptedDto> {
    let options: BrainstormOptionsDto;
    let recovery: Recovery | undefined;
    try {
      options = await optionsFor(owner, binding, config.accountId);
      if (id && 'action' in command && (command.action === 'retry' || command.action === 'review_saved')) {
        recovery = await recoveryFor(binding, id);
      }
    } catch (error) {
      // An overlapping request can commit while catalog or context validation is pending.
      checkBinding(binding);
      const accepted = store.replay(binding, id, command);
      if (accepted) return accepted;
      throw error;
    }
    const replay = store.replay(binding, id, command);
    if (replay) return replay;
    if (closed || (id && active.has(id))) throw new ApiFailure('BRAINSTORM_BUSY');
    if (recovery) validateModels(options, config.accountId, recovery.required);
    else resolveRoster(options, config);
    const lease = pool.acquire(config.agents);
    let receipt;
    try {
      receipt = id && 'action' in command
        ? store.command(binding, id, command, recovery?.evidence)
        : store.start(binding, config);
    } catch (error) {
      await lease.release();
      throw error;
    }
    launch(binding, receipt.id, lease, recovery);
    return receipt;
  }

  function prune() {
    let delay = 3_600_000;
    try {
      if (store.prunePublished(now() - retention) === BRAINSTORM_PRUNE_BATCH_SIZE) delay = 0;
    } catch {
      recordSafeFailure('BRAINSTORM_PRUNE_FAILED');
    }
    pruneTimer = setTimeout(prune, delay).unref();
  }
  const desktop: DiscussionDesktopReads = {
    waiting(owner) {
      const boards = store.waiting(owner.id);
      const generations = new Map<string, number | undefined>();
      // Once for each repository, because its boards can pile up until the owner acts.
      for (const id of new Set(boards.map(board => board.connectionId))) {
        // Access first, because the context throws once the grant is gone.
        if (identity.readGrant(id, owner) !== 'denied') generations.set(id, identity.repositoryContext(id, owner)?.generation);
      }
      return boards.flatMap(({ generation, ...discussion }) =>
        generations.get(discussion.connectionId) === generation ? [discussion] : []);
    },
    localSessions: () => active.size,
  };
  return {
    desktop,
    library: (owner: Requester, query: LibraryQuery) => store.library(accessible(owner), query),
    workspace(owner: Requester, id: string) {
      const origin = store.workspaceOrigin(owner.id, id);
      if (!origin) throw new ApiFailure('NOT_FOUND');
      const binding = accessible(owner, origin.connectionId)[0];
      if (!binding) throw new ApiFailure('NOT_FOUND');
      const { repoId, generation } = binding;
      return { ...origin, repoId, generation, board: store.read(binding, id) };
    },
    history: (owner: Requester, connectionId: string, id: string, before?: number) =>
      store.history(bindingFor(owner, connectionId), id, before),
    async preview(owner: Requester, connectionId: string, id: string) {
      if (closed || active.has(id)) throw new ApiFailure('BRAINSTORM_BUSY');
      return (await recoveryFor(bindingFor(owner, connectionId), id)).plan;
    },
    options: (owner: Requester, connectionId: string) => optionsFor(owner, bindingFor(owner, connectionId)),
    async start(owner: Requester, connectionId: string, input: StartBrainstormDto) {
      const binding = bindingFor(owner, connectionId);
      if (input.expectedGeneration !== undefined && input.expectedGeneration !== binding.generation) {
        throw new ApiFailure('ACCESS_UNVERIFIED');
      }
      return store.replay(binding, null, input) ?? launchCommand(owner, binding, null, input, input);
    },
    list: (owner: Requester, connectionId: string, cursor?: string) =>
      store.list(bindingFor(owner, connectionId), cursor),
    read: (owner: Requester, connectionId: string, id: string, afterSeq?: number) =>
      store.read(bindingFor(owner, connectionId), id, afterSeq),
    async command(owner: Requester, connectionId: string, id: string, input: BrainstormCommandDto) {
      const binding = bindingFor(owner, connectionId);
      const replay = store.replay(binding, id, input);
      if (replay) return replay;
      if (input.action === 'approve') return deps.publisher.approve(binding, id, input);
      if (input.action === 'recheck') return deps.publisher.recheck(binding, id, input);
      if (input.action === 'refine' || input.action === 'continue' || input.action === 'retry' || input.action === 'review_saved') {
        const { accountId, input: seed } = store.seed(binding, id);
        const { roster } = store.read(binding, id);
        const choice = ({ model, reasoningEffort }: typeof roster[number]) =>
          ({ model, ...(reasoningEffort && { reasoningEffort }) });
        return launchCommand(owner, binding, id, input, {
          requestId: input.requestId, seed, accountId, agents: roster.length,
          primary: choice(roster[0]!),
          ...(roster[1]!.model !== roster[0]!.model && { secondary: choice(roster[1]!) }),
        });
      }
      const receipt = store.command(binding, id, input);
      if (input.action === 'pause' || input.action === 'archive') active.get(id)?.controller.abort();
      return receipt;
    },
    subscribe(owner: Requester, connectionId: string, id: string,
      listener: (notice: BrainstormNoticeDto) => void, onLost?: () => void) {
      const binding = bindingFor(owner, connectionId);
      store.read(binding, id);
      return store.subscribe(id, notice => {
        try { checkBinding(binding); }
        catch (error) {
          active.get(id)?.controller.abort(error);
          onLost?.();
          return;
        }
        listener(notice);
      });
    },
    recoverInterrupted() {
      store.recoverInterrupted();
      if (!pruneTimer && !closed) prune();
    },
    async close() {
      closed = true;
      clearTimeout(pruneTimer);
      for (const job of active.values()) job.controller.abort();
      await Promise.all([pool.close(), ...[...active.values()].map(job => job.done)]);
    },
  };
}
export type BrainstormService = ReturnType<typeof createBrainstormService>;
