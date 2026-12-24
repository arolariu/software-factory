import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type {
  JobRepositoryStatusDto,
  JobsListResponse,
  JobsSyncRequest,
  JobsSyncResponse,
} from '../../../shared/slices/jobs/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { ArtifactGitHubService } from '../artifacts/module.js';
import { createJobCrudService, slugifyJobName, toJobDto, toJobExecutionDto, toJobVersionDto } from './crud.js';
import { createJobDesktopReads } from './desktop-reads.js';
import {
  createJobDraftPublisher,
  draftPublishMarker,
  type CreatePublishedDraftIssueInput,
  type JobDraftPublisherDeps,
  type PublishedDraftIssueResult,
} from './draft-publisher.js';
import type { JobRoutesPort } from './routes.js';
import {
  createFactoryManagedJobExecutor,
  type FactoryManagedJobClient,
  type FactoryManagedJobExecutor,
  type FactoryManagedJobExecutorDeps,
  type FactoryManagedJobInput,
  type FactoryManagedJobResult,
  type FactoryManagedJobSession,
} from './runtimes/factory-managed.js';
import {
  createGitHubManagedJobExecutor,
  jobRunMarker,
  type GitHubManagedJobExecutor,
} from './runtimes/github-managed.js';
import { createJobScheduler, type JobScheduler, type JobSchedulerDeps } from './scheduler/scheduler.js';
import { createJobStore, jobDraftPublishFingerprint, type JobStore } from './store/store.js';
import { createJobSyncService, type JobConnectionInfo, type JobSyncService } from './sync.js';
import type { JobDesktopReads } from './types.js';

export {
  createFactoryManagedJobExecutor,
  createGitHubManagedJobExecutor,
  createJobCrudService,
  createJobDraftPublisher,
  createJobScheduler,
  createJobStore,
  createJobSyncService,
  draftPublishMarker,
  jobDraftPublishFingerprint,
  jobRunMarker,
  slugifyJobName,
  toJobDto,
  toJobExecutionDto,
  toJobVersionDto,
  type CreatePublishedDraftIssueInput,
  type FactoryManagedJobClient,
  type FactoryManagedJobExecutor,
  type FactoryManagedJobExecutorDeps,
  type FactoryManagedJobInput,
  type FactoryManagedJobResult,
  type FactoryManagedJobSession,
  type GitHubManagedJobExecutor,
  type JobConnectionInfo,
  type JobDraftPublisherDeps,
  type JobRoutesPort,
  type JobScheduler,
  type JobSchedulerDeps,
  type JobStore,
  type JobSyncService,
  type PublishedDraftIssueResult,
};

/** Dependencies required to construct {@link createJobsModule}. */
interface JobsModuleDeps
  extends Pick<
    FactoryManagedJobExecutorDeps,
    'resolveRepository' | 'resolveCopilotToken' | 'readDocumentation' | 'createRuntime' | 'fetcher' | 'now'
  > {
  db: SQLite.Database;
  artifacts: Pick<
    ArtifactGitHubService,
    'commitArtifacts' | 'getBranchStatus' | 'syncBranch' | 'listNamespaceTree' | 'readBlobBySha'
    | 'checkJobCreation' | 'unsettledJobDefinition' | 'hasArtifactWrite'
  >;
  listConnections(requester: Requester): readonly JobConnectionInfo[] | Promise<readonly JobConnectionInfo[]>;
  getConnection?(
    requester: Requester,
    connectionId: string,
  ): JobConnectionInfo | undefined | Promise<JobConnectionInfo | undefined>;
  createIssue(
    requester: Requester,
    connectionId: string,
    input: CreatePublishedDraftIssueInput,
  ): Promise<PublishedDraftIssueResult>;
  findIssueByMarker?: JobDraftPublisherDeps['findIssueByMarker'];
  factoryManaged?: FactoryManagedJobExecutor;
  githubManaged?: GitHubManagedJobExecutor;
  randomHex?: (bytes: number) => string;
  maxConcurrentLocalRuns?: number;
  idleSyncIntervalMs?: number;
}

/** Composed `jobs` vertical slice module surface. */
interface JobsModule {
  readonly port: JobRoutesPort;
  readonly routesPort: JobRoutesPort;
  readonly desktop: JobDesktopReads;
  tick(requester: Requester): Promise<void>;
  recoverInterrupted(requester: Requester): Promise<void>;
  close(): Promise<void>;
}

/**
 * Constructs the `jobs` vertical slice module composing SQLite projections, artifact-branch sync,
 * CAS-verified CRUD, staged-draft publication, runtime adapters, and the cron/manual scheduler.
 */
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
  const factoryManaged =
    deps.factoryManaged
    ?? createFactoryManagedJobExecutor({
      resolveRepository,
      resolveCopilotToken,
      ...(readDocumentation ? { readDocumentation } : {}),
      ...(createRuntime ? { createRuntime } : {}),
      ...(fetcher ? { fetcher } : {}),
      now,
    });
  const githubManaged =
    deps.githubManaged
    ?? createGitHubManagedJobExecutor({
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
        lastSyncedAt:
          syncRecord?.lastSyncedAt != null ? new Date(syncRecord.lastSyncedAt).toISOString() : null,
        syncErrorCode: syncRecord?.syncErrorCode ?? null,
      };
    });

    const items = store.listJobsForUser(requester.id).flatMap((record) => {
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
    for (const repo of snapshot.repositories) {
      const { connectionId, syncedHeadSha, artifactBranch } = repo;
      if (input.connectionId && input.connectionId !== connectionId) continue;
      if (!syncedHeadSha || repo.syncErrorCode || artifactBranch?.state !== 'ready' ||
          artifactBranch.lastFactoryCommitSha !== syncedHeadSha || artifactBranch.observedHeadSha !== syncedHeadSha) continue;
      // A reload loses the tab's payload, not the write blocking the repository.
      const pending = input.pendingCreates?.find((item) => item.connectionId === connectionId);
      const target = pending ? { jobId: slugifyJobName(pending.name), requestId: pending.requestId }
        : artifacts.unsettledJobDefinition(requester, connectionId);
      if (!target) continue;
      const { requestId, jobId } = target;
      if (!jobId) throw new ApiFailure('INVALID_REQUEST');
      try {
        const status = await crud.checkCreation(requester, connectionId, jobId, requestId, syncedHeadSha);
        if (pending) repo.creationCheck = { requestId, status };
        // A different definition can close the slug without settling our write.
        if ((!pending && status === 'unconfirmed') ||
            (status === 'closed' && artifacts.unsettledJobDefinition(requester, connectionId))) {
          repo.syncErrorCode = 'ARTIFACT_BRANCH_NEEDS_RECOVERY';
        }
      } catch (error) {
        if (!(error instanceof ApiFailure)) throw error;
        repo.syncErrorCode = error.code;
      }
    }
    return { ...snapshot, syncedCount };
  }

  const port: JobRoutesPort = {
    list,
    sync: syncJobs,
    create: crud.createJob,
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
    routesPort: port,
    desktop: createJobDesktopReads(db, now),
    tick: scheduler.tick,
    recoverInterrupted: scheduler.recoverInterrupted,
    close: scheduler.close,
  };
}
