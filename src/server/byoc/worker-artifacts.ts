import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { ArtifactBranchStore } from '../repositories/artifact-branch-store.js';
import type { ArtifactGitHubService } from '../repositories/artifact-github.js';
import type { RunnerRecord } from './store.js';

export interface WorkerArtifactPublisherOptions {
  branches: Pick<ArtifactBranchStore, 'listForUser'>;
  artifacts: Pick<ArtifactGitHubService, 'putArtifact'>;
  now?: () => number;
  onError?: (message: string) => void;
}

export interface WorkerArtifactPublisher {
  publishRunner(requester: Requester, runner: RunnerRecord, gatewayId: string | null): Promise<void>;
}

export function createWorkerArtifactPublisher(options: WorkerArtifactPublisherOptions): WorkerArtifactPublisher {
  const { branches, artifacts, onError } = options;

  return {
    async publishRunner(requester, runner, gatewayId): Promise<void> {
      const readyBranches = branches
        .listForUser(requester.id)
        .filter((branch) => branch.state === 'ready' && branch.branchName !== null);
      if (readyBranches.length === 0) return;

      // Strict allowlist: never include direct IPs, relay URLs, tokens, or secrets in workers/ commits.
      const payload = {
        schemaVersion: 1,
        revision: runner.metadataRevision,
        runnerId: runner.id,
        name: runner.name,
        publicKey: runner.publicKey,
        gatewayId,
        platform: runner.platform,
        arch: runner.arch,
        version: runner.version,
        state: runner.state,
        pairedAt: new Date(runner.createdAt).toISOString(),
        updatedAt: new Date(runner.updatedAt).toISOString(),
      };
      const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      const displayName = `meta-${runner.metadataRevision}.json`;
      const repositoryPath = `workers/${runner.id}/${displayName}`;
      const scopeId = `runner:${runner.id}`;
      const requestId = `runner-meta:${runner.id}:${runner.metadataRevision}`;
      const commitMessage = `chore(byoc): record runner metadata rev ${runner.metadataRevision}`;

      for (const branch of readyBranches) {
        try {
          await artifacts.putArtifact(requester, branch.connectionId, {
            scopeId,
            namespace: 'workers',
            requestId,
            repositoryPath,
            displayName,
            mimeType: 'application/json',
            bytes,
            commitMessage,
          });
        } catch (error) {
          const code = error instanceof ApiFailure ? error.code : 'UNEXPECTED';
          onError?.(
            `Failed to publish runner metadata (connectionId=${branch.connectionId}, runnerId=${runner.id}, revision=${runner.metadataRevision}, code=${code})`,
          );
        }
      }
    },
  };
}
