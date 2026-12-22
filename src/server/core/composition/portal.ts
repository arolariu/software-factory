import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { runSnapshotPath } from '../../../shared/slices/artifacts/manifest.js';
import type { IssueRowDto } from '../../../shared/slices/issues/schemas.js';
import {
  createArtifactsModule,
  createArtifactVisualUploader,
} from '../../slices/artifacts/module.js';
import {
  assertCanStartWithoutVault,
  createCopilotCatalog,
  createIdentity,
  createOAuthTransport,
  openApplicationVault,
  parseIdentityConfig,
  type CatalogInspection,
  type CredentialVault,
} from '../../slices/identity/module.js';
import { createInsightsModule } from '../../slices/insights/module.js';
import {
  createIssuesModule,
  type BrainstormWorkerFactory,
  createIssueUpdates,
  untilAborted,
  type WorkItemDrafter,
  type WorkItemFieldDrafter,
} from '../../slices/issues/module.js';
import { createJobsModule } from '../../slices/jobs/module.js';
import { createPullRequestsModule } from '../../slices/pull-requests/module.js';
import { createLocalGitConnector, type createLocalSelections } from '../../slices/repo-connectors/module.js';
import type { BoundRepositoryAccess } from '../../slices/repositories/types.js';
import {
  createRepositoriesModule,
  defaultRepositoryAutoSyncPolicy,
  type RepositoryAutoSyncPolicy,
} from '../../slices/repositories/module.js';
import {
  appendVisualEvidenceBonus,
  createGitHubPort,
  createRuns,
  type RunsOptions,
} from '../../slices/runs/module.js';
import { createFactoryInstanceStore } from '../../slices/settings/module.js';
import { createTasksModule } from '../../slices/tasks/module.js';
import { ApiFailure } from '../http/problems.js';
import { createGitHubRest } from '../provider/github-rest.js';
import {
  CREDENTIAL_VAULT_FILENAME,
  DEFAULT_GITHUB_API_ORIGIN,
  INVALID_CREDENTIAL_KEY_MESSAGE,
  INVALID_IDENTITY_CONFIG_MESSAGE,
  REPOSITORY_CURSORS_HMAC_DOMAIN,
} from './constants.js';
import type {
  GatedEffect,
  IdentityFiles,
  PortalLaunchOptions,
  PortalOptions,
  PortalSlicePorts,
} from './types.js';
import { createPortalWorkerContext, createPortalWorkers, type PortalWorkers } from './workers.js';

export {
  createArtifactVisualUploader,
  type IdentityFiles,
  type PortalLaunchOptions,
  type PortalOptions,
  type PortalSlicePorts,
};

/**
 * Opens legacy file-configured identity mode (`configFile` + `keyFile`) and composes the portal.
 */
export function openIdentityPortal(
  db: SQLite.Database,
  dataDir: string,
  files: IdentityFiles,
  fetcher: typeof fetch = fetch,
  launch?: PortalLaunchOptions,
) {
  let setup: ReturnType<typeof parseIdentityConfig>;
  try {
    setup = parseIdentityConfig(JSON.parse(readFileSync(files.configFile, 'utf8')) as unknown);
  } catch {
    throw new Error(INVALID_IDENTITY_CONFIG_MESSAGE);
  }
  let key: Buffer;
  try {
    key = readFileSync(files.keyFile);
  } catch {
    assertCanStartWithoutVault(db);
    throw new Error(INVALID_CREDENTIAL_KEY_MESSAGE);
  }
  const cursorKey = createHmac('sha256', key).update(REPOSITORY_CURSORS_HMAC_DOMAIN).digest();
  const vault = (() => {
    try {
      return openApplicationVault(db, join(dataDir, CREDENTIAL_VAULT_FILENAME), key);
    } finally {
      key.fill(0);
    }
  })();
  return createConfiguredPortal(db, setup, vault, cursorKey, fetcher, undefined, launch);
}

/**
 * Composes every server vertical slice (`identity`, `artifacts`, `repositories`, `pull-requests`,
 * `issues`, `tasks`, `runs`, `insights`, `jobs`) and their background worker supervisor.
 */
