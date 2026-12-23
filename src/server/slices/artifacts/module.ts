import { createHash } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type {
  ArtifactBranchDriftResponse,
  ArtifactBranchStatus,
} from '../../../shared/slices/artifacts/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { FactoryInstanceStore } from '../settings/module.js';
import { validateAttachmentImage } from './attachments/image-validation.js';
import {
  validateIssueAttachments,
  type AttachmentPublicationInput,
} from './attachments/publication.js';
import {
  createArtifactAttachmentService,
  mediaUrl,
  type ArtifactMediaPort,
  type ArtifactAttachmentService,
  type ArtifactAttachmentServiceOptions,
} from './attachments/service.js';
import { createArtifactBranchStore } from './branch-store.js';
import {
  ARTIFACT_CANDIDATE_REF,
  GIT_SHA_40_PATTERN,
  VISUAL_EVIDENCE_DIGEST_HEX_LENGTH,
  VISUAL_EVIDENCE_EXTENSIONS,
} from './constants.js';
import { createArtifactEffectStore } from './effect-store.js';
import {
  ArtifactStaleHeadError,
  createArtifactGitHubService,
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
} from './github/service.js';
import { createMetadataStore } from './metadata-store.js';
import {
  createMetadataSyncService,
  onlyUnreadableWorkItems,
  type HydrateConnectionResult,
  type MetadataSyncOptions,
  type MetadataSyncService,
  type RecordCreatedWorkItemInput,
} from './metadata-sync/service.js';
import type { ArtifactRoutesPort } from './routes.js';
import {
  ArtifactRequestIdReuseError,
  AttachmentBatchEndedError,
  type ArtifactBranchRecord,
  type ArtifactBranchStore,
  type ArtifactEffect,
  type ArtifactEffectNamespace,
  type ArtifactEffectOperation,
  type ArtifactEffectState,
  type ArtifactEffectStore,
  type ArtifactEvidence,
  type ArtifactEvidenceKind,
  type ArtifactRepositoryAccess,
  type ArtifactVisualUploader,
  type ArtifactVisualUploadInput,
  type AttachmentBatch,
  type AttachmentBatchState,
  type DueOutboxGroup,
  type MetadataEntityKind,
  type MetadataOutboxItem,
  type MetadataStore,
  type NewArtifactEffect,
  type SyncedBlobRecord,
  type UpsertWorkItemMetadataInput,
  type WorkItemAttachmentMeta,
  type WorkItemDraftMeta,
  type WorkItemMetadataOrigin,
  type WorkItemMetadataRecord,
} from './types.js';

export {
  ARTIFACT_CANDIDATE_REF,
  ArtifactRequestIdReuseError,
  ArtifactStaleHeadError,
  AttachmentBatchEndedError,
  createArtifactAttachmentService,
  createArtifactBranchStore,
  createArtifactEffectStore,
  createArtifactGitHubService,
  createMetadataStore,
  createMetadataSyncService,
  isOwnerVerifiedCommit,
  onlyUnreadableWorkItems,
  validateAttachmentImage,
  validateIssueAttachments,
  type ArtifactAttachmentService,
  type ArtifactAttachmentServiceOptions,
  type ArtifactBranchRecord,
  type ArtifactMediaPort,
  type ArtifactBranchStore,
  type ArtifactEffect,
  type ArtifactEffectNamespace,
  type ArtifactEffectOperation,
  type ArtifactEffectState,
  type ArtifactEffectStore,
  type ArtifactEvidence,
  type ArtifactEvidenceKind,
  type ArtifactGitHubErrorCode,
  type ArtifactGitHubOptions,
  type ArtifactGitHubService,
  type ArtifactRepositoryAccess,
  type ArtifactTreeEntry,
  type ArtifactVisualUploader,
  type ArtifactVisualUploadInput,
  type AttachmentBatch,
  type AttachmentBatchState,
  type AttachmentPublicationInput,
  type CommitArtifactFile,
  type CommitArtifactsInput,
  type DriftDiffOptions,
  type DueOutboxGroup,
  type EnsureBranchOptions,
  type FastForwardDelta,
  type FileCommitProvenance,
  type FileCommitProvenanceReason,
  type HydrateConnectionResult,
  type InspectBranchDeltaResult,
  type MetadataEntityKind,
  type MetadataOutboxItem,
  type MetadataStore,
  type MetadataSyncOptions,
  type MetadataSyncService,
  type MetadataTreeEntry,
  type NewArtifactEffect,
  type PutArtifactInput,
  type PutMetadataBatchInput,
  type PutMetadataBatchResult,
  type PutMetadataFile,
  type RecordCreatedWorkItemInput,
  type RefHeadCheckResult,
  type SyncedBlobRecord,
  type UpsertWorkItemMetadataInput,
  type VerifiedCommitRecord,
  type WorkItemAttachmentMeta,
  type WorkItemDraftMeta,
  type WorkItemMetadataOrigin,
  type WorkItemMetadataRecord,
};

