import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { runSnapshotPath } from '../../shared/slices/artifacts/manifest.js';
import type { ApiDto } from '../../shared/api/schemas.js';
import { JOBS_TICK_INTERVAL_MS, WORKER_TICK_INTERVAL_MS } from '../core/constants.js';
import type { PortalOptions, Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import {
  createArtifactsModule,
  createArtifactVisualUploader,
} from '../slices/artifacts/module.js';
import { createFactoryInstanceStore } from '../slices/settings/instance.js';
import { openCredentialVault, type CredentialVault } from '../slices/identity/credentials.js';
import { parseIdentityConfig } from '../slices/identity/github-hosts.js';
import { createIdentity } from '../slices/identity/module.js';
import { createOAuthTransport } from '../slices/identity/oauth.js';
import {
  createIssuesModule,
  createIssueUpdates,
  untilAborted,
  type WorkItemDrafter,
  type WorkItemFieldDrafter,
} from '../slices/issues/module.js';
import { createPullRequestsModule } from '../slices/pull-requests/module.js';
import {
  createRepositoriesModule,
  defaultRepositoryAutoSyncPolicy,
  type RepositoryAccess,
  type RepositoryAutoSyncPolicy,
} from '../slices/repositories/module.js';
import { createCopilotCatalog, type CatalogInspection } from '../slices/identity/copilot-catalog.js';
import { createInsightsModule } from '../slices/insights/module.js';
import { appendVisualEvidenceBonus } from '../slices/runs/instructions/visual-evidence-policy.js';
import {
  createTasksModule,
  probeCloudTaskWithSdk,
  type LaunchRuntime,
  type TrialTarget,
} from '../slices/tasks/module.js';
import { createRuns, type RunsOptions } from '../slices/runs/module.js';
import type { RunRecord } from '../slices/runs/types.js';
import { createJobsModule } from '../slices/jobs/module.js';
import { createGitHubPort } from '../slices/runs/github/github-port.js';
import { createGitHubRest } from '../core/provider/github-rest.js';
import { logEvent } from '../telemetry/logger.js';
import { recordSafeFailure } from '../telemetry/errors.js';

export { createArtifactVisualUploader };

export interface IdentityFiles { configFile: string; keyFile: string }
type LaunchOptions = LaunchRuntime | { approvedTarget: TrialTarget; probe?: typeof probeCloudTaskWithSdk };
type IssueRow = ApiDto<'issue'>['issue'];

const workerIntervalMs = WORKER_TICK_INTERVAL_MS;
const jobsTickIntervalMs = JOBS_TICK_INTERVAL_MS;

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
  let teamRuns: ReturnType<typeof createRuns> | undefined;
  const artifactsModule = createArtifactsModule({
    db,
    instance: factoryInstance,
    resolveConnection: identity.repositoryContext,
    resolveOwnerAlias: identity.resolveOwnerAlias,
    onFastForwardCommitted: (requester, connectionId, headSha) => {
      scheduleMetadataHydration(requester, connectionId, headSha);
    },
    onHydrateNeeded: (requester, connectionId, headSha) => {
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
          const provenance = await artifactsModule.github.inspectFileCommitProvenance(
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
            artifactsModule.metadata.cancelOutbox(connection.id, 'run', runId);
          },
        });
      },
    }),
    wrapWork: (signal, work) => workerSignal.run(signal, work),
  });
  const {
    branches: artifactBranches,
    effects: artifactEffects,
    metadata: metadataStore,
    github: artifactGitHub,
    attachments: artifactAttachments,
    metadataSync,
  } = artifactsModule;

  const issueUpdates = createIssueUpdates(db);
  const repositoriesModule = createRepositoriesModule({
    db,
    cursorKey,
    fetcher: request,
    automaticSync,
    listIdentityConnections: identity.connections,
    readArtifactBranches: (requester) =>
      new Map(
        artifactBranches.listForUser(requester.id).map((record) => [
          record.connectionId,
          artifactsModule.withPendingMetadataCount(
            record.connectionId,
            artifactGitHub.getBranchStatus(requester, record.connectionId),
          ),
        ]),
      ),
    access: {
      resolve: identity.repositoryContext,
      readGrant: identity.readGrant,
      checkedAt: identity.accessCheckedAt,
      deny: identity.markConnectionDenied,
      recordVerification: identity.markConnectionVerified,
      verify: verifyConnection,
    },
    readAccessToken: async (grantId, requester) =>
      (await identity.readTokens(grantId, requester)).accessToken,
    artifactBranchHooks: {
      hasBranch: (requester, connectionId) =>
        artifactBranches.getForUser(connectionId, requester.id) !== undefined,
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
    metadata: metadataStore,
    issueUpdates,
  });
  const {
    service: repositories,
    documentation,
    connections: connectionsWithArtifacts,
    checkAccess,
  } = repositoriesModule;
  const pullRequestsModule = createPullRequestsModule({
    readPullRequests: repositories.pullRequests,
  });
  const catalog = inspectCopilot && createCopilotCatalog(identity.readCopilotToken, inspectCopilot);
  async function verifyOwnershipBeforeWrite(run: RunRecord, signal?: AbortSignal): Promise<'owned' | 'stepped_down' | 'unverified'> {
    signal?.throwIfAborted();
    const requester: Requester = { id: run.requesterId };
    const runScoped = <T>(work: () => Promise<T>): Promise<T> =>
      signal ? untilAborted(signal, () => workerSignal.run(signal, work)) : work();
    try {
      const status = artifactGitHub.getBranchStatus(requester, run.connectionId);
      if (status?.state === 'drifted') return 'unverified';
      if (!status || status.state !== 'ready') return 'owned';
      const previousHead = artifactBranches.getForUser(run.connectionId, run.requesterId)?.lastFactoryCommitSha;
      const check = await runScoped(() => artifactGitHub.checkRefHead(requester, run.connectionId));
      if (check.status === 'not_modified') {
        const latestBranch = artifactBranches.getForUser(run.connectionId, run.requesterId);
        if (
          latestBranch?.lastFactoryCommitSha
          && latestBranch.lastHydratedCommitSha !== latestBranch.lastFactoryCommitSha
        ) {
          const hydration = await runScoped(() => metadataSync.hydrateConnection(
            requester,
            run.connectionId,
            latestBranch.lastFactoryCommitSha!,
          )).catch((error: unknown) => {
            if (signal?.aborted) throw error;
            return undefined;
          });
          if (teamRuns?.runSyncMode(run.id) === 'mirrored') {
            metadataStore.cancelOutbox(run.connectionId, 'run', run.id);
            return 'stepped_down';
          }
          const hydratedBranch = artifactBranches.getForUser(run.connectionId, run.requesterId);
          if (!hydration || hydration.schemaRejected || hydratedBranch?.state !== 'ready'
            || hydratedBranch.lastHydratedCommitSha !== hydratedBranch.lastFactoryCommitSha) return 'unverified';
        }
        return 'owned';
      }
      if (check.status === 'moved') {
        const refreshed = await runScoped(async () => ({
          hydration: await metadataSync.refreshConnection(requester, run.connectionId),
        }))
          .catch((error: unknown) => {
            if (signal?.aborted) throw error;
            return null;
          });
        if (teamRuns?.runSyncMode(run.id) === 'mirrored') {
          metadataStore.cancelOutbox(run.connectionId, 'run', run.id);
          return 'stepped_down';
        }
        const refreshedBranch = artifactBranches.getForUser(run.connectionId, run.requesterId);
        if (!refreshed || refreshed.hydration?.schemaRejected || refreshedBranch?.state !== 'ready'
          || !refreshedBranch.lastFactoryCommitSha
          || refreshedBranch.lastFactoryCommitSha === previousHead
          || refreshedBranch.observedHeadSha !== refreshedBranch.lastFactoryCommitSha
          || refreshedBranch.lastFactoryCommitSha !== refreshedBranch.lastHydratedCommitSha) return 'unverified';
        return 'owned';
      }
      logEvent('warn', 'ARTIFACT_BRANCH_OWNERSHIP_CHECK_FAILED_OPEN', {
        outcome: check.status,
      });
      return 'owned';
    } catch (error) {
      if (signal?.aborted) throw error;
      logEvent('warn', 'ARTIFACT_BRANCH_OWNERSHIP_CHECK_FAILED_OPEN', {
        reasonCode: error instanceof ApiFailure ? error.code : 'UNAVAILABLE',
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
    visualUploader: artifactsModule.visualUploader,
  });
  const insightsModule = teamRuns?.insightsSource
    ? createInsightsModule({
        source: teamRuns.insightsSource,
        cursorKey,
        access: identity.readGrant,
        connections: identity.connections,
      })
    : undefined;
  const tasksModule = createTasksModule({
    db,
    cursorKey,
    identity,
    fetcher: request,
    resolveRuns: () => teamRuns,
    ...(launch && {
      launch: 'approvedTarget' in launch
        ? {
            approvedTarget: launch.approvedTarget,
            ...(launch.probe && { probe: launch.probe }),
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
            async issue(id, key, requester) {
              return (await repositories.issue(requester, id, key, { limit: '1' })).issue;
            },
            ...(catalog && {
              async models(requester: Requester, accountId: string) {
                return (await catalog(requester, accountId)).models;
              },
            }),
          }
        : launch,
    }),
  });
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
    teamRuns?.closeStreams?.();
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
  const disabled = () => { throw new ApiFailure('CAPABILITY_UNAVAILABLE'); };
  // Names each issue's nonterminal run wherever team runs are served, and keeps Start run from an issue that has one.
  function withRuns(requester: Requester, connectionId: string): (row: IssueRow) => IssueRow {
    return teamRuns?.issueRows(requester, connectionId) ?? ((row) => row);
  }

  const issuesModule = createIssuesModule({
    db,
    fetcher: request,
    identity,
    repositories: {
      issues: repositories.issues,
      issue: repositories.issue,
      updateIssue: repositories.updateIssue,
      sync: (requester, connectionId, syncOptions) =>
        repositoriesModule.sync(requester, connectionId, syncOptions),
    },
    documentation,
    artifactEffects,
    metadataSync,
    attachments: artifactAttachments,
    issueUpdates,
    isVisualEvidenceEnabled: () => runs?.settings().visualEvidenceEnabled === true,
    appendVisualEvidenceBonus,
    draftWorkItem,
    draftWorkItemField,
    decorateIssueRow: (requester, connectionId, row) => withRuns(requester, connectionId)(row),
    decorateIssueDetailRow: (requester, connectionId, key, row) =>
      tasksModule.decorateIssueDetailRow(requester, connectionId, key, row),
    closeIssue: disabled,
  });
  const {
    createIssue,
    issueCreateOptions,
    draftIssue,
    draftIssueField,
  } = issuesModule;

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
      if (!worker.signal.aborted) {
        logEvent('warn', 'JOBS_BACKGROUND_ACCESS_CHECK_FAILED', {
          'reason.code': 'JOBS_BACKGROUND_ACCESS_CHECK_FAILED',
        });
      }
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
        issues: issuesModule.issues,
        issue: issuesModule.issue,
        createIssue,
        issueCreateOptions,
        updateIssue: repositories.updateIssue,
        draftIssue,
        draftIssueField,
        uploadAttachment: artifactAttachments.upload,
        recheckAttachment: artifactAttachments.recheck,
        cancelAttachment: artifactAttachments.cancel,
        abandonAttachmentBatch: artifactAttachments.abandonBatch,
        previewAttachment: artifactAttachments.preview,
        getArtifactBranch: artifactsModule.getBranch,
        getArtifactBranchDrift: artifactsModule.getDrift,
        ensureArtifactBranch: artifactsModule.initializeBranch,
        recheckArtifactBranch: artifactsModule.recheckBranch,
        acknowledgeArtifactBranchDrift: artifactsModule.acknowledgeDrift,
        initializeArtifactBranch,
        pullRequests: pullRequestsModule.pullRequests, closeIssue: issuesModule.closeIssue,
      },
      tasks: tasksModule.port,
      operations: {
        // A run command's operation is the runs module's; every other operation is a repository's.
        read: (requester, id) => teamRuns?.operation(requester, id) ?? repositoriesModule.read(requester, id),
        sync: (requester, id, options?: { provisionArtifactBranch?: boolean }) =>
          repositoriesModule.sync(requester, id, options),
        input: disabled, archive: disabled, remove: disabled,
        authorizeEffect(requester, effect) {
          if (!('connectionId' in effect) || !identity.connections(requester).items.some(({ id }) => id === effect.connectionId)) {
            throw new ApiFailure('NOT_FOUND');
          }
          if (effect.kind === 'start' && tasksModule.hasLauncher) return;
          disabled();
        },
      },
      ...(teamRuns && { runs: teamRuns.port }),
      ...(insightsModule && { insights: insightsModule.port }),
      jobs: jobsModule.port,
    },
  } satisfies PortalOptions;
  return {
    portal, identity, transport, initializeArtifactBranch, metadataSync,
    artifactBranches, artifactGitHub,
    byocBridge: teamRuns?.byocBridge,
    syncConnectionReadOnly(requester: Requester, connectionId: string) {
      return repositoriesModule.sync(requester, connectionId, { provisionArtifactBranch: false });
    },
    start() {
      if (timer || worker.signal.aborted) return;
      factoryInstance.get();
      repositories.recoverInterrupted();
      tasksModule.recoverInterrupted();
      teamRuns?.recoverInterrupted();
      try {
        metadataSync.enqueueWorkItemBackfill();
      } catch {
        recordSafeFailure('WORK_ITEM_METADATA_BACKFILL_FAILED');
      }
      try {
        teamRuns?.enqueueStartupBackfill();
      } catch {
        recordSafeFailure('RUN_METADATA_BACKFILL_FAILED');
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
          .catch(() => { recordSafeFailure('JOBS_STARTUP_RECOVERY_FAILED'); })
          .finally(() => { jobsRecovering = undefined; });
      }).unref();
      if (teamRuns) {
        hydrationTimer = setImmediate(() => {
          hydrationTimer = undefined;
          if (worker.signal.aborted) return;
          hydrating = teamRuns.hydrateCosts(worker.signal, (signal, work) => workerSignal.run(signal, work))
            .catch(() => { recordSafeFailure('HYDRATION_FAILED'); })
            .finally(() => { hydrating = undefined; });
        }).unref();
      }
      timer = setInterval(() => {
        if (tasksModule.hasLauncher && !launching) {
          launching = workerSignal.run(worker.signal, () => tasksModule.runNext(worker.signal)!)
            .catch(() => { recordSafeFailure('SUPERVISED_TASK_WORKER_FAILED'); })
            .finally(() => { launching = undefined; });
        }
        if (teamRuns && !advancing) {
          advancing = workerSignal.run(worker.signal, () => teamRuns.runNext(worker.signal))
            .catch(() => { recordSafeFailure('TEAM_RUN_WORKER_FAILED'); })
            .finally(() => { advancing = undefined; });
        }
        if (running) return;
        running = workerSignal.run(worker.signal, () => repositories.runNextOperation(worker.signal))
          .then(() => undefined, () => { recordSafeFailure('REPOSITORY_SYNC_WORKER_FAILED'); })
          .finally(() => { running = undefined; });
      }, workerIntervalMs).unref();
      jobsTimer = setInterval(() => {
        if (jobsTicking || worker.signal.aborted) return;
        const owner = resolveOwnerRequester();
        if (!owner) return;
        jobsTicking = workerSignal.run(worker.signal, () => runOwnerJobsTask(owner, jobsModule.tick))
          .catch(() => { recordSafeFailure('JOBS_SCHEDULER_TICK_FAILED'); })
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
