import type { Requester } from '../../../../shared/core/types.js';
import { ATTACHMENT_MAX_BYTES } from '../../../../shared/slices/artifacts/attachments.js';
import { artifactNamespaces } from '../../../../shared/slices/artifacts/manifest.js';
import type { ArtifactBranchStatus } from '../../../../shared/slices/artifacts/schemas.js';
import { classifyJobPath } from '../../../../shared/slices/jobs/yaml-schema.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { unhydratedDriftHead } from '../branch-store.js';
import { ARTIFACT_CANDIDATE_REF, MAX_EFFECT_ATTEMPTS } from '../constants.js';
import {
  createGitHubAccessCoordinator,
  toBranchStatus,
} from './access-coordinator.js';
import { createArtifactBranchLifecycle } from './branch-lifecycle.js';
import { createArtifactCommitWriter } from './commit-writer.js';
import { INSPECT_MAX_BYTES, MANIFEST_MAX_BYTES } from './constants.js';
import { createArtifactDriftInspector } from './drift-inspector.js';
import { createArtifactEffectReconciler } from './effect-reconciler.js';
import {
  asObject,
  isSha40,
  normalizeEtag,
  ProviderFailure,
  providerFailure,
  responseLimit,
  ResponseTooLargeError,
} from './git-data-client.js';
import {
  decodeVerifiedBlob,
  isFormatOutdatedAt,
  listMetadataTreeAt,
  listNamespaceTreeAt,
} from './manifest-ops.js';
import { createMetadataBatchWriter } from './metadata-batch-writer.js';
import {
  inspectFileCommitProvenance,
  isOwnerVerifiedCommit,
} from './provenance.js';
import {
  ArtifactStaleHeadError,
  type ArtifactGitHubErrorCode,
  type ArtifactGitHubOptions,
  type ArtifactGitHubService,
  type ArtifactTreeEntry,
  type CommitArtifactFile,
  type CommitArtifactsInput,
  type DriftDiffOptions,
  type EnsureBranchOptions,
  type FastForwardDelta,
  type FileCommitProvenance,
  type FileCommitProvenanceReason,
  type InspectBranchDeltaResult,
  type MetadataTreeEntry,
  type PutArtifactInput,
  type PutMetadataBatchInput,
  type PutMetadataBatchResult,
  type PutMetadataFile,
  type RefHeadCheckResult,
  type VerifiedCommitRecord,
} from './types.js';

export {
  ArtifactStaleHeadError,
  isOwnerVerifiedCommit,
  type ArtifactGitHubErrorCode,
  type ArtifactGitHubOptions,
  type ArtifactGitHubService,
  type ArtifactTreeEntry,
  type CommitArtifactFile,
  type CommitArtifactsInput,
  type DriftDiffOptions,
  type EnsureBranchOptions,
  type FastForwardDelta,
  type FileCommitProvenance,
  type FileCommitProvenanceReason,
  type InspectBranchDeltaResult,
  type MetadataTreeEntry,
  type PutArtifactInput,
  type PutMetadataBatchInput,
  type PutMetadataBatchResult,
  type PutMetadataFile,
  type RefHeadCheckResult,
  type VerifiedCommitRecord,
};

/**
 * Constructs `ArtifactGitHubService` by composing the Git Data client, manifest/tree validators,
 * provenance & fast-forward verifier, effect reconciler, branch lifecycle, drift inspector, and CAS commit writers.
 */