/**
 * Creates a deterministic visual-evidence uploader committing run screenshots under
 * `jobs/<runId>/visual-evidence/<sha256-32>.<ext>` on the repository's artifact branch.
 */
export function createArtifactVisualUploader(
  artifacts: Pick<ArtifactMediaPort, 'putArtifact'>,
): ArtifactVisualUploader {
  return {
    async upload({ requesterId, connectionId, runId, key, bytes, mimeType, displayName }) {
      const digestHex = createHash('sha256')
        .update(`${runId}\0${key}`)
        .digest('hex')
        .slice(0, VISUAL_EVIDENCE_DIGEST_HEX_LENGTH);
      const repositoryPath = `jobs/${runId}/visual-evidence/${digestHex}.${VISUAL_EVIDENCE_EXTENSIONS[mimeType]}`;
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
      if (!effect.commitSha || !GIT_SHA_40_PATTERN.test(effect.commitSha)) {
        throw new ApiFailure('PROVIDER_ERROR');
      }
      return { url: mediaUrl(effect, connection) };
    },
  };
}

/** Configuration dependencies required to construct {@link createArtifactsModule}. */
export interface ArtifactsModuleOptions {
  readonly mediaFor?: (owner: Requester, id: string) => ArtifactMediaPort | undefined;
  readonly db: SQLite.Database;
  readonly instance: FactoryInstanceStore;
  resolve: ArtifactGitHubOptions['resolve'];
  resolveConnection: MetadataSyncOptions['resolveConnection'];
  resolveOwnerAlias: ArtifactGitHubOptions['resolveOwnerAlias'];
  onFastForwardCommitted?: ArtifactGitHubOptions['onFastForwardCommitted'];
  onHydrateNeeded?: ((requester: Requester, connectionId: string, headSha: string) => void) | undefined;
  listWorkItemRuns?: MetadataSyncOptions['listWorkItemRuns'];
  runSerializer?: MetadataSyncOptions['runSerializer'];
  localCheckpointWriter?: MetadataSyncOptions['localCheckpointWriter'];
  onRunSnapshotSynced?: MetadataSyncOptions['onRunSnapshotSynced'];
  isRunPublished?: MetadataSyncOptions['isRunPublished'];
  newestOwnedRun?: MetadataSyncOptions['newestOwnedRun'];
  ownsRun?: MetadataSyncOptions['ownsRun'];
  runHydrator?: MetadataSyncOptions['runHydrator'];
  hasActivePortalSession?: MetadataSyncOptions['hasActivePortalSession'];
  wrapWork?: MetadataSyncOptions['wrapWork'];
  fetcher?: typeof fetch | undefined;
  now?: (() => number) | undefined;
}

