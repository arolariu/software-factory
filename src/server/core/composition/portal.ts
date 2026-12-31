import type SQLite from 'better-sqlite3';
import { repositoryLabel } from '../../../shared/core/repository-label.js';
import type { Requester } from '../../../shared/core/types.js';
import { runSnapshotPath } from '../../../shared/slices/artifacts/manifest.js';
import type { IssueRowDto } from '../../../shared/slices/issues/schemas.js';
import { createArtifactsModule, createGitHubAccessCoordinator, ProviderFailure } from '../../slices/artifacts/module.js';
import {
  createRepositoryInformationModule, githubPublication, githubSource, githubSourceMetadata, localEmbedding, packStore,
} from '../../slices/repository-information/module.js';
import {
  createCopilotCatalog,
  createIdentity,
  createOAuthTransport,
  type CatalogInspection,
  type CredentialVault,
  type Registry,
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
import { createGitHubCache, createLocalGitConnector, type createLocalSelections } from '../../slices/repo-connectors/module.js';
import { logEvent } from '../telemetry/logger.js';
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
import { DESKTOP_SESSION_COOKIE_MAX_AGE } from '../http/constants.js';
import { ApiFailure } from '../http/problems.js';
import { createGitHubRest } from '../provider/github-rest.js';
import { DEFAULT_GITHUB_API_ORIGIN } from './constants.js';
import { createDesktopFeed } from './desktop-feed.js';
import type { ManagementOptions, PortalOptions } from './types.js';
import { createPortalOwnerResolver, createPortalWorkerContext, createPortalWorkers, type PortalWorkers } from './workers.js';

/**
 * Composes every server vertical slice (`identity`, `artifacts`, `repositories`, `pull-requests`,
 * `issues`, `runs`, `insights`, `jobs`) and their background worker supervisor.
 */
export function createConfiguredPortal(
  db: SQLite.Database,
  setup: {
    origin: string;
    registry: Registry;
    localSelections?: ReturnType<typeof createLocalSelections>;
    repositoriesRoot?: string;
    embedding?: ReturnType<typeof localEmbedding>;
    modelForConnection?: (id: string) => string;
    packsRoot?: string;
    keepSignedIn?: ManagementOptions['keepSignedIn'];
  },
  vault: CredentialVault,
  cursorKey: Buffer,
  fetcher: typeof fetch = fetch,
  inspectCopilot?: CatalogInspection,
  runs?: RunsOptions,
  automaticSync: RepositoryAutoSyncPolicy = defaultRepositoryAutoSyncPolicy,
  draftWorkItem?: WorkItemDrafter,
  draftWorkItemField?: WorkItemFieldDrafter,
  brainstormWorkerFactory?: BrainstormWorkerFactory,
) {
  const workerContext = createPortalWorkerContext(fetcher);
  const { request } = workerContext;
  const transport = createOAuthTransport(request);
  const identity = createIdentity({ db, vault, ...setup, ...transport, fetcher: request, onRepositoryDenied });
  const localGit = setup.localSelections && createLocalGitConnector(db, setup.localSelections);
  const resolveRepository = (id: string, requester: Requester) =>
    localGit?.resolve(id, requester) ?? identity.repositoryContext(id, requester);
  const listRepositories = (requester: Requester) => ({
    items: [...identity.connections(requester).items, ...(localGit?.list(requester) ?? [])],
  });
  const repositoryAccess = (id: string, requester: Requester) =>
    localGit?.resolve(id, requester) ? 'valid' as const : identity.readGrant(id, requester);

  async function verifyConnection(connection: BoundRepositoryAccess, requester: Requester, token?: string) {
    if (connection.grantId === null) {
      if (!localGit) throw new ApiFailure('ACCESS_DENIED');
      await localGit.verify(connection.id, requester);
      return;
    }
    const host = connection.provider === 'github' ? connection.target.host : 'azure-devops';
    const registration = setup.registry.registration(host, 'repository');
    const accessToken = token ?? (await identity.readTokens(connection.grantId, requester)).accessToken;
    const proof = await transport
      .verifyRepository(registration, connection.target, accessToken)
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
  let jobsModule!: ReturnType<typeof createJobsModule>;
  let workers!: PortalWorkers;

  async function resolveGitHub(requester: Requester, connectionId: string) {
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    const access = identity.readGrant(connectionId, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
    if (access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
    const token = connection.provider === 'github' ? (await identity.readTokens(connection.grantId, requester)).accessToken : '';
    return { connection, token, subject: connection.subject };
  }
  const coordinator = createGitHubAccessCoordinator({ resolve: resolveGitHub, fetcher: request, now: Date.now });
  function onRepositoryDenied(id: string) {
    repositoryInformation.clearRetry(id);
    cleanCaches();
  }
  function deny(id: string, owner: Requester, generation: number) {
    const denied = identity.markConnectionDenied(id, owner, generation);
    if (denied) onRepositoryDenied(id);
    return denied;
  }
  const githubCache = setup.repositoriesRoot ? createGitHubCache(setup.repositoriesRoot, (owner, id) => {
    const access = identity.readGrant(id, owner);
    if (access === 'denied') return;
    const connection = identity.repositoryContext(id, owner);
    if (connection?.provider !== 'github' || connection.target.host !== 'github.com') return;
    const { generation, repositoryId, subject, target } = connection;
    return { generation, repositoryId, subject, unverified: access !== 'valid',
      url: `https://github.com/${encodeURIComponent(target.scope)}/${encodeURIComponent(target.name)}.git` };
  }, async (owner, id) => {
    const { connection, token } = await resolveGitHub(owner, id);
    if (!token) throw new ApiFailure('ACCESS_DENIED');
    try {
      await verifyConnection(connection, owner, token);
      identity.markConnectionVerified(id, owner, connection.generation);
    } catch (error) {
      if (error instanceof ApiFailure && error.code === 'ACCESS_DENIED') deny(id, owner, connection.generation);
      throw error;
    }
    return token;
  }) : undefined;
  function connected(owner: Requester, id: string) {
    repositoryInformation.clearRetry(id);
    workers.initializeArtifactBranch(owner, id);
    if (githubCache) void Promise.resolve().then(() => githubCache.prepare(owner, id))
      .catch(error => logEvent('warn', 'REPOSITORY_PREPARATION_FAILED', {}, error));
  }
  const cacheOwner = createPortalOwnerResolver(db);
  async function sweep() {
    const owner = cacheOwner();
    if (!githubCache || !owner) return;
    const live = identity.connections(owner).items.filter(item =>
      item.provider === 'github' && item.host === 'github.com' && item.access !== 'denied');
    await githubCache.sweep(owner, live.map(item => item.id));
  }
  let cacheTimer: NodeJS.Timeout | undefined;
  function cleanCaches() {
    void sweep().catch(error => logEvent('warn', 'REPOSITORY_CLEANUP_FAILED', {}, error));
  }
  const packs = setup.packsRoot ? packStore(setup.packsRoot, fetcher) : undefined;
  const embedding = setup.embedding ?? localEmbedding(packs, setup.modelForConnection);
  const repositoryInformation = createRepositoryInformationModule({
    db, embedding,
    bindings: owner => [...identity.githubRepositoryMetadata(owner), ...(localGit?.repositoryMetadata(owner) ?? [])],
    sessionOwner: session => identity.resolveRequester(session),
    ...(packs && { packs }),
    localGeneration(owner, id) {
      const local = localGit?.resolve(id, owner);
      if (local) return artifactBranches.getForUser(id, owner.id)?.state === 'ready' ? local.generation : undefined;
      return identity.readGrant(id, owner) === 'valid' ? identity.repositoryContext(id, owner)?.generation : undefined;
    },
    async access(owner, id, observed) {
      if (localGit?.resolve(id, owner)) {
        await localGit.verify(id, owner);
        const binding = localGit.requireBinding(id, owner);
        return { generation: binding.generation, writable: true, author: 'Software Factory',
          reader: localGit.informationSource(binding), git: localGit.informationPublication(binding) };
      }
      const resolved = await coordinator.resolveAccess(owner, id);
      if (resolved.kind !== 'github') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const { connection, subject, token } = resolved;
      const { host } = connection.target;
      const api = coordinator.client(connection, token, owner, id, 6 * 1024 ** 2, 32 * 1024 ** 2, subject);
      const verified = githubSourceMetadata(await api.request('').catch((error: unknown) => {
        if (error instanceof ProviderFailure && [401, 403, 404].includes(error.status)) {
          deny(id, owner, connection.generation);
          throw new ApiFailure('ACCESS_DENIED');
        }
        throw error;
      }));
      if (verified.repositoryId !== connection.repositoryId) {
        deny(id, owner, connection.generation);
        throw new ApiFailure('NOT_FOUND');
      }
      observed?.(verified.observation);
      const registration = setup.registry.registration(host, 'repository');
      const profile = await transport.verifyIdentity(registration, await identity.readTokens(connection.grantId, owner), null);
      if (profile.subject !== subject) throw new ApiFailure('ACCESS_DENIED');
      const objects = host === 'github.com' ? githubCache?.bind(owner, id, connection.generation) : undefined;
      const reader = githubSource(connection.repositoryId, (path, signal) => {
        signal.throwIfAborted();
        return api.request(path);
      }, objects, verified);
      return { reader, git: githubPublication(api, objects, profile.label), generation: connection.generation,
        author: profile.label, writable: verified.observation.writable, host };
    },
  });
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
    resolve: resolveGitHub,
    ...(runs && {
      listWorkItemRuns: (connectionId, workItemKey) =>
        teamRuns?.listWorkItemRuns(connectionId, workItemKey) ?? [],
      runSerializer: (_connection, _userId, runId) =>
        teamRuns?.serializeRunForBranch(runId)?.snapshot ?? null,
      localCheckpointWriter: (requester, connectionId) => teamRuns?.localCheckpointWriter(requester, connectionId),
      onRunSnapshotSynced: (runId, blobSha, syncedVersion) => {
        teamRuns?.markSnapshotSynced(runId, blobSha, syncedVersion);
      },
      isRunPublished: (runId) => teamRuns?.isRunPublished(runId) ?? false,
      newestOwnedRun: (connectionId, userId) => teamRuns?.newestOwnedRun(connectionId, userId),
      ownsRun: (requester, connection, runId) => teamRuns?.ownedEpoch(runId, requester.id, connection) !== undefined,
      runHydrator: async (requester, connection, snapshot, blobSha, headSha, disputed, isCurrent) => {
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
        if (!isCurrent()) return 'superseded';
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
      deny,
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
    getRuns: () => teamRuns,
    getJobs: () => jobsModule,
    getIssues: () => issuesModule,
    closeResources() {
      cursorKey.fill(0);
      vault.close();
    },
  });

  const pullRequestsModule = createPullRequestsModule({
    db,
    readPullRequests: repositories.pullRequests,
    async resolve(owner, id) {
      if (localGit?.resolve(id, owner)) return localGit.standalone(await localGit.verify(id, owner));
      const connection = identity.repositoryContext(id, owner);
      if (!connection) throw new ApiFailure('NOT_FOUND');
      if (connection.provider !== 'github' || connection.target.host !== 'github.com' || !connection.subject) {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
      function verify() {
        const current = identity.repositoryContext(id, owner);
        if (!current || current.generation !== connection?.generation || current.grantId !== connection.grantId ||
          current.repositoryId !== connection.repositoryId || identity.readGrant(id, owner) !== 'valid') {
          throw new ApiFailure('ACCESS_UNVERIFIED');
        }
      }
      verify();
      const { accessToken } = await identity.readTokens(connection.grantId, owner);
      return { owner: connection.target.scope, name: connection.target.name, generation: connection.generation,
        repositoryId: connection.repositoryId, subject: connection.subject, token: accessToken, fetcher: request, verify,
        controlled: (key: number) => teamRuns?.recordedPulls(connection.repoId).includes(key) ?? false };
    },
  });
  const catalog = inspectCopilot && createCopilotCatalog(identity.readCopilotToken, inspectCopilot);

  teamRuns =
    runs &&
    createRuns({
      db,
      ...(githubCache && { seedWorkspace: (owner: Requester, id: string, generation: number) =>
        githubCache.bind(owner, id, generation).seed }),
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
    authorizeClose(requester, id) {
      if (!identity.connections(requester).items.some(item => item.id === id)) throw new ApiFailure('NOT_FOUND');
    },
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
    // The window's cookie lasts as long as the server's session, or the two would disagree on who is signed in.
    cookieMaxAge: setup.keepSignedIn && DESKTOP_SESSION_COOKIE_MAX_AGE,
    slices: {
      githubCache,
      repositoryInformation,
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
      },
      ...(teamRuns && {
        readRunOperation: (requester: Requester, id: string) => teamRuns!.operation(requester, id),
      }),
      onRepositoryConnected: connected,
      pullRequests: pullRequestsModule.routesPort,
      issues: issuesModule.routesPort,
      ...(teamRuns && { runs: teamRuns.port }),
      ...(insightsModule && { insights: insightsModule.port }),
      jobs: jobsModule.port,
    },
  };

  return {
    portal,
    desktop: createDesktopFeed({
      owner: createPortalOwnerResolver(db),
      signedIn: identity.hasSession,
      repositories: (owner) => listRepositories(owner).items.map((item) => ({ id: item.id, name: repositoryLabel(item) })),
      access: repositoryAccess,
      runs: teamRuns?.desktop,
      jobs: jobsModule.desktop,
      discussions: issuesModule.brainstorms.desktop,
    }),
    runWorkspace: (requester: Requester, runId: string) => teamRuns?.desktop.workspace(requester, runId) ?? null,
    identity,
    localGit,
    disconnectRepository(connectionId: string, requester: Requester) {
      if (localGit?.resolve(connectionId, requester)) localGit.disconnect(connectionId, requester);
      else identity.disconnectRepository(connectionId, requester);
      repositoryInformation.clearRetry(connectionId);
      if (githubCache) cleanCaches();
    },
    transport,
    initializeArtifactBranch: connected,
    metadataSync,
    artifactBranches,
    artifactGitHub,
    syncConnectionReadOnly(requester: Requester, connectionId: string) {
      // Classic Git connects through management rather than the OAuth callback.
      if (localGit?.resolve(connectionId, requester)) repositoryInformation.clearRetry(connectionId);
      return repositoriesModule.sync(requester, connectionId, { provisionArtifactBranch: false });
    },
    start() {
      workers.start();
      if (githubCache && !cacheTimer) {
        cleanCaches();
        cacheTimer = setInterval(cleanCaches, 60_000).unref();
      }
    },
    stop() {
      clearInterval(cacheTimer);
      cacheTimer = undefined;
      repositoryInformation.stop();
      githubCache?.stop();
      workers.stop();
    },
    async close() {
      repositoryInformation.stop();
      clearInterval(cacheTimer);
      workers.stop();
      await githubCache?.close();
      await workers.close();
      await embedding.close?.();
    },
  };
}