export function createArtifactGitHubService({
  branches,
  effects,
  resolve,
  resolveOwnerAlias,
  onFastForwardCommitted,
  recheckOwnership,
  fetcher = fetch,
  now = Date.now,
}: ArtifactGitHubOptions): ArtifactGitHubService {
  const access = createGitHubAccessCoordinator({ resolve, fetcher, now });
  const reconciler = createArtifactEffectReconciler({ branches, effects, access, now });
  const lifecycle = createArtifactBranchLifecycle({
    branches,
    effects,
    access,
    reconciler,
    resolveOwnerAlias,
    now,
  });
  const driftInspector = createArtifactDriftInspector({ branches, access, reconciler });
  const commitWriter = createArtifactCommitWriter({
    branches,
    effects,
    access,
    reconciler,
    lifecycle,
    onFastForwardCommitted,
  });
  const metadataBatchWriter = createMetadataBatchWriter({
    branches,
    access,
    reconciler,
    lifecycle,
  });

  // Before v55 only the disputed head was recorded. Discover its paths before a fast-forward can replace it.
  async function recoverOwnershipHolds(requester: Requester, connectionId: string) {
    if (!recheckOwnership) return;
    const head = unhydratedDriftHead(branches.getForUser(connectionId, requester.id));
    if (!head || branches.ownershipHolds(connectionId).size) return;
    await recheckOwnership(requester, connectionId, head);
    const current = branches.getForUser(connectionId, requester.id);
    if (current?.lastFactoryCommitSha !== head) throw new ApiFailure('RUN_STATE_CHANGED');
    if (current.lastHydratedCommitSha !== head && !branches.ownershipHolds(connectionId).size) {
      throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    }
  }

  // Hydration reads Git through the same repository lock. Wait for inspection to release it first.
  async function verifyHolds(requester: Requester, connectionId: string, status: ArtifactBranchStatus) {
    const head = status.lastFactoryCommitSha;
    if (!recheckOwnership || status.state !== 'drifted' || status.reasonCode !== 'EXTERNAL_COMMITS_DETECTED' ||
      !head || head !== status.observedHeadSha || !branches.ownershipHolds(connectionId).size) return status;
    await recheckOwnership(requester, connectionId, head);
    const current = branches.getForUser(connectionId, requester.id);
    if (current?.lastFactoryCommitSha !== head) throw new ApiFailure('RUN_STATE_CHANGED');
    return toBranchStatus(current);
  }

  async function inspectBranchWithDelta(requester: Requester, connectionId: string) {
    await recoverOwnershipHolds(requester, connectionId);
    const delta = await access.withLockedAccess(requester, connectionId, (resolved) =>
      lifecycle.inspectBranchWithDeltaLocked(requester, resolved));
    return { ...delta, status: await verifyHolds(requester, connectionId, delta.status) };
  }

  async function inspectBranch(requester: Requester, connectionId: string) {
    return (await inspectBranchWithDelta(requester, connectionId)).status;
  }

  return {
    getBranchStatus(requester, connectionId) {
      const record = branches.getForUser(connectionId, requester.id);
      return record ? toBranchStatus(record) : null;
    },

    async ensureBranch(requester, connectionId, options) {
      return access.withLockedAccess(requester, connectionId, (resolved) =>
        lifecycle.ensureBranchLocked(requester, resolved, options));
    },

    inspectBranch,
    inspectBranchWithDelta,
    syncBranch: inspectBranch,

    hasArtifactWrite(requester, connectionId, scopeId, requestId) {
      return effects.findByKey(requester.id, connectionId, scopeId, 'put_artifact', requestId) !== undefined;
    },

    unsettledJobDefinition(requester, connectionId) {
      for (const effect of effects.listUnsettled(connectionId, 'put_artifact')) {
        if (effect.userId !== requester.id || effect.namespace !== 'jobs' || effect.state !== 'uncertain') continue;
        const path = classifyJobPath(effect.repositoryPath);
        if (path?.kind === 'job' && path.jobId === effect.scopeId) {
          return { jobId: path.jobId, requestId: effect.requestId };
        }
      }
      return undefined;
    },

    async checkJobCreation(requester, connectionId, jobId, requestId, headSha) {
      return access.withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        const branch = branches.getForUser(connectionId, requester.id);
        if (branch?.state !== 'ready' || !branch.branchName ||
            branch.lastFactoryCommitSha !== headSha || branch.observedHeadSha !== headSha) return 'unconfirmed';
        const effect = effects.findByKey(requester.id, connectionId, jobId, 'put_artifact', requestId);
        if (effects.listUnsettled(connectionId).some((other) => other.id !== effect?.id)) return 'unconfirmed';
        const prefix = `jobs/${jobId}/`;
        if (effect && (effect.namespace !== 'jobs' || effect.repositoryPath !== `${prefix}job.yaml` ||
            effect.branchName !== branch.branchName || effect.host !== connection.target.host ||
            effect.state === 'in_flight' || effect.state === 'confirmed' ||
            effect.evidence?.providerRef === ARTIFACT_CANDIDATE_REF)) return 'unconfirmed';
        if (effect?.state === 'abandoned') return 'closed';

        // A list miss is not proof of absence. Check the whole job (including immutable v1
        // and tombstones) at the verified head. The eventual write still uses Git CAS.
        const api = access.client(connection, token, requester, connectionId, responseLimit(INSPECT_MAX_BYTES), undefined, subject);
        try {
          const { pushAllowed } = await api.verifyRepository();
          if (pushAllowed !== true) throw new ApiFailure(pushAllowed === false ? 'ACCESS_DENIED' : 'ACCESS_UNVERIFIED');
          const remote = await api.ref(branch.branchName);
          if (!remote || remote === 'not_modified' || remote.sha !== headSha) return 'unconfirmed';
          const tree = await listNamespaceTreeAt(api, headSha, 'jobs');
          if (tree.some((entry) => entry.path.startsWith(prefix))) return 'unconfirmed';
        } catch (error) {
          throw providerFailure(error, effect?.id);
        }
        if (!effect) return 'missing';
        if (effect.state === 'reserved') return 'reserved';
        if (effect.attempts >= MAX_EFFECT_ATTEMPTS) {
          effects.abandon(effect.id);
          return 'closed';
        }
        const released = effects.releaseAfterAbsence(effect.id, {
          ...reconciler.evidence(effect.repositoryPath, branch.branchName, 'path_absent'),
          providerRef: `${branch.branchName}@${headSha}`,
        });
        return released ? 'reserved' : 'unconfirmed';
      });
    },

    getDriftDiff: driftInspector.getDriftDiff,
    async acknowledgeDrift(requester, connectionId) {
      await recoverOwnershipHolds(requester, connectionId);
      return verifyHolds(requester, connectionId, await driftInspector.acknowledgeDrift(requester, connectionId));
    },
    putArtifact: commitWriter.putArtifact,
    commitArtifacts: commitWriter.commitArtifacts,
    putMetadataBatch: metadataBatchWriter.putMetadataBatch,

    async listNamespaceTree(requester, connectionId, namespace, commitSha) {
      if (!artifactNamespaces.includes(namespace)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      if (commitSha !== undefined && !isSha40(commitSha)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      return access.withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        let targetSha = commitSha;
        if (targetSha === undefined) {
          const branch = branches.getForUser(connectionId, requester.id);
          if (!branch || !branch.lastFactoryCommitSha) {
            throw new ApiFailure('NOT_FOUND');
          }
          targetSha = branch.lastFactoryCommitSha;
        }
        const api = access.client(
          connection,
          token,
          requester,
          connectionId,
          responseLimit(INSPECT_MAX_BYTES),
          undefined,
          subject,
        );
        try {
          await api.verifyRepository();
          const entries = await listNamespaceTreeAt(api, targetSha, namespace);
          return { commitSha: targetSha, entries };
        } catch (error) {
          throw providerFailure(error);
        }
      });
    },

    async listMetadataTree(requester, connectionId, commitSha) {
      if (!isSha40(commitSha)) throw new ApiFailure('INVALID_REQUEST');
      return access.withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        const api = access.client(
          connection,
          token,
          requester,
          connectionId,
          responseLimit(INSPECT_MAX_BYTES),
          undefined,
          subject,
        );
        try {
          await api.verifyRepository();
          return await listMetadataTreeAt(api, commitSha);
        } catch (error) {
          throw providerFailure(error);
        }
      });
    },

    async readBlobBySha(requester, connectionId, blobSha, maxBytes) {
      if (!isSha40(blobSha) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > ATTACHMENT_MAX_BYTES) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      return access.withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        const limit = responseLimit(maxBytes);
        const api = access.client(connection, token, requester, connectionId, limit, limit, subject);
        try {
          await api.verifyRepository();
          let data: Record<string, unknown>;
          try {
            data = asObject(await api.request(`/git/blobs/${blobSha}`));
          } catch (error) {
            if (error instanceof ResponseTooLargeError) return null;
            if (error instanceof ProviderFailure && error.status === 404) return null;
            throw error;
          }
          if (typeof data['size'] === 'number' && data['size'] > maxBytes) return null;
          return decodeVerifiedBlob(data, blobSha, maxBytes);
        } catch (error) {
          throw providerFailure(error);
        }
      });
    },

    async checkRefHead(requester, connectionId) {
      return access.withLockedAccess(requester, connectionId, async (resolved) => {
        if (resolved.kind !== 'github') return { status: 'unavailable' };
        const record = branches.getForUser(connectionId, requester.id);
        if (!record || record.state !== 'ready' || !record.branchName || !record.lastFactoryCommitSha) {
          return { status: 'unavailable' };
        }
        const api = access.client(
          resolved.connection,
          resolved.token,
          requester,
          connectionId,
          responseLimit(MANIFEST_MAX_BYTES),
          undefined,
          resolved.subject,
        );
        try {
          const refCheck = await api.ref(record.branchName, record.etag);
          if (refCheck === 'not_modified') {
            branches.recordVerification(connectionId, {
              observedHeadSha: record.observedHeadSha ?? record.lastFactoryCommitSha,
              etag: record.etag,
            });
            return { status: 'not_modified' };
          }
          if (refCheck === null) return { status: 'missing' };
          const normEtag = normalizeEtag(refCheck.etag);
          if (refCheck.sha === record.lastFactoryCommitSha) {
            branches.recordVerification(connectionId, {
              observedHeadSha: refCheck.sha,
              etag: normEtag,
            });
            return { status: 'not_modified' };
          }
          return { status: 'moved', headSha: refCheck.sha, etag: normEtag };
        } catch {
          return { status: 'unavailable' };
        }
      });
    },

    async isFormatOutdated(requester, connectionId, headSha) {
      return access.withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        const ownerAlias = branches.getForUser(connectionId, requester.id)?.ownerAlias;
        if (!ownerAlias) return false;
        const api = access.client(
          connection,
          token,
          requester,
          connectionId,
          responseLimit(INSPECT_MAX_BYTES),
          undefined,
          subject,
        );
        try {
          await api.verifyRepository();
          return await isFormatOutdatedAt(api, headSha, { ownerAlias, repositoryId: connection.repositoryId });
        } catch (error) {
          throw providerFailure(error);
        }
      });
    },

    async inspectFileCommitProvenance(requester, connectionId, repositoryPath, ownerGithubId, atCommitSha) {
      return inspectFileCommitProvenance(
        { branches, access },
        requester,
        connectionId,
        repositoryPath,
        ownerGithubId,
        atCommitSha,
      );
    },

    readArtifactBlob: reconciler.readArtifactBlob,
    recheckEffect: reconciler.recheckEffect,
    abandonEffect: reconciler.abandonEffect,
    abandonAttachmentBatch: reconciler.abandonAttachmentBatch,
  };
}
