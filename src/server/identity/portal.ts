import { readFileSync } from 'node:fs';
import { createHash, createHmac } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { runSnapshotPath, type ArtifactBranchStatus } from '../../shared/artifacts.js';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { AttachmentMimeType } from '../../shared/attachments.js';
import type { PortalOptions, Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import { createFactoryInstanceStore } from '../management/instance.js';
import { openCredentialVault, type CredentialVault } from './credentials.js';
import { parseIdentityConfig } from './github-hosts.js';
import { createIdentity } from './module.js';
import { createOAuthTransport } from './oauth.js';
import { createAccessChecks } from '../repositories/access-checks.js';
import { createRepositoryProvider } from '../repositories/adapters.js';
import { createArtifactAttachmentService } from '../repositories/artifact-attachments.js';
import { createArtifactBranchStore } from '../repositories/artifact-branch-store.js';
import { createArtifactEffectStore, type ArtifactEffect } from '../repositories/artifact-effects.js';
import { createArtifactGitHubService, type ArtifactGitHubService } from '../repositories/artifact-github.js';
import { createMetadataStore, type WorkItemMetadataRecord } from '../repositories/metadata-store.js';
import { createIssueDraftStore, type IssueComposerDraft } from '../repositories/issue-drafts.js';
import { createMetadataSyncService } from '../repositories/metadata-sync.js';
import type { RepositoryAccess } from '../repositories/provider.js';
import {
  createRepositoryService, defaultRepositoryAutoSyncPolicy, type RepositoryAutoSyncPolicy,
} from '../repositories/sync.js';
import { createGitHubDocumentation } from '../repositories/github-documentation.js';
import { selectRepositoryDocumentation } from '../repositories/documentation-selection.js';
import { createTaskReads } from '../persistence/task-reads.js';
import { createCopilotCatalog, type CatalogInspection } from './copilot-catalog.js';
import { appendVisualEvidenceBonus } from './visual-evidence-policy.js';
import {
  createWorkItemDrafter, createWorkItemFieldDrafter, type FieldDraftContext,
  type WorkItemDrafter, type WorkItemFieldDrafter,
} from './work-item-draft.js';
import { createSupervisedLaunch, type LaunchRuntime } from '../tasks/supervised-launch.js';
import { createGitHubCloudAdmission, type TrialTarget } from '../tasks/github-cloud-admission.js';
import { probeCloudTaskWithSdk } from '../tasks/cloud-launch.js';
import { createTaskUsage } from '../persistence/task-usage.js';
import { readCloudTaskEvidence } from '../tasks/cloud-task-status.js';
import { createTaskOutcomes } from '../persistence/task-outcomes.js';
import { createRuns, type RunsOptions } from '../runs/module.js';
import type { VisualEvidenceUploader } from '../runs/factory-managed/visual-evidence.js';
import type { RunRecord } from '../runs/types.js';
import { createJobsModule } from '../jobs/module.js';
import { createGitHubPort } from '../runs/github/github-port.js';
import { createGitHubRest } from '../runs/github/rest.js';
import { neutralizeGitHubText } from '../runs/instructions.js';
import { validateIssueAttachments } from '../repositories/attachment-publication.js';

const visualEvidenceExtensions: Record<AttachmentMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

export function createArtifactVisualUploader(
  artifacts: Pick<ArtifactGitHubService, 'putArtifact'>,
): VisualEvidenceUploader {
  return {
    async upload({ requesterId, connectionId, runId, key, bytes, mimeType, displayName }) {
      const digestHex = createHash('sha256').update(`${runId}\0${key}`).digest('hex').slice(0, 32);
      const repositoryPath = `jobs/${runId}/visual-evidence/${digestHex}.${visualEvidenceExtensions[mimeType]}`;
      const { effect, connection } = await artifacts.putArtifact({ id: requesterId }, connectionId, {
        scopeId: `run:${runId}`,
        namespace: 'jobs',
        requestId: key,
        repositoryPath,
        displayName,
        mimeType,
        bytes,
        commitMessage: `Add visual evidence ${displayName}`,
      });
      if (!effect.commitSha || !/^[a-f0-9]{40}$/.test(effect.commitSha)) {
        throw new ApiFailure('PROVIDER_ERROR');
      }
      const { host, scope, name } = connection.target;
      const encodedPath = effect.repositoryPath.split('/').map(encodeURIComponent).join('/');
      return {
        url: `https://${host}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/raw/${effect.commitSha}/${encodedPath}`,
      };
    },
  };
}

export interface IdentityFiles { configFile: string; keyFile: string }

async function untilAborted<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return operation();
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); }).then(
      (value) => { signal.removeEventListener('abort', abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}
type LaunchOptions = LaunchRuntime | { approvedTarget: TrialTarget; probe?: typeof probeCloudTaskWithSdk };
type IssueRow = ApiDto<'issue'>['issue'];

const workerIntervalMs = 500;
const jobsTickIntervalMs = 30_000;

export function openIdentityPortal(db: SQLite.Database, dataDir: string, files: IdentityFiles, fetcher = fetch, launch?: LaunchOptions) {
  let setup: ReturnType<typeof parseIdentityConfig>;
  try {
    setup = parseIdentityConfig(JSON.parse(readFileSync(files.configFile, 'utf8')) as unknown);
  } catch {
    throw new Error('Identity configuration is missing or invalid.');
  }
  let key: Buffer;
  try { key = readFileSync(files.keyFile); }
  catch { throw new Error('Credential encryption key is missing or unreadable.'); }
  const cursorKey = createHmac('sha256', key).update('software-factory/repository-cursors/v1').digest();
  const vault = (() => {
    try { return openCredentialVault(join(dataDir, 'credentials.sqlite'), key); }
    finally { key.fill(0); }
  })();
  return createConfiguredPortal(db, setup, vault, cursorKey, fetcher, undefined, launch);
}

export function createConfiguredPortal(db: SQLite.Database, setup: ReturnType<typeof parseIdentityConfig>,
  vault: CredentialVault, cursorKey: Buffer, fetcher = fetch, inspectCopilot?: CatalogInspection, launch?: LaunchOptions,
  runs?: RunsOptions, automaticSync: RepositoryAutoSyncPolicy = defaultRepositoryAutoSyncPolicy,
  draftWorkItem?: WorkItemDrafter, draftWorkItemField?: WorkItemFieldDrafter) {
  const workerSignal = new AsyncLocalStorage<AbortSignal>();
  const request: typeof fetch = (input, options) => {
    const worker = workerSignal.getStore();
    return worker ? fetcher(input, { ...options, signal: AbortSignal.any(options?.signal ? [worker, options.signal] : [worker]) })
      : fetcher(input, options);
  };
  const transport = createOAuthTransport(request);
  const identity = createIdentity({ db, vault, ...setup, ...transport });
  const documentation = createGitHubDocumentation({ fetcher: request, deadlineMs: 10_000 });

  async function verifyConnection(connection: RepositoryAccess, requester: Requester) {
    const host = connection.provider === 'github' ? connection.target.host : 'azure-devops';
    const registration = setup.registry.registration(host, 'repository');
    const tokens = await identity.readTokens(connection.grantId, requester);
    const proof = await transport.verifyRepository(registration, connection.target, tokens.accessToken)
      .catch((error: unknown) => {
        if (error instanceof ApiFailure && error.code === 'NOT_FOUND') throw new ApiFailure('ACCESS_DENIED');
        throw error;
      });
    if (proof.id !== connection.repositoryId || proof.host !== connection.target.host || proof.scope !== connection.scope) {
      throw new ApiFailure('ACCESS_DENIED');
    }
  }

  const factoryInstance = createFactoryInstanceStore(db);
  const metadataStore = createMetadataStore(db);
  const artifactBranches = createArtifactBranchStore(db);
  const artifactEffects = createArtifactEffectStore(db);
  artifactBranches.recoverInterrupted();
  artifactEffects.recoverInterrupted();
  const artifactGitHub = createArtifactGitHubService({
    branches: artifactBranches,
    effects: artifactEffects,
    resolveOwnerAlias: identity.resolveOwnerAlias,
    onFastForwardCommitted: (requester, connectionId, headSha) => {
      scheduleMetadataHydration(requester, connectionId, headSha);
    },
    fetcher: request,
    async resolve(requester, connectionId) {
      const connection = identity.repositoryContext(connectionId, requester);
      if (!connection) throw new ApiFailure('NOT_FOUND');
      const access = identity.readGrant(connectionId, requester);
      if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
      if (access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
      if (connection.provider !== 'github') return { connection, token: '', subject: connection.subject };
      const { accessToken } = await identity.readTokens(connection.grantId, requester);
      return { connection, token: accessToken, subject: connection.subject };
    },
  });
  let teamRuns: ReturnType<typeof createRuns> | undefined;
  const metadataSync = createMetadataSyncService({
    db,
    metadata: metadataStore,
    branches: artifactBranches,
    artifacts: artifactGitHub,
    instance: factoryInstance,
    resolveConnection: identity.repositoryContext,
    resolveOwnerAlias: identity.resolveOwnerAlias,
    ...(runs && {
      listWorkItemRuns: (connectionId, workItemKey) =>
        teamRuns?.listWorkItemRuns(connectionId, workItemKey) ?? [],
      runSerializer: (_connection, _userId, runId) =>
        teamRuns?.serializeRunForBranch(runId)?.snapshot ?? null,
      onRunSnapshotSynced: (runId, blobSha, syncedVersion) => {
        teamRuns?.markSnapshotSynced(runId, blobSha, syncedVersion);
      },
      runHydrator: async (requester, connection, snapshot, blobSha, headSha) => {
        if (!teamRuns) return 'ignored';
        const runConnection = identity.repositoryContext(connection.id, requester);
        if (!runConnection) return 'ignored';
        if (teamRuns.wouldStepDownOwnedRun({ snapshot, connection: runConnection, requesterId: requester.id })) {
          if (!runConnection.subject) return 'untrusted_ownership_change';
          const provenance = await artifactGitHub.inspectFileCommitProvenance(
            requester,
            connection.id,
            runSnapshotPath(snapshot.runId),
            runConnection.subject,
            headSha,
          );
          if (!provenance.verified) {
            if (provenance.reason === 'provider_error') {
              throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
            }
            return 'untrusted_ownership_change';
          }
        }
        return teamRuns.hydrateRunSnapshot({
          snapshot,
          blobSha,
          connection: runConnection,
          requesterId: requester.id,
          onSteppedDown: (runId) => {
            teamRuns?.cancelRun(runId);
            metadataStore.cancelOutbox(connection.id, 'run', runId);
          },
        });
      },
    }),
    wrapWork: (signal, work) => workerSignal.run(signal, work),
  });
  const artifactAttachments = createArtifactAttachmentService({
    artifacts: artifactGitHub,
    effects: artifactEffects,
    resolveConnection: (requester, connectionId) => identity.repositoryContext(connectionId, requester),
  });
  const issueDrafts = createIssueDraftStore(db);

  function activeDraftConnection(requester: Requester, connectionId: string): RepositoryAccess {
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    return connection;
  }

  function issueDraftDto(requester: Requester, draft: IssueComposerDraft): ApiDto<'issueDraft'> {
    const receipts = artifactAttachments.resolveReceipts(
      requester,
      draft.connectionId,
      draft.attachmentBatchId,
      draft.attachmentReceiptIds,
    );
    return {
      title: draft.title,
      body: draft.body,
      labels: draft.labels,
      prompt: draft.prompt,
      attachmentBatchId: draft.attachmentBatchId,
      ...receipts,
      createdAt: new Date(draft.createdAt).toISOString(),
      updatedAt: new Date(draft.updatedAt).toISOString(),
    };
  }

  function getIssueDraft(requester: Requester, connectionId: string): ApiDto<'issueDraft'> | undefined {
    activeDraftConnection(requester, connectionId);
    const draft = issueDrafts.get(requester, connectionId);
    return draft && issueDraftDto(requester, draft);
  }

  function upsertIssueDraft(
    requester: Requester,
    connectionId: string,
    input: ApiDto<'saveIssueDraft'>,
  ): ApiDto<'issueDraft'> | undefined {
    const connection = activeDraftConnection(requester, connectionId);
    const batchId = input.attachmentBatchId ?? undefined;
    validateIssueAttachments({
      store: artifactEffects,
      requester,
      connectionId,
      target: connection.target,
      body: input.body ?? '',
      batchId,
      receiptIds: batchId === undefined ? undefined : input.attachmentReceiptIds ?? [],
    });
    const draft = issueDrafts.upsert(requester, connectionId, input);
    return draft && issueDraftDto(requester, draft);
  }

  function deleteIssueDraft(requester: Requester, connectionId: string): void {
    activeDraftConnection(requester, connectionId);
    issueDrafts.delete(requester, connectionId);
  }

  const repositories = createRepositoryService({
    db, cursorKey, automaticSync, metadata: metadataStore,
    access: {
      resolve: identity.repositoryContext, readGrant: identity.readGrant, deny: identity.markConnectionDenied,
      recordVerification: identity.markConnectionVerified, verify: verifyConnection,
    },
    async provider(connection, requester) {
      const tokens = await identity.readTokens(connection.grantId, requester);
      return createRepositoryProvider(connection, tokens.accessToken, request);
    },
    artifactBranchHooks: {
      async inspect(requester, connectionId) {
        await metadataSync.refreshConnection(requester, connectionId);
      },
      async ensure(requester, connectionId) {
        const status = await artifactGitHub.ensureBranch(requester, connectionId);
        if (status.state === 'ready' && status.observedHeadSha) {
          await metadataSync.hydrateConnection(requester, connectionId, status.observedHeadSha);
        }
      },
    },
  });

  function withPendingMetadataCount(connectionId: string, status: ArtifactBranchStatus | null): ArtifactBranchStatus | null {
    if (!status) return null;
    return { ...status, pendingMetadataCount: metadataStore.pendingCount(connectionId) };
  }

  function connectionsWithArtifacts(requester: Requester): ApiDto<'connections'> {
    const base = identity.connections(requester);
    const byConnection = new Map(
      artifactBranches.listForUser(requester.id).map((record) => [
        record.connectionId,
        withPendingMetadataCount(record.connectionId, artifactGitHub.getBranchStatus(requester, record.connectionId)),
      ]),
    );
    return {
      items: base.items.map((item) => ({
        ...item,
        artifactBranch: byConnection.get(item.id) ?? null,
      })),
    };
  }

  const checkAccess = createAccessChecks({
    connections: connectionsWithArtifacts, resolve: identity.repositoryContext, checkedAt: identity.accessCheckedAt,
    verify: verifyConnection, deny: identity.markConnectionDenied, recordVerification: identity.markConnectionVerified,
  });
  const taskReads = createTaskReads(db, cursorKey, identity.readGrant);
  const trialTarget = launch && 'approvedTarget' in launch ? launch.approvedTarget : undefined;
  const taskUsage = trialTarget && createTaskUsage(db, identity.readGrant);
  const taskOutcomes = createTaskOutcomes(db);
  const catalog = inspectCopilot && createCopilotCatalog(identity.readCopilotToken, inspectCopilot);
  const workItemDrafter = createWorkItemDrafter({
    copilotAccounts: identity.copilotAccounts,
    readCopilotToken: identity.readCopilotToken,
    ...(draftWorkItem && { draft: draftWorkItem }),
  });
  const workItemFieldDrafter = createWorkItemFieldDrafter({
    copilotAccounts: identity.copilotAccounts,
    readCopilotToken: identity.readCopilotToken,
    ...(draftWorkItemField && { draft: draftWorkItemField }),
  });
  async function verifyOwnershipBeforeWrite(run: RunRecord, signal?: AbortSignal): Promise<'owned' | 'stepped_down'> {
    signal?.throwIfAborted();
    const requester: Requester = { id: run.requesterId };
    const runScoped = <T>(work: () => Promise<T>): Promise<T> =>
      signal ? untilAborted(signal, () => workerSignal.run(signal, work)) : work();
    try {
      const status = artifactGitHub.getBranchStatus(requester, run.connectionId);
      if (!status || status.state !== 'ready') return 'owned';
      const check = await runScoped(() => artifactGitHub.checkRefHead(requester, run.connectionId));
      if (check.status === 'not_modified') {
        const latestBranch = artifactBranches.getForUser(run.connectionId, run.requesterId);
        if (
          latestBranch?.lastFactoryCommitSha
          && latestBranch.lastHydratedCommitSha !== latestBranch.lastFactoryCommitSha
        ) {
          await runScoped(() => metadataSync.hydrateConnection(
            requester,
            run.connectionId,
            latestBranch.lastFactoryCommitSha!,
          ));
          if (teamRuns?.runSyncMode(run.id) === 'mirrored') {
            metadataStore.cancelOutbox(run.connectionId, 'run', run.id);
            return 'stepped_down';
          }
        }
        return 'owned';
      }
      if (check.status === 'moved') {
        await runScoped(() => metadataSync.refreshConnection(requester, run.connectionId));
        if (teamRuns?.runSyncMode(run.id) === 'mirrored') {
          metadataStore.cancelOutbox(run.connectionId, 'run', run.id);
          return 'stepped_down';
        }
        return 'owned';
      }
      console.warn('Artifact branch ownership check failed open.', {
        connectionId: run.connectionId,
        runId: run.id,
        status: check.status,
      });
      return 'owned';
    } catch (error) {
      if (signal?.aborted) throw error;
      console.warn('Artifact branch ownership check failed open.', {
        connectionId: run.connectionId,
        runId: run.id,
        code: error instanceof ApiFailure ? error.code : 'UNAVAILABLE',
      });
      return 'owned';
    }
  }
  teamRuns = runs && createRuns({
    db, options: runs, fetcher: request, cursorKey, identity,
    instance: factoryInstance, artifacts: artifactGitHub, metadata: metadataStore, metadataSync,
    verifyOwnershipBeforeWrite,
    ...(catalog && { catalog }),
    ...(runs.workspacesRoot && { workspacesRoot: runs.workspacesRoot }),
    visualUploader: createArtifactVisualUploader(artifactGitHub),
  });
  const launchRuntime = launch && 'approvedTarget' in launch ? createGitHubCloudAdmission(launch.approvedTarget, {
    resolveConnection: identity.repositoryContext,
    resolveAccount: identity.copilotLaunchAccount,
    async verify(connection, account, requester) {
      const registration = setup.registry.registration('github.com', 'copilot');
      const token = await identity.readCopilotToken(account.id, requester);
      const [copilot] = await Promise.all([
        transport.verifyIdentity(registration, { accessToken: token, refreshToken: null, expiresAt: null }, connection.target),
        verifyConnection(connection, requester),
      ]);
      const { host, scope, name } = connection.target;
      const matchingUrl = `https://${host}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`;
      if (copilot.subject !== account.subject || copilot.repo?.id !== connection.repositoryId ||
        copilot.repo.scope !== connection.scope || copilot.repo.url !== matchingUrl) throw new ApiFailure('ACCESS_UNVERIFIED');
      return { token, login: scope };
    },
    async issue(id, key, requester) { return (await repositories.issue(requester, id, key, { limit: '1' })).issue; },
    probe: launch.probe ?? probeCloudTaskWithSdk,
    ...(catalog && { async models(requester: Requester, accountId: string) { return (await catalog(requester, accountId)).models; } }),
  }) : launch;
  const launcher = launchRuntime && createSupervisedLaunch(db, launchRuntime, identity.readGrant);
  let timer: ReturnType<typeof setInterval> | undefined;
  let jobsTimer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let launching: Promise<void> | undefined;
  let advancing: Promise<void> | undefined;
  let hydrating: Promise<void> | undefined;
  let jobsRecovering: Promise<void> | undefined;
  let jobsTicking: Promise<void> | undefined;
  let hydrationTimer: ReturnType<typeof setImmediate> | undefined;
  let jobsRecoveryTimer: ReturnType<typeof setImmediate> | undefined;
  const pendingArtifactInits = new Set<Promise<void>>();
  const worker = new AbortController();
  const stop = () => {
    clearInterval(timer);
    clearInterval(jobsTimer);
    if (hydrationTimer) clearImmediate(hydrationTimer);
    if (jobsRecoveryTimer) clearImmediate(jobsRecoveryTimer);
    worker.abort();
    void metadataSync.stop();
  };
  function initializeArtifactBranch(requester: Requester, connectionId: string): void {
    if (worker.signal.aborted) return;
    const task = Promise.resolve()
      .then(() => workerSignal.run(worker.signal, async () => {
        if (worker.signal.aborted) return;
        const status = await artifactGitHub.ensureBranch(requester, connectionId);
        if (status.state === 'ready' && status.observedHeadSha && !worker.signal.aborted) {
          await metadataSync.hydrateConnection(requester, connectionId, status.observedHeadSha);
        }
      }))
      .catch(() => {
        // ArtifactStore persists unavailable, needs_recovery, or drifted status.
      });
    pendingArtifactInits.add(task);
    void task.finally(() => { pendingArtifactInits.delete(task); });
  }
  function scheduleMetadataHydration(requester: Requester, connectionId: string, headSha: string): void {
    if (worker.signal.aborted) return;
    const task = Promise.resolve()
      .then(() => workerSignal.run(worker.signal, async () => {
        if (worker.signal.aborted) return;
        await metadataSync.hydrateConnection(requester, connectionId, headSha);
      }))
      .catch(() => {
        // Best-effort background hydration; periodic poller and subsequent syncs will retry.
      });
    pendingArtifactInits.add(task);
    void task.finally(() => { pendingArtifactInits.delete(task); });
  }
  function scheduleConnectionRefresh(requester: Requester, connectionId: string): void {
    if (worker.signal.aborted) return;
    const task = Promise.resolve()
      .then(() => workerSignal.run(worker.signal, async () => {
        if (worker.signal.aborted) return;
        await metadataSync.refreshConnection(requester, connectionId);
      }))
      .catch(() => {
        // Best-effort background refresh; periodic poller will retry.
      });
    pendingArtifactInits.add(task);
    void task.finally(() => { pendingArtifactInits.delete(task); });
  }
  function getArtifactBranch(requester: Requester, connectionId: string) {
    if (!identity.repositoryContext(connectionId, requester)) throw new ApiFailure('NOT_FOUND');
    return withPendingMetadataCount(connectionId, artifactGitHub.getBranchStatus(requester, connectionId));
  }
  async function ensureArtifactBranch(requester: Requester, connectionId: string) {
    const status = await artifactGitHub.ensureBranch(requester, connectionId, { allowReinitAfterDelete: true });
    if (status.state === 'ready' && status.observedHeadSha) {
      scheduleMetadataHydration(requester, connectionId, status.observedHeadSha);
    }
    return withPendingMetadataCount(connectionId, status)!;
  }
  async function recheckArtifactBranch(requester: Requester, connectionId: string) {
    const delta = await artifactGitHub.inspectBranchWithDelta(requester, connectionId);
    if (delta.status.state === 'ready' && delta.headSha) {
      const branch = artifactBranches.getForUser(connectionId, requester.id);
      if (delta.headChanged || branch?.lastHydratedCommitSha !== delta.headSha) {
        scheduleMetadataHydration(requester, connectionId, delta.headSha);
      }
    }
    return withPendingMetadataCount(connectionId, delta.status)!;
  }
  async function acknowledgeArtifactBranchDrift(requester: Requester, connectionId: string) {
    const status = await artifactGitHub.acknowledgeDrift(requester, connectionId);
    if (status.state === 'ready' && status.observedHeadSha) {
      scheduleMetadataHydration(requester, connectionId, status.observedHeadSha);
    }
    return withPendingMetadataCount(connectionId, status)!;
  }
  const unavailable = () => { throw new ApiFailure('TEMPORARILY_UNAVAILABLE'); };
  const disabled = () => { throw new ApiFailure('CAPABILITY_UNAVAILABLE'); };
  function cloudContext(requester: Requester, taskId: string) {
    const { sessionUrl } = taskReads.task(requester, taskId);
    const binding = taskUsage?.target(requester, taskId);
    if (!sessionUrl || !binding || !trialTarget) return undefined;
    const connection = identity.repositoryContext(binding.connectionId, requester);
    const account = identity.copilotLaunchAccount(requester, binding.copilotAccountId);
    if (!connection || connection.repositoryId !== trialTarget.repoId || connection.scope !== trialTarget.ownerId ||
      account?.identityId !== connection.identityId || account.subject !== trialTarget.ownerId) return undefined;
    return { binding, credentialVersion: account.credentialVersion, target: {
      sessionId: binding.sessionId, sessionUrl, owner: connection.target.scope, repository: connection.target.name,
      repositoryId: trialTarget.repoId, ownerId: trialTarget.ownerId,
    } };
  }
  async function cloudEvidence(requester: Requester, taskId: string) {
    const scoped = cloudContext(requester, taskId);
    if (!scoped) return undefined;
    const grantId = scoped.binding.copilotAccountId;
    const token = await identity.readCopilotToken(grantId, requester).catch(() => undefined);
    if (!token) return undefined;
    const evidence = await readCloudTaskEvidence(scoped.target, token, request);
    if (JSON.stringify(cloudContext(requester, taskId)) !== JSON.stringify(scoped)) return undefined;
    return { ...evidence, scoped };
  }
  async function cloudStatus(requester: Requester, taskId: string): Promise<ApiDto<'cloudTaskStatus'>> {
    const evidence = await cloudEvidence(requester, taskId);
    if (!evidence) return { state: null };
    return { ...evidence.status, ...(evidence.outcome && { recordableOutcome: evidence.outcome.state }) };
  }
  async function recordCloudOutcome(requester: Requester, taskId: string, input: ApiDto<'recordCloudOutcome'>): Promise<ApiDto<'recordedCloudOutcome'>> {
    const evidence = await cloudEvidence(requester, taskId);
    if (!evidence?.outcome || evidence.outcome.state !== input.expectedState) throw new ApiFailure('TASK_OUTCOME_UNVERIFIED');
    const { outcome } = evidence;
    return db.transaction(() => {
      if (JSON.stringify(cloudContext(requester, taskId)) !== JSON.stringify(evidence.scoped)) {
        throw new ApiFailure('TASK_OUTCOME_UNVERIFIED');
      }
      return taskOutcomes(taskId, outcome, Date.now());
    }).immediate();
  }
  function taskOptions(requester: Requester, id: string, query: ApiDto<'optionsQuery'>) {
    const describe = launchRuntime?.describe;
    if (!describe) return unavailable();
    const connection = identity.repositoryContext(id, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    if (connection.provider !== 'github' || connection.target.host !== 'github.com') return disabled();
    const access = identity.readGrant(id, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
    if (access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
    return describe(requester, id, query);
  }
  // Names each issue's nonterminal run wherever team runs are served, and keeps Start run from an issue that has one.
  function withRuns(requester: Requester, connectionId: string): (row: IssueRow) => IssueRow {
    return teamRuns?.issueRows(requester, connectionId) ?? ((row) => row);
  }
  // An open GitHub issue offers the trial's task launch, and names its task, wherever the trial launches tasks.
  function withTask(requester: Requester, connectionId: string, key: string, issue: IssueRow): IssueRow {
    if (!launchRuntime?.describe || issue.state !== 'open') return issue;
    const connection = identity.repositoryContext(connectionId, requester);
    if (connection?.provider !== 'github' || connection.target.host !== 'github.com') return issue;
    const association = taskReads.issueTask(requester, connectionId, key);
    const launch = association.busy ? { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' }
      : taskOptions(requester, connectionId, {}).launch;
    return { ...issue, taskId: association.taskId, launch };
  }
  // Run sessions join the task sessions, and name any repository the task summary leaves out.
  function activeSessions(requester: Requester): ApiDto<'activeSessions'> {
    const summary = taskReads.activeSessions(requester);
    if (!teamRuns) return summary;
    const sessions = teamRuns.activeSessions(requester);
    const known = new Set(summary.repositories.map(({ id }) => id));
    const missing = identity.connections(requester).items
      .filter(({ repoId }) => !known.has(repoId) && sessions.some((session) => session.repoId === repoId))
      .map(({ repoId: id, name, provider }) => ({ id, name, provider }));
    return { ...summary, repositories: [...summary.repositories, ...missing], sessions: [...summary.sessions, ...sessions] };
  }
  function statistics(requester: Requester): ApiDto<'statistics'> {
    const tasks = taskReads.statistics(requester);
    return teamRuns ? { ...tasks, runs: teamRuns.statistics(requester) } : tasks;
  }
  function sameConnection(first: RepositoryAccess, current: RepositoryAccess): boolean {
    return first.id === current.id && first.repoId === current.repoId && first.repositoryId === current.repositoryId
      && first.generation === current.generation && first.grantId === current.grantId && first.provider === current.provider
      && first.target.host === current.target.host && first.target.scope === current.target.scope
      && first.target.name === current.target.name && first.target.project === current.target.project;
  }

  const batchPublishLocks = new Map<string, Promise<void>>();
  async function withBatchPublishLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = batchPublishLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    batchPublishLocks.set(key, next);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (batchPublishLocks.get(key) === next) batchPublishLocks.delete(key);
    }
  }

  async function createIssue(requester: Requester, connectionId: string, input: ApiDto<'createIssue'>): Promise<ApiDto<'issueCreated'>> {
    const run = async (): Promise<ApiDto<'issueCreated'>> => {
      const connection = identity.repositoryContext(connectionId, requester);
      if (!connection) throw new ApiFailure('NOT_FOUND');
      if (connection.provider !== 'github') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const access = identity.readGrant(connectionId, requester);
      if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
      if (access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
      const capturedConnection: RepositoryAccess = { ...connection, target: { ...connection.target } };
      const rawTitle = input.title.trim();
      const neutralizedBody = input.body !== undefined ? neutralizeGitHubText(input.body) : undefined;
      const withBonus = runs?.settings().visualEvidenceEnabled === true
        ? appendVisualEvidenceBonus({ title: rawTitle, body: neutralizedBody, labels: input.labels ?? [] })
        : neutralizedBody;
      const title = neutralizeGitHubText(rawTitle);
      const body = withBonus !== undefined ? neutralizeGitHubText(withBonus) : undefined;
      const batchId = input.attachmentBatchId;
      const existingBatch = batchId !== undefined
        ? artifactEffects.getAttachmentBatch(requester.id, connectionId, batchId)
        : undefined;
      if (batchId !== undefined && (!existingBatch || existingBatch.state === 'published' || existingBatch.state === 'abandoned')) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      if (batchId === undefined || existingBatch?.state === 'active') {
        validateIssueAttachments({ store: artifactEffects, requester, connectionId, target: capturedConnection.target, body: neutralizedBody,
          batchId, receiptIds: input.attachmentReceiptIds });
      }
      const { accessToken } = await identity.readTokens(capturedConnection.grantId, requester);
      const origin = capturedConnection.target.host === 'github.com' ? 'https://api.github.com' : `https://api.${capturedConnection.target.host}`;
      const owner = encodeURIComponent(capturedConnection.target.scope);
      const repo = encodeURIComponent(capturedConnection.target.name);
      let dispatchGuardError: ApiFailure | undefined;
      const guardedFetcher: typeof fetch = async (url, init) => {
        if (init?.method && init.method !== 'GET') {
          const latest = identity.repositoryContext(connectionId, requester);
          if (!latest || !sameConnection(capturedConnection, latest)) {
            dispatchGuardError = new ApiFailure('ACCESS_UNVERIFIED');
            throw dispatchGuardError;
          }
          const latestAccess = identity.readGrant(connectionId, requester);
          if (latestAccess === 'denied') {
            dispatchGuardError = new ApiFailure('ACCESS_DENIED');
            throw dispatchGuardError;
          }
          if (latestAccess !== 'valid') {
            dispatchGuardError = new ApiFailure('ACCESS_UNVERIFIED');
            throw dispatchGuardError;
          }
          try {
            const latestTokens = await identity.readTokens(capturedConnection.grantId, requester);
            if (latestTokens.accessToken !== accessToken) {
              dispatchGuardError = new ApiFailure('ACCESS_UNVERIFIED');
              throw dispatchGuardError;
            }
          } catch (error) {
            dispatchGuardError = error instanceof ApiFailure ? error : new ApiFailure('ACCESS_UNVERIFIED');
            throw dispatchGuardError;
          }
        }
        return request(url, init);
      };
      const rest = createGitHubRest({ token: accessToken, fetcher: guardedFetcher, origin });
      const { data: repository } = await rest.request<{ id?: number | string }>('GET', `/repos/${owner}/${repo}`);
      if (!repository || String(repository.id) !== capturedConnection.repositoryId) throw new ApiFailure('NOT_FOUND');

      type RawIssue = {
        number?: number; title?: string; body?: string | null; html_url?: string; created_at?: string; updated_at?: string;
        pull_request?: unknown;
        user?: { id?: number | string; login?: string } | null;
        assignees?: { id?: number | string; login?: string }[];
      };

      const toIssueResult = (raw: RawIssue): ApiDto<'issueCreated'> => {
        if (!raw || typeof raw.number !== 'number' || typeof raw.title !== 'string' || typeof raw.created_at !== 'string') {
          throw new ApiFailure('PROVIDER_ERROR');
        }
        const key = String(raw.number);
        const issueUrl = `https://${capturedConnection.target.host}/${owner}/${repo}/issues/${key}`;
        let confirmedAttachments: WorkItemMetadataRecord['attachments'] = [];
        if (batchId !== undefined) {
          artifactEffects.completeAttachmentBatchPublish(requester.id, connectionId, batchId, issueUrl);
          confirmedAttachments = (input.attachmentReceiptIds ?? [])
            .map((receiptId) => artifactEffects.get(receiptId))
            .filter((effect): effect is ArtifactEffect =>
              effect !== undefined
              && effect.userId === requester.id
              && effect.connectionId === connectionId
              && effect.scopeId === batchId
              && effect.namespace === 'attachments'
              && effect.state === 'confirmed'
              && effect.commitSha !== null,
            )
            .map((effect) => ({
              repositoryPath: effect.repositoryPath,
              commitSha: effect.commitSha!,
              mimeType: effect.mimeType,
              displayName: effect.displayName,
            }));
        }
        const createdAtMs = Number.isFinite(Date.parse(raw.created_at)) ? Date.parse(raw.created_at) : Date.now();
        try {
          metadataSync.recordCreatedWorkItem(requester, capturedConnection, {
            workItemKey: key,
            issueUrl,
            title: raw.title,
            origin: 'composer',
            createdAt: createdAtMs,
            ...(confirmedAttachments.length > 0 && { attachments: confirmedAttachments }),
          });
        } catch {
          console.error('Work-item provenance capture failed.', { connectionId, workItemKey: key });
        }
        const issue: IssueRow = withRuns(requester, connectionId)({
          key,
          title: raw.title,
          url: issueUrl,
          state: 'open',
          author: raw.user && raw.user.id !== undefined && raw.user.login
            ? { id: String(raw.user.id), displayName: raw.user.login } : null,
          createdAt: raw.created_at,
          assignees: (raw.assignees ?? [])
            .filter((a) => a.id !== undefined && typeof a.login === 'string')
            .map((a) => ({ id: String(a.id), displayName: a.login as string })),
          revision: typeof raw.updated_at === 'string' ? raw.updated_at : raw.created_at,
          taskId: null,
          linkedPr: null,
          launch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
          createdInFactory: true,
        });
        // Kick off a read-only background sync so the local snapshot picks up the newly created work item immediately.
        void Promise.resolve().then(() => repositories.sync(requester, connectionId, { provisionArtifactBranch: false })).catch(() => {});
        const description = raw.body === undefined ? body ?? '' : raw.body ?? '';
        return { issue, description: { format: 'markdown', content: description } };
      };

      // Reconcile an uncertain prior publication before permitting another POST.
      if (batchId !== undefined && existingBatch?.state === 'publishing') {
        const expectedBody = body ?? '';
        let recent: RawIssue[];
        try {
          const listed = await rest.request<RawIssue[]>('GET', `/repos/${owner}/${repo}/issues`, {
            query: { state: 'all', sort: 'created', direction: 'desc', per_page: 20 },
          });
          if (!Array.isArray(listed.data)) throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
          recent = listed.data;
        } catch (error) {
          if (error instanceof ApiFailure && ['AUTH_REQUIRED', 'ACCESS_DENIED', 'RATE_LIMITED'].includes(error.code)) {
            throw error;
          }
          throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
        }
        const existing = recent.find((item) =>
          item && !('pull_request' in item && item.pull_request !== undefined)
          && item.title === title && (item.body ?? '') === expectedBody);
        if (existing) {
          return toIssueResult(existing);
        }
        if (recent.length >= 20) {
          throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
        }
        artifactEffects.revertAttachmentBatchPublish(requester.id, connectionId, batchId);
        validateIssueAttachments({ store: artifactEffects, requester, connectionId, target: capturedConnection.target, body: neutralizedBody,
          batchId, receiptIds: input.attachmentReceiptIds });
      }

      if (batchId !== undefined && !artifactEffects.beginAttachmentBatchPublish(requester.id, connectionId, batchId)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      let raw: RawIssue;
      try {
        ({ data: raw } = await rest.request<RawIssue>('POST', `/repos/${owner}/${repo}/issues`, {
          body: {
            title,
            ...(body !== undefined && { body }),
            ...(input.labels && input.labels.length > 0 && { labels: input.labels }),
          },
        }));
      } catch (error) {
        const failure = dispatchGuardError ?? error;
        if (batchId !== undefined) {
          const definitive = dispatchGuardError !== undefined
            || (failure instanceof ApiFailure
              && ['INVALID_REQUEST', 'AUTH_REQUIRED', 'ACCESS_DENIED', 'ACCESS_UNVERIFIED', 'NOT_FOUND', 'RATE_LIMITED']
                .includes(failure.code));
          if (definitive) artifactEffects.revertAttachmentBatchPublish(requester.id, connectionId, batchId);
        }
        throw failure;
      }
      return toIssueResult(raw);
    };

    return input.attachmentBatchId !== undefined
      ? withBatchPublishLock(`${requester.id}\0${connectionId}\0${input.attachmentBatchId}`, run)
      : run();
  }
  async function draftIssue(requester: Requester, connectionId: string, input: ApiDto<'draftIssue'>,
    signal?: AbortSignal): Promise<ApiDto<'draftedIssue'>> {
    signal?.throwIfAborted();
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    const access = identity.readGrant(connectionId, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
    let recentIssues: string[] = [];
    try {
      const snapshot = repositories.issues(requester, connectionId, { state: 'open', limit: '8' });
      recentIssues = (snapshot.items ?? []).map((item) => item.title).slice(0, 8);
    } catch {
      recentIssues = [];
    }
    let availableLabels: string[] = [];
    let repositoryDocuments: ReturnType<typeof selectRepositoryDocumentation> = [];
    if (connection.provider === 'github' && access === 'valid') {
      try {
        const { accessToken } = await untilAborted(signal, () => identity.readTokens(connection.grantId, requester));
        signal?.throwIfAborted();
        try {
          const origin = connection.target.host === 'github.com' ? 'https://api.github.com' : `https://api.${connection.target.host}`;
          const owner = encodeURIComponent(connection.target.scope);
          const repo = encodeURIComponent(connection.target.name);
          const fetcher: typeof fetch = (url, options) => {
            const combined = signal && options?.signal ? AbortSignal.any([signal, options.signal]) : signal ?? options?.signal;
            return request(url, { ...options, ...(combined === undefined ? {} : { signal: combined }) });
          };
          const rest = createGitHubRest({ token: accessToken, fetcher, origin });
          const { data } = await untilAborted(signal,
            () => rest.request<{ name?: string }[]>('GET', `/repos/${owner}/${repo}/labels?per_page=100`));
          if (Array.isArray(data)) {
            availableLabels = data
              .map((entry) => (typeof entry?.name === 'string' ? entry.name.trim() : ''))
              .filter((name) => name.length > 0 && name.length <= 50)
              .slice(0, 100);
          }
        } catch { /* Labels are optional. */ }
        signal?.throwIfAborted();
        const started = performance.now();
        let cache: 'hit' | 'miss' | 'unavailable' = 'unavailable';
        try {
          const index = await untilAborted(signal, () => documentation.index({
            connectionId, repositoryId: connection.repositoryId, host: connection.target.host,
          }, accessToken, signal));
          signal?.throwIfAborted();
          cache = index.cache;
          repositoryDocuments = selectRepositoryDocumentation(index.entries,
            [input.prompt, input.title, input.body].filter(Boolean).join('\n'));
        } catch { /* Documentation is optional. */ }
        if (!signal?.aborted) console.info({
          connectionId, cache, paths: repositoryDocuments.map(({ path }) => path),
          characters: repositoryDocuments.reduce((sum, { excerpt }) => sum + excerpt.length, 0),
          durationMs: Math.max(0, performance.now() - started),
        }, 'Repository documentation retrieval');
      } catch { /* The original idea-only prompt remains available. */ }
    }
    signal?.throwIfAborted();
    const repoName = `${connection.target.scope}/${connection.target.name}`;
    return workItemDrafter(requester, {
      repoName, recentIssues, availableLabels, repositoryDocuments,
      visualEvidenceEnabled: runs?.settings().visualEvidenceEnabled === true,
      input,
    }, signal);
  }
  async function issueCreateOptions(requester: Requester, connectionId: string,
    query: ApiDto<'issueCreateOptionsQuery'> = {}, signal?: AbortSignal): Promise<ApiDto<'issueCreateOptions'>> {
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    if (connection.provider !== 'github') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    const access = identity.readGrant(connectionId, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
    if (access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
    const { accessToken } = await untilAborted(signal, () => identity.readTokens(connection.grantId, requester));
    const origin = connection.target.host === 'github.com' ? 'https://api.github.com' : `https://api.${connection.target.host}`;
    const owner = encodeURIComponent(connection.target.scope);
    const repo = encodeURIComponent(connection.target.name);
    const fetcher: typeof fetch = (url, options) => {
      const combined = signal && options?.signal ? AbortSignal.any([signal, options.signal]) : signal ?? options?.signal;
      return request(url, { ...options, ...(combined === undefined ? {} : { signal: combined }) });
    };
    const rest = createGitHubRest({ token: accessToken, fetcher, origin });
    const page = Number(query.page ?? '1');
    const { data, link } = await untilAborted(signal,
      () => rest.request<{ name?: string }[]>('GET', `/repos/${owner}/${repo}/labels?per_page=100${page > 1 ? `&page=${page}` : ''}`));
    if (!Array.isArray(data)) throw new ApiFailure('PROVIDER_ERROR');
    return { labels: [...new Set(data.map((entry) => typeof entry?.name === 'string' ? entry.name : '')
      .filter((name) => name.trim().length > 0 && name.length <= 50))].slice(0, 100),
      hasMore: page < 999999 && /;\s*rel="next"/.test(link ?? '') };
  }
  async function draftIssueField(requester: Requester, connectionId: string, input: ApiDto<'draftIssueField'>,
    signal?: AbortSignal): Promise<ApiDto<'draftedIssueField'>> {
    signal?.throwIfAborted();
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    const access = identity.readGrant(connectionId, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
    let choices: FieldDraftContext['choices'] = {};
    let title = input.title ?? '';
    let body = input.body ?? '';
    let labels = input.labels ?? [];
    let assignees = input.assignees ?? [];
    if (input.issueKey) {
      const detail = await untilAborted(signal, () =>
        repositories.issue(requester, connectionId, input.issueKey as string, { limit: '1' }));
      signal?.throwIfAborted();
      if (!detail.edit.available) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const requested = detail.edit.fields.find((field) =>
        field.name === (input.field === 'description' ? 'description' : input.field));
      if (!requested || requested.generation !== 'available') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      title = input.title ?? detail.issue.title;
      body = input.body ?? detail.description.content;
      const labelField = detail.edit.fields.find((field) => field.name === 'labels');
      if (labelField?.name === 'labels') {
        labels = input.labels ?? labelField.value;
        choices = { ...choices, labels: labelField.options };
      }
      const assigneeField = detail.edit.fields.find((field) => field.name === 'assignees');
      if (assigneeField?.name === 'assignees') {
        assignees = input.assignees ?? assigneeField.value.map(({ id }) => id);
        choices = { ...choices, assignees: assigneeField.options };
      }
    } else {
      if (input.field === 'assignees' || (input.field === 'labels' && connection.provider !== 'github')) {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
      if (input.field === 'labels' && access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
      if (connection.provider === 'github' && input.field === 'labels') {
        const options = await issueCreateOptions(requester, connectionId,
          input.labelPage === undefined ? {} : { page: String(input.labelPage) }, signal);
        choices = { labels: options.labels };
      }
    }
    signal?.throwIfAborted();
    return workItemFieldDrafter(requester, {
      repoName: `${connection.target.scope}/${connection.target.name}`,
      field: input.field, ...(input.prompt !== undefined && { prompt: input.prompt }),
      title, body, labels, assignees, ...(Object.keys(choices).length > 0 && { choices }),
    }, signal);
  }
  function resolveOwnerRequester(): Requester | null {
    if (!db.open) return null;
    const managed = db.prepare<[], { provider: string; host: string; subject: string; registration_id: string }>(
      'SELECT provider, host, subject, registration_id FROM management_owner LIMIT 1',
    ).get();
    if (managed) {
      const owner = db.prepare<[string, string, string, string], { id: string }>(`
        SELECT i.user_id AS id
        FROM identities i
        JOIN delegated_grants g
          ON g.identity_id = i.id
         AND g.purpose = 'portal'
         AND g.registration_binding = ?
         AND g.revoked_at IS NULL
        WHERE i.provider = ? AND i.issuer = ? AND i.subject = ?
        LIMIT 1
      `).get(managed.registration_id, managed.provider, `portal:${managed.host}`, managed.subject);
      return owner ? { id: owner.id } : null;
    }
    const legacy = db.prepare<[], { id: string }>(
      'SELECT i.user_id AS id FROM legacy_portal_claims c JOIN identities i ON i.id = c.identity_id ORDER BY c.rowid ASC LIMIT 1',
    ).get();
    if (legacy) return { id: legacy.id };
    const users = db.prepare<[], { id: string }>('SELECT id FROM users ORDER BY rowid ASC LIMIT 2').all();
    if (users.length === 1) return { id: users[0]!.id };
    if (users.length > 1) {
      const portalGrants = db.prepare<[], { id: string }>(
        "SELECT DISTINCT user_id AS id FROM delegated_grants WHERE purpose = 'portal' AND revoked_at IS NULL LIMIT 2",
      ).all();
      if (portalGrants.length === 1) return { id: portalGrants[0]!.id };
    }
    return null;
  }

  async function runOwnerJobsTask(owner: Requester, task: (owner: Requester) => Promise<void>): Promise<void> {
    try {
      await checkAccess(owner, null);
    } catch {
      if (!worker.signal.aborted) console.warn('Jobs background access check failed.');
    }
    if (worker.signal.aborted) return;
    await task(owner);
  }

  async function resolveJobsRepository(
    requester: Requester,
    connectionId: string,
    signal?: AbortSignal,
  ) {
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) return null;
    const access = identity.readGrant(connectionId, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
    if (access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
    const { accessToken } = await untilAborted(signal, () => identity.readTokens(connection.grantId, requester));
    return { connection, token: accessToken };
  }

  const jobsModule = createJobsModule({
    db,
    artifacts: artifactGitHub,
    listConnections(requester) {
      return identity.connections(requester).items.flatMap((item) =>
        item.provider === 'github' || item.provider === 'azure_devops'
          ? [{
            id: item.id,
            repoId: item.repoId,
            name: item.name,
            provider: item.provider,
            host: item.host,
          }]
          : [],
      );
    },
    resolveRepository: resolveJobsRepository,
    async resolveCopilotToken(requester, signal) {
      const accounts = identity.copilotAccounts(requester);
      const accountId = accounts.defaultAccountId
        ?? accounts.items.find((item) => item.state === 'connected' && item.host === 'github.com')?.id
        ?? null;
      if (!accountId) return null;
      try {
        return await untilAborted(signal, () => identity.readCopilotToken(accountId, requester));
      } catch (error) {
        if (signal?.aborted) throw error;
        return null;
      }
    },
    async readDocumentation(input, token, signal) {
      const index = await untilAborted(signal, () => documentation.index({
        connectionId: input.connectionId,
        repositoryId: input.repositoryId,
        host: input.host,
        ref: input.targetBranch,
      }, token, signal));
      return index.entries;
    },
    async createIssue(requester, connectionId, input) {
      const created = await createIssue(requester, connectionId, {
        title: input.title,
        body: input.body,
        ...(input.labels.length > 0 && { labels: input.labels }),
      });
      return { number: Number(created.issue.key), url: created.issue.url };
    },
    async findIssueByMarker(requester, connectionId, marker, sinceIso) {
      const resolved = await resolveJobsRepository(requester, connectionId);
      if (!resolved || resolved.connection.provider !== 'github') return null;
      const { connection, token } = resolved;
      const origin = connection.target.host === 'github.com'
        ? 'https://api.github.com'
        : `https://api.${connection.target.host}`;
      const rest = createGitHubRest({ token, fetcher: request, origin });
      const github = createGitHubPort({
        rest,
        owner: connection.target.scope,
        name: connection.target.name,
        repoId: connection.repositoryId,
      });
      const viewer = await github.viewer();
      const found = await github.findIssueByMarker(marker, Date.parse(sinceIso), viewer.login);
      return found ? { number: found.number, url: found.url } : null;
    },
    fetcher: request,
  });

  const portal = {
    publicOrigin: setup.origin,
    modules: {
      identity: { ...identity, ...(catalog && { copilotCatalog: catalog }) },
      repositories: {
        connections: connectionsWithArtifacts,
        checkAccess,
        issues(requester, id, query) {
          const snapshot = repositories.issues(requester, id, query);
          return snapshot.items === null ? snapshot : { ...snapshot, items: snapshot.items.map(withRuns(requester, id)) };
        },
        async issue(requester, id, key, query) {
          const result = await repositories.issue(requester, id, key, query);
          return { ...result, issue: withRuns(requester, id)(withTask(requester, id, key, result.issue)) };
        },
        createIssue,
        getIssueDraft,
        upsertIssueDraft,
        deleteIssueDraft,
        issueCreateOptions,
        updateIssue: repositories.updateIssue,
        draftIssue,
        draftIssueField,
        uploadAttachment: artifactAttachments.upload,
        recheckAttachment: artifactAttachments.recheck,
        cancelAttachment: artifactAttachments.cancel,
        abandonAttachmentBatch: artifactAttachments.abandonBatch,
        previewAttachment: artifactAttachments.preview,
        getArtifactBranch,
        getArtifactBranchDrift: artifactGitHub.getDriftDiff,
        ensureArtifactBranch,
        recheckArtifactBranch,
        acknowledgeArtifactBranchDrift,
        initializeArtifactBranch,
        pullRequests: repositories.pullRequests, closeIssue: disabled,
      },
      tasks: {
        ...taskReads, unlinkedSessions: unavailable, activeSessions, statistics,
        task(requester, id) {
          const task = taskReads.task(requester, id);
          return trialTarget && task.sessionUrl ? { ...task, cloudStatusAvailable: true as const } : task;
        },
        ...(trialTarget && { cloudStatus, recordCloudOutcome }),
        activity: unavailable,
        options(requester, id, query) {
          const base = taskOptions(requester, id, query);
          return query.includeModels === '1' && launchRuntime?.modelOptions
            ? launchRuntime.modelOptions(requester, id, query) : base;
        },
        start: launcher?.reserve ?? disabled,
      },
      operations: {
        // A run command's operation is the runs module's; every other operation is a repository's.
        read: (requester, id) => teamRuns?.operation(requester, id) ?? repositories.read(requester, id),
        sync(requester, id, options?: { provisionArtifactBranch?: boolean }) {
          const result = repositories.sync(requester, id, options);
          documentation.invalidate(id);
          return result;
        },
        input: disabled, archive: disabled, remove: disabled,
        authorizeEffect(requester, effect) {
          if (!('connectionId' in effect) || !identity.connections(requester).items.some(({ id }) => id === effect.connectionId)) {
            throw new ApiFailure('NOT_FOUND');
          }
          if (effect.kind === 'start' && launcher) return;
          disabled();
        },
      },
      ...(teamRuns && { runs: teamRuns.port }),
      jobs: jobsModule.port,
    },
  } satisfies PortalOptions;
  return {
    portal, identity, transport, initializeArtifactBranch, metadataSync,
    artifactBranches, artifactGitHub,
    syncConnectionReadOnly(requester: Requester, connectionId: string) {
      const result = repositories.sync(requester, connectionId, { provisionArtifactBranch: false });
      documentation.invalidate(connectionId);
      return result;
    },
    start() {
      if (timer || worker.signal.aborted) return;
      factoryInstance.get();
      repositories.recoverInterrupted();
      launcher?.recoverInterrupted();
      teamRuns?.recoverInterrupted();
      try {
        metadataSync.enqueueWorkItemBackfill();
      } catch {
        console.error('Work-item metadata backfill failed.');
      }
      try {
        teamRuns?.enqueueStartupBackfill();
      } catch {
        console.error('Run metadata backfill failed.');
      }
      metadataSync.start();
      for (const target of teamRuns?.pendingTakeoverConnections?.() ?? []) {
        scheduleConnectionRefresh({ id: target.requesterId }, target.connectionId);
      }
      jobsRecoveryTimer = setImmediate(() => {
        jobsRecoveryTimer = undefined;
        if (worker.signal.aborted) return;
        const owner = resolveOwnerRequester();
        if (!owner) return;
        jobsRecovering = workerSignal.run(worker.signal, () => runOwnerJobsTask(owner, jobsModule.recoverInterrupted))
          .catch(() => { console.error('Jobs startup recovery failed.'); })
          .finally(() => { jobsRecovering = undefined; });
      }).unref();
      if (teamRuns) {
        hydrationTimer = setImmediate(() => {
          hydrationTimer = undefined;
          if (worker.signal.aborted) return;
          hydrating = teamRuns.hydrateCosts(worker.signal, (signal, work) => workerSignal.run(signal, work))
            .catch(() => { console.error('Cost hydration failed.', { code: 'HYDRATION_FAILED' }); })
            .finally(() => { hydrating = undefined; });
        }).unref();
      }
      timer = setInterval(() => {
        if (launcher && !launching) {
          launching = workerSignal.run(worker.signal, () => launcher.runNext(worker.signal))
            .catch(() => { console.error('Supervised task worker failed.'); })
            .finally(() => { launching = undefined; });
        }
        if (teamRuns && !advancing) {
          advancing = workerSignal.run(worker.signal, () => teamRuns.runNext(worker.signal))
            .catch(() => { console.error('Team run worker failed.'); })
            .finally(() => { advancing = undefined; });
        }
        if (running) return;
        running = workerSignal.run(worker.signal, () => repositories.runNextOperation(worker.signal))
          .then(() => undefined, () => { console.error('Repository Sync worker failed.'); })
          .finally(() => { running = undefined; });
      }, workerIntervalMs).unref();
      jobsTimer = setInterval(() => {
        if (jobsTicking || worker.signal.aborted) return;
        const owner = resolveOwnerRequester();
        if (!owner) return;
        jobsTicking = workerSignal.run(worker.signal, () => runOwnerJobsTask(owner, jobsModule.tick))
          .catch(() => { console.error('Jobs scheduler tick failed.'); })
          .finally(() => { jobsTicking = undefined; });
      }, jobsTickIntervalMs).unref();
    },
    stop,
    async close() {
      stop();
      await Promise.all([
        jobsModule.close(),
        running,
        launching,
        advancing,
        hydrating,
        jobsRecovering,
        jobsTicking,
        metadataSync.stop(),
        ...pendingArtifactInits,
      ]);
      await teamRuns?.close?.();
      cursorKey.fill(0);
      vault.close();
    },
  };
}
