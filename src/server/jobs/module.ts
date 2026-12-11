import type SQLite from 'better-sqlite3';
import type {
  JobRepositoryStatusDto,
  JobsListResponse,
  JobsSyncRequest,
  JobsSyncResponse,
} from '../../shared/api/job-schemas.js';
import type { PortalModules, Requester } from '../http/portal-modules.js';
import type { RuntimeFactory } from '../identity/copilot-runtime.js';
import type { ArtifactGitHubService } from '../repositories/artifact-github.js';
import type { RepositoryDocumentationEntry } from '../repositories/documentation-cache.js';
import { createJobCrudService, toJobDto } from './crud.js';
import {
  createJobDraftPublisher,
  type CreatePublishedDraftIssueInput,
  type JobDraftPublisherDeps,
  type PublishedDraftIssueResult,
} from './draft-publisher.js';
import {
  createFactoryManagedJobExecutor,
  type FactoryManagedJobClient,
  type FactoryManagedJobExecutor,
  type FactoryManagedRepoAccess,
} from './factory-managed.js';
import {
  createGitHubManagedJobExecutor,
  type GitHubManagedJobExecutor,
} from './github-managed.js';
import { createJobScheduler } from './scheduler.js';
import { createJobStore } from './store.js';
import { createJobSyncService, type JobConnectionInfo } from './sync.js';

export interface JobsModuleDeps {
  db: SQLite.Database;
  artifacts: Pick<
    ArtifactGitHubService,
    'commitArtifacts' | 'getBranchStatus' | 'syncBranch' | 'listNamespaceTree' | 'readBlobBySha'
  >;
  listConnections(requester: Requester): readonly JobConnectionInfo[] | Promise<readonly JobConnectionInfo[]>;
  getConnection?(
    requester: Requester,
    connectionId: string,
  ): JobConnectionInfo | undefined | Promise<JobConnectionInfo | undefined>;
  resolveRepository(
    requester: Requester,
    connectionId: string,
    signal?: AbortSignal,
  ): Promise<FactoryManagedRepoAccess | null>;
  resolveCopilotToken(requester: Requester, signal?: AbortSignal): Promise<string | null>;
  createIssue(
    requester: Requester,
    connectionId: string,
    input: CreatePublishedDraftIssueInput,
  ): Promise<PublishedDraftIssueResult>;
  findIssueByMarker?: JobDraftPublisherDeps['findIssueByMarker'];
  readDocumentation?: (
    input: { connectionId: string; repositoryId: string; host: string; targetBranch: string },
    token: string,
    signal?: AbortSignal,
  ) => Promise<readonly RepositoryDocumentationEntry[]>;
  createRuntime?: RuntimeFactory<FactoryManagedJobClient>;
  factoryManaged?: FactoryManagedJobExecutor;
  githubManaged?: GitHubManagedJobExecutor;
  fetcher?: typeof fetch;
  now?: () => number;
  randomHex?: (bytes: number) => string;
  maxConcurrentLocalRuns?: number;
  idleSyncIntervalMs?: number;
}

export interface JobsModule {
  port: NonNullable<PortalModules['jobs']>;
  tick(requester: Requester): Promise<void>;
  recoverInterrupted(requester: Requester): Promise<void>;
  close(): Promise<void>;
}

