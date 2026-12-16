import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { domainOperation, recordByocArtifactPublished } from '../../core/telemetry/domain.js';
import { logEvent } from '../../core/telemetry/logger.js';
import type { ArtifactBranchRecord, ArtifactBranchStore } from '../../repositories/artifact-branch-store.js';
import type { ArtifactGitHubService } from '../../repositories/artifact-github.js';
import type { ByocStore } from './store/store.js';
import type { RunnerRecord } from './types.js';

/** Narrow runner-store slice consumed by {@link createWorkerArtifactPublisher}. */
export type WorkerArtifactPublicationStore = Pick<
  ByocStore,
  | 'listAllRunnersForUser'
  | 'getPublishedRevision'
  | 'recordPublishedRevision'
  | 'saveArtifactSnapshot'
  | 'getArtifactSnapshot'
>;

/** Options for {@link createWorkerArtifactPublisher}. */
export interface WorkerArtifactPublisherOptions {
  store: WorkerArtifactPublicationStore;
  branches: Pick<ArtifactBranchStore, 'listForUser'>;
  artifacts: Pick<ArtifactGitHubService, 'putArtifact'>;
  now?: () => number;
  onError?: (message: string) => void;
}

/** Publisher recording non-secret `workers/<runnerId>/meta-<rev>.json` snapshots to ready artifact branches. */
export interface WorkerArtifactPublisher {
  captureSnapshot?(runner: RunnerRecord, gatewayId: string | null): Buffer;
  publishRunner(requester: Requester, runner: RunnerRecord, gatewayId: string | null): Promise<void>;
  publishPending(requester: Requester, gatewayId: string | null): Promise<void>;
}

/**
 * Serializes a strict allowlist of non-secret runner metadata fields for `workers/` artifact commits.
 * Never includes direct IPs, relay URLs, tokens, or vault secrets.
 */
export function buildWorkerArtifactSnapshotJson(runner: RunnerRecord, gatewayId: string | null): string {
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
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** Creates the `workers/` artifact-branch metadata publisher with durable snapshot capture and retry support. */
export function createWorkerArtifactPublisher(options: WorkerArtifactPublisherOptions): WorkerArtifactPublisher {
  const { store, branches, artifacts, onError } = options;

  function ensureSnapshotBytes(runner: RunnerRecord, gatewayId: string | null): Buffer {
    const existing = store.getArtifactSnapshot(runner.id, runner.metadataRevision);
    if (existing !== null) {
      return Buffer.from(existing, 'utf8');
    }
    const json = buildWorkerArtifactSnapshotJson(runner, gatewayId);
    const persisted = store.saveArtifactSnapshot(runner.id, runner.metadataRevision, json);
    return Buffer.from(persisted, 'utf8');
  }

  function readyBranchesFor(userId: string): ArtifactBranchRecord[] {
    return branches
      .listForUser(userId)
      .filter((branch) => branch.state === 'ready' && branch.branchName !== null);
  }

  async function publishRunnerToBranches(
    requester: Requester,
    runner: RunnerRecord,
    gatewayId: string | null,
    readyBranches: readonly ArtifactBranchRecord[],
  ): Promise<void> {
    const pendingBranches = readyBranches.filter(
      (branch) => store.getPublishedRevision(runner.id, branch.connectionId) < runner.metadataRevision,
    );
    if (pendingBranches.length === 0) return;

    const bytes = ensureSnapshotBytes(runner, gatewayId);
    const displayName = `meta-${runner.metadataRevision}.json`;
    const repositoryPath = `workers/${runner.id}/${displayName}`;
    const scopeId = `runner:${runner.id}`;
    const requestId = `runner-meta:${runner.id}:${runner.metadataRevision}`;
    const commitMessage = `chore(byoc): record runner metadata rev ${runner.metadataRevision}`;

    for (const branch of pendingBranches) {
      if (store.getPublishedRevision(runner.id, branch.connectionId) >= runner.metadataRevision) continue;
      try {
        await domainOperation('byoc.artifact.publish', {
          'connection.id': branch.connectionId,
          'runner.id': runner.id,
          'byoc.event': 'artifact_publish',
        }, async () => {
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
          store.recordPublishedRevision(runner.id, branch.connectionId, runner.metadataRevision);
        }, () => false, false);
        recordByocArtifactPublished('success');
      } catch (error) {
        recordByocArtifactPublished('failure');
        const code = error instanceof ApiFailure ? error.code : 'UNEXPECTED';
        logEvent('warn', 'BYOC_ARTIFACT_PUBLISH_FAILED', {
          'connection.id': branch.connectionId,
          'runner.id': runner.id,
          'byoc.event': 'artifact_publish',
          'error.code': code,
        });
        const prefix =
          code === 'ATTACHMENT_CONFLICT'
            ? 'Immutable runner metadata conflict'
            : 'Failed to publish runner metadata';
        onError?.(
          `${prefix} (connectionId=${branch.connectionId}, runnerId=${runner.id}, revision=${runner.metadataRevision}, code=${code})`,
        );
      }
    }
  }

  return {
    captureSnapshot(runner, gatewayId): Buffer {
      return ensureSnapshotBytes(runner, gatewayId);
    },

    async publishRunner(requester, runner, gatewayId): Promise<void> {
      ensureSnapshotBytes(runner, gatewayId);
      const readyBranches = readyBranchesFor(requester.id);
      if (readyBranches.length === 0) return;
      await publishRunnerToBranches(requester, runner, gatewayId, readyBranches);
    },

    async publishPending(requester, gatewayId): Promise<void> {
      const readyBranches = readyBranchesFor(requester.id);
      if (readyBranches.length === 0) return;
      const runners = store.listAllRunnersForUser(requester.id);
      for (const runner of runners) {
        await publishRunnerToBranches(requester, runner, gatewayId, readyBranches);
      }
    },
  };
}