/** Composed `artifacts` vertical slice module surface. */
export interface ArtifactsModule {
  readonly branches: ArtifactBranchStore;
  readonly effects: ArtifactEffectStore;
  readonly metadata: MetadataStore;
  readonly github: ArtifactGitHubService;
  readonly attachments: ArtifactAttachmentService;
  readonly metadataSync: MetadataSyncService;
  readonly visualUploader: ArtifactVisualUploader;
  readonly routesPort: ArtifactRoutesPort;
  readonly createArtifactVisualUploader: typeof createArtifactVisualUploader;
  withPendingMetadataCount(connectionId: string, status: ArtifactBranchStatus | null): ArtifactBranchStatus | null;
  getBranch(requester: Requester, connectionId: string): ArtifactBranchStatus | null;
  getDrift(
    requester: Requester,
    connectionId: string,
    query?: { offset?: number; limit?: number },
  ): Promise<ArtifactBranchDriftResponse>;
  initializeBranch(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
  recheckBranch(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
  acknowledgeDrift(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
}

/**
 * Constructs the `artifacts` domain module owning `artifact_branches`, `artifact_effects`,
 * `artifact_ownership_holds`, `attachment_batches`, `work_item_metadata`, `synced_artifact_blobs`, and `artifact_metadata_outbox`.
 */
export function createArtifactsModule(options: ArtifactsModuleOptions): ArtifactsModule {
  const { db, instance, now = Date.now } = options;
  const branches = createArtifactBranchStore(db, now);
  const effects = createArtifactEffectStore(db, now);
  const metadata = createMetadataStore(db, now);
  branches.recoverInterrupted();
  effects.recoverInterrupted();

  const github = createArtifactGitHubService({
    branches,
    effects,
    resolve: options.resolve,
    resolveOwnerAlias: options.resolveOwnerAlias,
    onFastForwardCommitted: options.onFastForwardCommitted,
    async recheckOwnership(requester, connectionId, headSha) {
      await metadataSync.hydrateConnection(requester, connectionId, headSha);
    },
    fetcher: options.fetcher,
    now,
  });

  const metadataSync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts: github,
    instance,
    resolveConnection: options.resolveConnection,
    resolveOwnerAlias: options.resolveOwnerAlias,
    listWorkItemRuns: options.listWorkItemRuns,
    runSerializer: options.runSerializer,
    localCheckpointWriter: options.localCheckpointWriter,
    onRunSnapshotSynced: options.onRunSnapshotSynced,
    isRunPublished: options.isRunPublished,
    newestOwnedRun: options.newestOwnedRun,
    ownsRun: options.ownsRun,
    runHydrator: options.runHydrator,
    hasActivePortalSession: options.hasActivePortalSession,
    wrapWork: options.wrapWork,
    now,
  });

  const media = (owner: Requester, id: string) => options.mediaFor?.(owner, id) ?? github;
  const storage: ArtifactMediaPort = {
    putArtifact: (owner, id, input) => media(owner, id).putArtifact(owner, id, input),
    readArtifactBlob: (owner, id, effect) => media(owner, id).readArtifactBlob(owner, id, effect),
    recheckEffect: (owner, id, key) => media(owner, id).recheckEffect(owner, id, key),
    abandonEffect: (owner, id, key) => media(owner, id).abandonEffect(owner, id, key),
    abandonAttachmentBatch: (owner, id, batch) => media(owner, id).abandonAttachmentBatch(owner, id, batch),
  };
  const attachments = createArtifactAttachmentService({ artifacts: storage, effects });
  const visualUploader = createArtifactVisualUploader(storage);

  function withPendingMetadataCount(
    connectionId: string,
    status: ArtifactBranchStatus | null,
  ): ArtifactBranchStatus | null {
    if (!status) return null;
    return { ...status, pendingMetadataCount: metadata.pendingCount(connectionId) };
  }

  function getBranch(requester: Requester, connectionId: string): ArtifactBranchStatus | null {
    if (!options.resolveConnection(connectionId, requester)) throw new ApiFailure('NOT_FOUND');
    return withPendingMetadataCount(connectionId, github.getBranchStatus(requester, connectionId));
  }

  async function initializeBranch(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus> {
    const status = await github.ensureBranch(requester, connectionId, { allowReinitAfterDelete: true });
    if (status.state === 'ready' && status.observedHeadSha) {
      options.onHydrateNeeded?.(requester, connectionId, status.observedHeadSha);
    }
    return withPendingMetadataCount(connectionId, status)!;
  }

  async function recheckBranch(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus> {
    const delta = await github.inspectBranchWithDelta(requester, connectionId);
    if (delta.status.state === 'ready' && delta.headSha) {
      const branch = branches.getForUser(connectionId, requester.id);
      if (delta.headChanged || branch?.lastHydratedCommitSha !== delta.headSha) {
        options.onHydrateNeeded?.(requester, connectionId, delta.headSha);
      }
    }
    return withPendingMetadataCount(connectionId, delta.status)!;
  }

  async function acknowledgeDrift(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus> {
    const status = await github.acknowledgeDrift(requester, connectionId);
    if (status.state === 'ready' && status.observedHeadSha) {
      options.onHydrateNeeded?.(requester, connectionId, status.observedHeadSha);
    }
    return withPendingMetadataCount(connectionId, status)!;
  }

  const routesPort: ArtifactRoutesPort = {
    getBranch,
    getDrift: github.getDriftDiff,
    initialize: initializeBranch,
    recheck: recheckBranch,
    acknowledgeDrift,
  };

  return {
    branches,
    effects,
    metadata,
    github,
    attachments,
    metadataSync,
    visualUploader,
    routesPort,
    createArtifactVisualUploader,
    withPendingMetadataCount,
    getBranch,
    getDrift: github.getDriftDiff,
    initializeBranch,
    recheckBranch,
    acknowledgeDrift,
  };
}