export function createJobsModule(deps: JobsModuleDeps): JobsModule {
  const {
    db,
    artifacts,
    listConnections,
    resolveRepository,
    resolveCopilotToken,
    createIssue,
    readDocumentation,
    createRuntime,
    fetcher,
  } = deps;
  const now = deps.now ?? Date.now;

  async function getConnection(
    requester: Requester,
    connectionId: string,
  ): Promise<JobConnectionInfo | undefined> {
    if (deps.getConnection) {
      return deps.getConnection(requester, connectionId);
    }
    const connections = await listConnections(requester);
    return connections.find((item) => item.id === connectionId);
  }

  const store = createJobStore(db, now);
  const sync = createJobSyncService({
    artifacts,
    store,
    listConnections,
    getConnection,
    now,
  });
  const crud = createJobCrudService({
    artifacts,
    store,
    sync,
    getConnection,
    now,
  });
  const factoryManaged = deps.factoryManaged ?? createFactoryManagedJobExecutor({
    resolveRepository,
    resolveCopilotToken,
    ...(readDocumentation ? { readDocumentation } : {}),
    ...(createRuntime ? { createRuntime } : {}),
    ...(fetcher ? { fetcher } : {}),
    now,
  });
  const githubManaged = deps.githubManaged ?? createGitHubManagedJobExecutor({
    store,
    resolveRepository,
    resolveCopilotToken,
    ...(fetcher ? { fetcher } : {}),
    now,
  });
  const draftPublisher = createJobDraftPublisher({
    artifacts,
    store,
    sync,
    getConnection,
    createIssue,
    ...(deps.findIssueByMarker ? { findIssueByMarker: deps.findIssueByMarker } : {}),
    now,
  });
  const scheduler = createJobScheduler({
    store,
    artifacts,
    sync,
    factoryManaged,
    githubManaged,
    listConnections,
    getConnection,
    now,
    ...(deps.randomHex ? { randomHex: deps.randomHex } : {}),
    ...(deps.maxConcurrentLocalRuns !== undefined
      ? { maxConcurrentLocalRuns: deps.maxConcurrentLocalRuns }
      : {}),
    ...(deps.idleSyncIntervalMs !== undefined
      ? { idleSyncIntervalMs: deps.idleSyncIntervalMs }
      : {}),
  });

  async function list(requester: Requester): Promise<JobsListResponse> {
    const connections = await listConnections(requester);
    const connectionMap = new Map(connections.map((item) => [item.id, item]));
    const syncByConnection = new Map(
      store.listBranchSyncsForUser(requester.id).map((record) => [record.connectionId, record]),
    );

    const repositories: JobRepositoryStatusDto[] = connections.map((conn) => {
      const syncRecord = syncByConnection.get(conn.id);
      return {
        connectionId: conn.id,
        repositoryId: conn.repoId,
        name: conn.name,
        provider: conn.provider,
        host: conn.host,
        artifactBranch: conn.provider === 'github' ? artifacts.getBranchStatus(requester, conn.id) : null,
        syncedHeadSha: syncRecord?.syncedHeadSha ?? null,
        lastSyncedAt: syncRecord?.lastSyncedAt != null
          ? new Date(syncRecord.lastSyncedAt).toISOString()
          : null,
        syncErrorCode: syncRecord?.syncErrorCode ?? null,
      };
    });

    const items = store
      .listJobsForUser(requester.id)
      .flatMap((record) => {
        const conn = connectionMap.get(record.connectionId);
        if (!conn) return [];
        return [toJobDto(record, { repositoryId: conn.repoId, targetRepo: conn.name })];
      });

    return { items, repositories };
  }

  async function syncJobs(
    requester: Requester,
    input: JobsSyncRequest = {},
  ): Promise<JobsSyncResponse> {
    let syncedCount = 0;
    if (input.connectionId !== undefined) {
      const result = await sync.syncConnection(requester, input.connectionId);
      syncedCount = result.synced ? 1 : 0;
    } else {
      ({ syncedCount } = await sync.syncAll(requester));
    }
    const snapshot = await list(requester);
    return { ...snapshot, syncedCount };
  }

  const port: NonNullable<PortalModules['jobs']> = {
    list,
    sync: syncJobs,
    create: (requester, connectionId, input) => crud.createJob(requester, connectionId, input),
    updateContract: (requester, connectionId, jobId, input) =>
      crud.updateContract(requester, connectionId, jobId, input),
    saveVersion: (requester, connectionId, jobId, input) =>
      crud.saveVersion(requester, connectionId, jobId, input),
    setStatus: (requester, connectionId, jobId, input) =>
      crud.setStatus(requester, connectionId, jobId, input),
    delete: (requester, connectionId, jobId, input) =>
      crud.deleteJob(requester, connectionId, jobId, input),
    runNow: (requester, connectionId, jobId, input) =>
      scheduler.runNow(requester, connectionId, jobId, input),
    publishDraft: (requester, connectionId, jobId, runKey, draftId, input) =>
      draftPublisher.publishDraft(requester, connectionId, jobId, runKey, draftId, input.requestId),
    discardDraft: (requester, connectionId, jobId, runKey, draftId, input) =>
      draftPublisher.discardDraft(requester, connectionId, jobId, runKey, draftId, input.requestId),
  };

  return {
    port,
    tick: scheduler.tick,
    recoverInterrupted: scheduler.recoverInterrupted,
    close: scheduler.close,
  };
}
