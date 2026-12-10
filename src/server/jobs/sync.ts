import type { ArtifactBranchStatus } from '../../shared/artifacts.js';
import {
  classifyJobPath,
  JOB_RUN_YAML_MAX_BYTES,
  JOB_YAML_MAX_BYTES,
  parseJobRunYaml,
  parseJobVersionYaml,
  parseJobYaml,
  type JobRunYamlDocument,
  type JobVersionYamlDocument,
  type JobYamlDocument,
} from '../../shared/jobs-schema.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { ArtifactGitHubService } from '../repositories/artifact-github.js';
import type { JobStore } from './store.js';

export interface JobConnectionInfo {
  id: string;
  repoId: string;
  name: string;
  provider: 'github' | 'azure_devops';
  host: string;
}

export interface JobSyncDependencies {
  artifacts: Pick<ArtifactGitHubService, 'syncBranch' | 'listNamespaceTree' | 'readBlobBySha'>;
  store: Pick<
    JobStore,
    'getBranchSync' | 'setBranchSync' | 'listCachedBlobShas' | 'replaceConnectionProjection'
  >;
  listConnections(requester: Requester): readonly JobConnectionInfo[] | Promise<readonly JobConnectionInfo[]>;
  getConnection?(
    requester: Requester,
    connectionId: string,
  ): JobConnectionInfo | undefined | Promise<JobConnectionInfo | undefined>;
  now?: () => number;
}

export interface JobSyncConnectionResult {
  synced: boolean;
  branch: ArtifactBranchStatus | null;
}

export interface JobSyncService {
  syncConnection(
    requester: Requester,
    connectionId: string,
    options?: { force?: boolean },
  ): Promise<JobSyncConnectionResult>;
  syncAll(requester: Requester, options?: { force?: boolean }): Promise<{ syncedCount: number }>;
}

function branchSyncErrorCode(branch: ArtifactBranchStatus): string | null {
  if (branch.state === 'drifted') return branch.reasonCode ?? 'ARTIFACT_BRANCH_DRIFTED';
  if (branch.state === 'unavailable') return branch.reasonCode ?? 'CAPABILITY_UNAVAILABLE';
  if (branch.state === 'needs_recovery') return branch.reasonCode ?? 'ARTIFACT_BRANCH_NEEDS_RECOVERY';
  return null;
}

export function createJobSyncService(deps: JobSyncDependencies): JobSyncService {
  const { artifacts, store, listConnections } = deps;
  const now = deps.now ?? Date.now;

  async function resolveConnection(
    requester: Requester,
    connectionId: string,
  ): Promise<JobConnectionInfo | undefined> {
    if (deps.getConnection) {
      return deps.getConnection(requester, connectionId);
    }
    const connections = await listConnections(requester);
    return connections.find((item) => item.id === connectionId);
  }

  function recordSyncError(connectionId: string, userId: string, syncErrorCode: string | null): void {
    const existing = store.getBranchSync(connectionId);
    store.setBranchSync({
      connectionId,
      userId,
      syncedHeadSha: existing?.syncedHeadSha ?? null,
      lastSyncedAt: existing?.lastSyncedAt ?? null,
      syncErrorCode,
    });
  }

  async function syncConnection(
    requester: Requester,
    connectionId: string,
    options?: { force?: boolean },
  ): Promise<JobSyncConnectionResult> {
    const connection = await resolveConnection(requester, connectionId);
    if (!connection) {
      throw new ApiFailure('NOT_FOUND');
    }
    if (connection.provider !== 'github') {
      return { synced: false, branch: null };
    }

    let branch: ArtifactBranchStatus;
    try {
      branch = await artifacts.syncBranch(requester, connectionId);
    } catch (error) {
      recordSyncError(connectionId, requester.id, error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR');
      throw error;
    }

    if (branch.state !== 'ready' || branch.lastFactoryCommitSha === null) {
      recordSyncError(connectionId, requester.id, branchSyncErrorCode(branch));
      return { synced: false, branch };
    }

    const headSha = branch.lastFactoryCommitSha;
    const existingSync = store.getBranchSync(connectionId);
    if (
      !options?.force
      && existingSync !== undefined
      && existingSync.syncedHeadSha === headSha
      && existingSync.syncErrorCode === null
    ) {
      store.setBranchSync({
        connectionId,
        userId: requester.id,
        syncedHeadSha: headSha,
        lastSyncedAt: now(),
        syncErrorCode: null,
      });
      return { synced: false, branch };
    }

    try {
      const tree = await artifacts.listNamespaceTree(requester, connectionId, 'jobs', headSha);
      const cachedShas = store.listCachedBlobShas(connectionId);
      const keepPaths = new Set<string>();
      const jobs: { blobSha: string; doc: JobYamlDocument }[] = [];
      const versions: { blobSha: string; doc: JobVersionYamlDocument }[] = [];
      const runs: { blobSha: string; doc: JobRunYamlDocument }[] = [];

      for (const entry of tree.entries) {
        const classified = classifyJobPath(entry.path);
        if (!classified) continue;

        keepPaths.add(entry.path);
        if (cachedShas.get(entry.path) === entry.sha) {
          continue;
        }

        const maxBytes = classified.kind === 'run' ? JOB_RUN_YAML_MAX_BYTES : JOB_YAML_MAX_BYTES;
        if (entry.size > maxBytes) {
          throw new ApiFailure('JOB_INVALID_YAML');
        }

        const bytes = await artifacts.readBlobBySha(requester, connectionId, entry.sha, maxBytes);
        try {
          if (classified.kind === 'job') {
            const doc = parseJobYaml(bytes);
            if (doc.id !== classified.jobId) {
              throw new ApiFailure('JOB_INVALID_YAML');
            }
            jobs.push({ blobSha: entry.sha, doc });
          } else if (classified.kind === 'version') {
            const doc = parseJobVersionYaml(bytes);
            if (doc.jobId !== classified.jobId || doc.version !== classified.version) {
              throw new ApiFailure('JOB_INVALID_YAML');
            }
            versions.push({ blobSha: entry.sha, doc });
          } else {
            const doc = parseJobRunYaml(bytes);
            if (doc.jobId !== classified.jobId || doc.runKey !== classified.runKey) {
              throw new ApiFailure('JOB_INVALID_YAML');
            }
            runs.push({ blobSha: entry.sha, doc });
          }
        } catch (parseError) {
          if (parseError instanceof ApiFailure) throw parseError;
          throw new ApiFailure('JOB_INVALID_YAML');
        }
      }

      store.replaceConnectionProjection(connectionId, requester.id, tree.commitSha, {
        jobs,
        versions,
        runs,
        keepPaths,
        syncedAt: now(),
        syncErrorCode: null,
      });

      return { synced: true, branch };
    } catch (error) {
      recordSyncError(connectionId, requester.id, error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR');
      throw error;
    }
  }

  async function syncAll(
    requester: Requester,
    options?: { force?: boolean },
  ): Promise<{ syncedCount: number }> {
    const connections = await listConnections(requester);
    let syncedCount = 0;
    for (const connection of connections) {
      if (connection.provider !== 'github') continue;
      try {
        const result = await syncConnection(requester, connection.id, options);
        if (result.synced) syncedCount += 1;
      } catch {
        // Error code is already persisted in job_branch_sync; continue syncing remaining connections.
      }
    }
    return { syncedCount };
  }

  return {
    syncConnection,
    syncAll,
  };
}