export function createConfiguredPortal(
  db: SQLite.Database,
  setup: ReturnType<typeof parseIdentityConfig> & { localSelections?: ReturnType<typeof createLocalSelections> },
  vault: CredentialVault,
  cursorKey: Buffer,
  fetcher: typeof fetch = fetch,
  inspectCopilot?: CatalogInspection,
  launch?: PortalLaunchOptions,
  runs?: RunsOptions,
  automaticSync: RepositoryAutoSyncPolicy = defaultRepositoryAutoSyncPolicy,
  draftWorkItem?: WorkItemDrafter,
  draftWorkItemField?: WorkItemFieldDrafter,
  brainstormWorkerFactory?: BrainstormWorkerFactory,
) {
  const workerContext = createPortalWorkerContext(fetcher);
  const { request } = workerContext;
  const transport = createOAuthTransport(request);
  const identity = createIdentity({ db, vault, ...setup, ...transport, fetcher: request });
  const localGit = setup.localSelections && createLocalGitConnector(db, setup.localSelections);
  const resolveRepository = (id: string, requester: Requester) =>
    localGit?.resolve(id, requester) ?? identity.repositoryContext(id, requester);
  const listRepositories = (requester: Requester) => ({
    items: [...identity.connections(requester).items, ...(localGit?.list(requester) ?? [])],
  });
  const repositoryAccess = (id: string, requester: Requester) =>
    localGit?.resolve(id, requester) ? 'valid' as const : identity.readGrant(id, requester);

  async function verifyConnection(connection: BoundRepositoryAccess, requester: Requester) {
    if (connection.grantId === null) {
      if (!localGit) throw new ApiFailure('ACCESS_DENIED');
      await localGit.verify(connection.id, requester);
      return;
    }
    const host = connection.provider === 'github' ? connection.target.host : 'azure-devops';
    const registration = setup.registry.registration(host, 'repository');
    const tokens = await identity.readTokens(connection.grantId, requester);
    const proof = await transport
      .verifyRepository(registration, connection.target, tokens.accessToken)
      .catch((error: unknown) => {
        if (error instanceof ApiFailure && error.code === 'NOT_FOUND') {
          throw new ApiFailure('ACCESS_DENIED');
        }
        throw error;
      });
    if (
      proof.id !== connection.repositoryId ||
      proof.host !== connection.target.host ||
      proof.scope !== connection.scope
    ) {
      throw new ApiFailure('ACCESS_DENIED');
    }
  }

  const factoryInstance = createFactoryInstanceStore(db);
  let teamRuns: ReturnType<typeof createRuns> | undefined;
  let tasksModule!: ReturnType<typeof createTasksModule>;
  let jobsModule!: ReturnType<typeof createJobsModule>;
  let workers!: PortalWorkers;

  const artifactsModule = createArtifactsModule({
    db,
    mediaFor: (owner, id) => localGit?.resolve(id, owner) ? localGit.media : undefined,
    instance: factoryInstance,
    resolveConnection: identity.repositoryContext,
    resolveOwnerAlias: identity.resolveOwnerAlias,
    onFastForwardCommitted: (requester, connectionId, headSha) => {
      workers.scheduleMetadataHydration(requester, connectionId, headSha);
    },
    onHydrateNeeded: (requester, connectionId, headSha) => {
      workers.scheduleMetadataHydration(requester, connectionId, headSha);
    },
    fetcher: request,
    async resolve(requester, connectionId) {
      const connection = identity.repositoryContext(connectionId, requester);
      if (!connection) throw new ApiFailure('NOT_FOUND');
      const access = identity.readGrant(connectionId, requester);
      if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
      if (access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
      if (connection.provider !== 'github') {
        return { connection, token: '', subject: connection.subject };
      }
      const { accessToken } = await identity.readTokens(connection.grantId, requester);
      return { connection, token: accessToken, subject: connection.subject };
    },
    ...(runs && {
      listWorkItemRuns: (connectionId, workItemKey) =>
        teamRuns?.listWorkItemRuns(connectionId, workItemKey) ?? [],
      runSerializer: (_connection, _userId, runId) =>
        teamRuns?.serializeRunForBranch(runId)?.snapshot ?? null,
      localCheckpointWriter: (requester, connectionId) => teamRuns?.localCheckpointWriter(requester, connectionId),
      onRunSnapshotSynced: (runId, blobSha, syncedVersion) => {
        teamRuns?.markSnapshotSynced(runId, blobSha, syncedVersion);
      },
      ownsRun: (requester, connection, runId) => teamRuns?.ownedEpoch(runId, requester.id, connection) !== undefined,
      runHydrator: async (requester, connection, snapshot, blobSha, headSha, disputed) => {
        const runConnection = identity.repositoryContext(connection.id, requester);
        if (!teamRuns || !runConnection) return disputed ? 'untrusted_ownership_change' : 'ignored';
        const verifyOwner = disputed || teamRuns.wouldStepDownOwnedRun({
          snapshot,
          connection: runConnection,
          requesterId: requester.id,
        });
        if (verifyOwner) {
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
        const outcome = teamRuns.hydrateRunSnapshot({
          snapshot,
          blobSha,
          connection: runConnection,
          requesterId: requester.id,
          onSteppedDown: (runId) => {
            teamRuns?.cancelRun(runId);
            artifactsModule.metadata.cancelOutbox(connection.id, 'run', runId);
          },
        });
        // Skipping a conflicting claim as an ordinary invalid blob would let the old owner publish.
        return verifyOwner && outcome === 'invalid' ? 'untrusted_ownership_change' : outcome;
      },
    }),
    wrapWork: (signal, work) => workerContext.runWithSignal(signal, work),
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
    listIdentityConnections: listRepositories,
    localProvider: localGit?.workItems,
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
      resolve: resolveRepository,
      readGrant: repositoryAccess,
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
        if (localGit?.resolve(connectionId, requester)) {
          await teamRuns?.syncLocal?.(requester, connectionId);
          return;
        }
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

  workers = createPortalWorkers({
    db,
    context: workerContext,
    factoryInstance,
    artifactBranches,
    artifactGitHub,
    metadataStore,
    metadataSync,
    repositories,
    checkAccess,
    getTasks: () => tasksModule,
    getRuns: () => teamRuns,
    getJobs: () => jobsModule,
    getIssues: () => issuesModule,
    closeResources() {
      cursorKey.fill(0);
      vault.close();
    },
  });

  const pullRequestsModule = createPullRequestsModule({
    readPullRequests: repositories.pullRequests,
  });
  const catalog = inspectCopilot && createCopilotCatalog(identity.readCopilotToken, inspectCopilot);

  teamRuns =
    runs &&
    createRuns({
      db,
      options: runs,
      fetcher: request,
      cursorKey,
      localGit,
      identity: { ...identity, repositoryContext: resolveRepository, readGrant: repositoryAccess, connections: listRepositories },
      instance: factoryInstance,
      artifacts: artifactGitHub,
      metadata: metadataStore,
      metadataSync,
      verifyOwnershipBeforeWrite: workers.verifyOwnershipBeforeWrite,
      ...(catalog && { catalog }),
      ...(runs.workspacesRoot && { workspacesRoot: runs.workspacesRoot }),
      visualUploader: artifactsModule.visualUploader,
    });

  const insightsModule = teamRuns?.insightsSource
    ? createInsightsModule({
        source: teamRuns.insightsSource,
        cursorKey,
        access: repositoryAccess,
        connections: listRepositories,
      })
    : undefined;

  tasksModule = createTasksModule({
    db,
    cursorKey,
    identity,
    fetcher: request,
    resolveRuns: () => teamRuns,
    ...(launch && {
      launch:
        'approvedTarget' in launch
          ? {
              approvedTarget: launch.approvedTarget,
              ...(launch.probe && { probe: launch.probe }),
              async verify(connection, account, requester) {
                const registration = setup.registry.registration('github.com', 'copilot');
                const token = await identity.readCopilotToken(account.id, requester);
                const [copilot] = await Promise.all([
                  transport.verifyIdentity(
                    registration,
                    { accessToken: token, refreshToken: null, expiresAt: null },
                    connection.target,
                  ),
                  verifyConnection(connection, requester),
                ]);
                const { host, scope, name } = connection.target;
                const matchingUrl = `https://${host}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`;
                if (
                  copilot.subject !== account.subject ||
                  copilot.repo?.id !== connection.repositoryId ||
                  copilot.repo.scope !== connection.scope ||
                  copilot.repo.url !== matchingUrl
                ) {
                  throw new ApiFailure('ACCESS_UNVERIFIED');
                }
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

  const disabled = (): never => {
    throw new ApiFailure('CAPABILITY_UNAVAILABLE');
  };

  function authorizeEffect(requester: Requester, effect: GatedEffect): void {
    if (
      !('connectionId' in effect) ||
      !identity.connections(requester).items.some(({ id }) => id === effect.connectionId)
    ) {
      throw new ApiFailure('NOT_FOUND');
    }
    if (effect.kind === 'start' && tasksModule.hasLauncher) return;
    disabled();
  }

  function withRuns(requester: Requester, connectionId: string): (row: IssueRowDto) => IssueRowDto {
    return teamRuns?.issueRows(requester, connectionId) ?? ((row) => row);
  }

  const issuesModule = createIssuesModule({
    db, cursorKey,
    connections: listRepositories,
    catalog, brainstormWorkerFactory,
    fetcher: request,
    identity: { ...identity, repositoryContext: resolveRepository, readGrant: repositoryAccess },
    localItems: (id, owner) => localGit?.resolve(id, owner) ? localGit.workItems(id, owner) : undefined,
    localDocumentation: localGit?.documentation,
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
    authorizeClose: (requester, connectionId, workItemKey) =>
      authorizeEffect(requester, { kind: 'close', connectionId, workItemKey }),
    closeIssue: disabled,
  });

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
    const { accessToken } = await untilAborted(signal, () =>
      identity.readTokens(connection.grantId, requester),
    );
    return { connection, token: accessToken };
  }

  jobsModule = createJobsModule({
    db,
    artifacts: artifactGitHub,
    listConnections(requester) {
      return identity.connections(requester).items.flatMap((item) =>
        item.provider === 'github' || item.provider === 'azure_devops'
          ? [
              {
                id: item.id,
                repoId: item.repoId,
                name: item.name,
                provider: item.provider,
                host: item.host,
              },
            ]
          : [],
      );
    },
    resolveRepository: resolveJobsRepository,
    async resolveCopilotToken(requester, signal) {
      const accounts = identity.copilotAccounts(requester);
      const accountId =
        accounts.defaultAccountId ??
        accounts.items.find((item) => item.state === 'connected' && item.host === 'github.com')?.id ??
        null;
      if (!accountId) return null;
      try {
        return await untilAborted(signal, () => identity.readCopilotToken(accountId, requester));
      } catch (error) {
        if (signal?.aborted) throw error;
        return null;
      }
    },
    async readDocumentation(input, token, signal) {
      const index = await untilAborted(signal, () =>
        documentation.index(
          {
            connectionId: input.connectionId,
            repositoryId: input.repositoryId,
            host: input.host,
            ref: input.targetBranch,
          },
          token,
          signal,
        ),
      );
      return index.entries;
    },
    async createIssue(requester, connectionId, input) {
      const created = await issuesModule.createIssue(requester, connectionId, {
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
      const origin =
        connection.target.host === 'github.com'
          ? DEFAULT_GITHUB_API_ORIGIN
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

  const portal: PortalOptions = {
    publicOrigin: setup.origin,
    slices: {
      identity: { ...identity, ...(catalog && { copilotCatalog: catalog }) },
      artifacts: {
        getBranch: artifactsModule.getBranch,
        getDrift: artifactsModule.getDrift,
        initialize: artifactsModule.initializeBranch,
        recheck: artifactsModule.recheckBranch,
        acknowledgeDrift: artifactsModule.acknowledgeDrift,
      },
      repositories: {
        connections: connectionsWithArtifacts,
        checkAccess,
        sync: (requester, id, options?: { provisionArtifactBranch?: boolean }) =>
          repositoriesModule.sync(requester, id, options),
        read: repositoriesModule.read,
        authorizeRemove: (requester, connectionId) =>
          authorizeEffect(requester, { kind: 'remove', connectionId }),
        remove: disabled,
      },
      ...(teamRuns && {
        readRunOperation: (requester: Requester, id: string) => teamRuns!.operation(requester, id),
      }),
      onRepositoryConnected: workers.initializeArtifactBranch,
      pullRequests: {
        pullRequests: pullRequestsModule.pullRequests,
      },
      issues: issuesModule.routesPort,
      tasks: {
        ...tasksModule.port,
        authorizeStart: (requester, connectionId, input) =>
          authorizeEffect(requester, { kind: 'start', connectionId, input }),
        authorizeInput: (requester, taskId) =>
          authorizeEffect(requester, { kind: 'input', taskId }),
        input: disabled,
        authorizeArchive: (requester, taskId) =>
          authorizeEffect(requester, { kind: 'archive', taskId }),
        archive: disabled,
      },
      ...(teamRuns && { runs: teamRuns.port }),
      ...(insightsModule && { insights: insightsModule.port }),
      jobs: jobsModule.port,
    },
  };

  return {
    portal,
    identity,
    localGit,
    disconnectRepository(connectionId: string, requester: Requester) {
      if (localGit?.resolve(connectionId, requester)) return localGit.disconnect(connectionId, requester);
      identity.disconnectRepository(connectionId, requester);
    },
    transport,
    initializeArtifactBranch: workers.initializeArtifactBranch,
    metadataSync,
    artifactBranches,
    artifactGitHub,
    syncConnectionReadOnly(requester: Requester, connectionId: string) {
      return repositoriesModule.sync(requester, connectionId, { provisionArtifactBranch: false });
    },
    start: workers.start,
    stop: workers.stop,
    close: workers.close,
  };
}
