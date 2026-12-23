import type { AttachmentMimeType } from '../../../shared/slices/artifacts/attachments.js';
import type { WorkItemBranchMetadata } from '../../../shared/slices/artifacts/branch-metadata.js';
import type {
  ArtifactBranchReasonCode,
  ArtifactBranchState,
  ArtifactNamespace,
} from '../../../shared/slices/artifacts/manifest.js';
import type { IdentityProvider, RepoTarget } from '../identity/types.js';

/** Repository connection access context consumed by the `artifacts` slice without importing `repositories` internals. */
export interface ArtifactRepositoryAccess {
  id: string;
  repoId: string;
  generation: number;
  grantId: string;
  provider: IdentityProvider;
  repositoryId: string;
  scope: string;
  target: RepoTarget;
  subject?: string;
}

/** Persisted row in `artifact_branches` tracking per-connection artifact-branch state, head SHAs, and ETag. */
export type ArtifactBranchRecord = {
  connectionId: string;
  userId: string;
  host: string;
  ownerAlias: string | null;
  branchName: string | null;
  manifestVersion: number;
  state: ArtifactBranchState;
  reasonCode: ArtifactBranchReasonCode | null;
  rootCommitSha: string | null;
  lastFactoryCommitSha: string | null;
  lastHydratedCommitSha: string | null;
  observedHeadSha: string | null;
  etag: string | null;
  lastVerifiedAt: number | null;
  createdAt: number;
  updatedAt: number;
};

/** Persistence port owning the `artifact_branches` SQLite table. */
export interface ArtifactBranchStore {
  get(connectionId: string): ArtifactBranchRecord | undefined;
  getForUser(connectionId: string, userId: string): ArtifactBranchRecord | undefined;
  listForUser(userId: string): ArtifactBranchRecord[];
  ensureRecord(input: { connectionId: string; userId: string; host: string; ownerAlias: string }): ArtifactBranchRecord;
  markAliasUnavailable(input: { connectionId: string; userId: string; host: string }): ArtifactBranchRecord;
  markPending(connectionId: string): ArtifactBranchRecord | undefined;
  markProvisioning(connectionId: string): ArtifactBranchRecord | undefined;
  markReady(
    connectionId: string,
    patch: { rootCommitSha?: string | null; lastFactoryCommitSha: string; observedHeadSha: string; etag?: string | null },
  ): ArtifactBranchRecord | undefined;
  markUnavailable(connectionId: string, reasonCode: ArtifactBranchReasonCode): ArtifactBranchRecord | undefined;
  markNeedsRecovery(connectionId: string, reasonCode: ArtifactBranchReasonCode): ArtifactBranchRecord | undefined;
  markDrifted(
    connectionId: string,
    patch: { reasonCode: ArtifactBranchReasonCode; observedHeadSha: string | null; etag?: string | null; disputedRunPath?: string },
  ): ArtifactBranchRecord | undefined;
  advanceHead(
    connectionId: string,
    patch: { commitSha: string; etag?: string | null; manifestVersion?: number },
  ): ArtifactBranchRecord | undefined;
  advanceFactoryHead(
    connectionId: string,
    patch: { commitSha: string; etag?: string | null },
  ): ArtifactBranchRecord | undefined;
  recordVerification(
    connectionId: string,
    patch: { observedHeadSha: string; etag?: string | null },
  ): ArtifactBranchRecord | undefined;
  ownershipHolds(connectionId: string): ReadonlySet<string>;
  markHydrated(connectionId: string, commitSha: string, verifiedRuns?: ReadonlySet<string>): ArtifactBranchRecord | undefined;
  recoverInterrupted(): number;
}

/** Effect operation kinds recorded in `artifact_effects`. */
export type ArtifactEffectOperation = 'init_branch' | 'put_artifact';

/** Target namespace recorded in `artifact_effects`. */
export type ArtifactEffectNamespace = 'manifest' | ArtifactNamespace;

/** Lifecycle state of a reserved external GitHub artifact write in `artifact_effects`. */
export type ArtifactEffectState = 'reserved' | 'in_flight' | 'confirmed' | 'uncertain' | 'failed' | 'abandoned';

/** Observation evidence classification recorded against an `artifact_effects` row. */
export type ArtifactEvidenceKind = 'path_confirmed' | 'path_absent' | 'provider_unavailable';

/** Lifecycle state of a composer attachment batch in `attachment_batches`. */
export type AttachmentBatchState = 'active' | 'publishing' | 'published' | 'abandoned';

/** Raised when a caller reuses an idempotency `(scopeId, operation, requestId)` tuple with mismatched content/path. */
export class ArtifactRequestIdReuseError extends Error {
  readonly effectId: string;
  constructor(effectId: string) {
    super('Artifact request id was reused for different content or path.');
    this.name = 'ArtifactRequestIdReuseError';
    this.effectId = effectId;
  }
}

/** Raised when attempting to reserve a new attachment inside a batch that is already publishing, published, or abandoned. */
export class AttachmentBatchEndedError extends Error {
  readonly batchState: AttachmentBatchState;
  constructor(batchState: AttachmentBatchState) {
    super(`Attachment batch is no longer active (${batchState}).`);
    this.name = 'AttachmentBatchEndedError';
    this.batchState = batchState;
  }
}

/** Persisted row in `attachment_batches`. */
export type AttachmentBatch = {
  userId: string;
  connectionId: string;
  batchId: string;
  state: AttachmentBatchState;
  issueUrl: string | null;
  createdAt: number;
  updatedAt: number;
};

/** Provider verification evidence attached to an `ArtifactEffect`. */
export type ArtifactEvidence = {
  kind: ArtifactEvidenceKind;
  providerRef: string | null;
  path: string | null;
  blobSha: string | null;
  commitSha: string | null;
  observedAt: number;
};

/** Input required to reserve an idempotent `artifact_effects` row before external GitHub writes. */
export type NewArtifactEffect = {
  userId: string;
  connectionId: string;
  scopeId: string;
  namespace: ArtifactEffectNamespace;
  operation: ArtifactEffectOperation;
  requestId: string;
  branchName: string;
  repositoryPath?: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  contentDigest: string;
  host: string;
  referenceUrl?: string | null;
};

/** Persisted row in `artifact_effects`. */
export type ArtifactEffect = {
  id: string;
  userId: string;
  connectionId: string;
  scopeId: string;
  namespace: ArtifactEffectNamespace;
  operation: ArtifactEffectOperation;
  requestId: string;
  branchName: string;
  repositoryPath: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  contentDigest: string;
  host: string;
  referenceUrl: string | null;
  blobSha: string | null;
  commitSha: string | null;
  attempts: number;
  state: ArtifactEffectState;
  evidence: ArtifactEvidence | null;
  reservedAt: number;
  updatedAt: number;
};

/** Persistence port owning the `artifact_effects` and `attachment_batches` SQLite tables. */
export interface ArtifactEffectStore {
  reserve(input: NewArtifactEffect): ArtifactEffect;
  get(id: string): ArtifactEffect | undefined;
  findByKey(
    userId: string,
    connectionId: string,
    scopeId: string,
    operation: ArtifactEffectOperation,
    requestId: string,
  ): ArtifactEffect | undefined;
  listUnsettled(connectionId: string, operation?: ArtifactEffectOperation): ArtifactEffect[];
  findLatestReusableInit(userId: string, connectionId: string): ArtifactEffect | undefined;
  begin(id: string, providerRef?: string | null): ArtifactEffect | undefined;
  recordCandidate(id: string, blobSha: string, commitSha: string): ArtifactEffect | undefined;
  confirm(id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined;
  uncertain(id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined;
  fail(id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined;
  releaseForRetry(id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined;
  releaseAfterAbsence(id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined;
  abandon(id: string): number;
  confirmedCount(
    userId: string,
    connectionId: string,
    scopeId: string,
    namespace: ArtifactEffectNamespace,
  ): number;
  getAttachmentBatch(userId: string, connectionId: string, batchId: string): AttachmentBatch | undefined;
  isAttachmentBatchPublishable(userId: string, connectionId: string, batchId: string): boolean;
  beginAttachmentBatchPublish(userId: string, connectionId: string, batchId: string): boolean;
  revertAttachmentBatchPublish(userId: string, connectionId: string, batchId: string): void;
  completeAttachmentBatchPublish(userId: string, connectionId: string, batchId: string, issueUrl: string): void;
  abandonAttachmentBatch(userId: string, connectionId: string, batchId: string): void;
  recoverInterrupted(): number;
}

/** Entity discriminator for `artifact_metadata_outbox` entries. */
export type MetadataEntityKind = 'work_item' | 'run';

/** Provenance origin recorded in `work_item_metadata`. */
export type WorkItemMetadataOrigin = 'composer' | 'draft' | 'run_piece' | 'backfill';

/** Optional AI-drafting provenance metadata recorded on a work item. */
export type WorkItemDraftMeta = NonNullable<WorkItemBranchMetadata['draft']>;

/** Confirmed attachment reference stored on a `work_item_metadata` row. */
export type WorkItemAttachmentMeta = {
  repositoryPath: string;
  commitSha: string;
  mimeType: string;
  displayName: string;
};

/** Persisted row in `work_item_metadata`. */
export type WorkItemMetadataRecord = {
  connectionId: string;
  workItemKey: string;
  userId: string;
  repoId: string;
  createdInFactory: boolean;
  origin: WorkItemMetadataOrigin;
  issueUrl: string;
  title: string;
  createdByDeviceId: string | null;
  createdByDeviceName: string | null;
  draftMeta: WorkItemDraftMeta | null;
  attachments: WorkItemAttachmentMeta[];
  createdAt: number;
  updatedAt: number;
  remoteBlobSha: string | null;
};

/** Upsert payload accepted by {@link MetadataStore.upsertWorkItem}. */
export type UpsertWorkItemMetadataInput = {
  connectionId: string;
  workItemKey: string;
  userId: string;
  repoId: string;
  createdInFactory: boolean;
  origin: WorkItemMetadataOrigin;
  issueUrl: string;
  title: string;
  createdByDeviceId?: string | null;
  createdByDeviceName?: string | null;
  draftMeta?: WorkItemDraftMeta | null;
  attachments?: WorkItemAttachmentMeta[];
  createdAt?: number;
  updatedAt?: number;
  remoteBlobSha?: string | null;
};

/** Persisted row in `synced_artifact_blobs` tracking last-hydrated blob SHAs per path. */
export type SyncedBlobRecord = {
  connectionId: string;
  repositoryPath: string;
  blobSha: string;
  commitSha: string;
  syncedAt: number;
};

/** Pending entry in `artifact_metadata_outbox`. */
export type MetadataOutboxItem = {
  connectionId: string;
  entityKind: MetadataEntityKind;
  entityKey: string;
  userId: string;
  repositoryPath: string;
  targetVersion: number;
  attempts: number;
  lastErrorCode: string | null;
  nextAttemptAt: number;
  updatedAt: number;
};

/** Grouped due outbox entries ordered by connection for batched Git commits. */
export type DueOutboxGroup = {
  connectionId: string;
  userId: string;
  items: MetadataOutboxItem[];
};

/** Persistence port owning `work_item_metadata`, `synced_artifact_blobs`, and `artifact_metadata_outbox`. */
export interface MetadataStore {
  upsertWorkItem(input: UpsertWorkItemMetadataInput): WorkItemMetadataRecord;
  updateWorkItemRemoteBlobSha(
    connectionId: string,
    workItemKey: string,
    remoteBlobSha: string,
    maxUpdatedAt: number,
  ): boolean;
  getWorkItem(connectionId: string, workItemKey: string): WorkItemMetadataRecord | undefined;
  newestWorkItem(connectionId: string): WorkItemMetadataRecord | undefined;
  listWorkItemKeysCreatedInFactory(connectionId: string): Set<string>;
  listSyncedBlobs(connectionId: string): Map<string, SyncedBlobRecord>;
  recordSyncedBlobs(
    connectionId: string,
    commitSha: string,
    entries: Array<{ repositoryPath: string; blobSha: string }>,
  ): void;
  enqueueOutbox(input: {
    connectionId: string;
    userId: string;
    entityKind: MetadataEntityKind;
    entityKey: string;
    repositoryPath: string;
    targetVersion: number;
    readyAt?: number;
  }): void;
  listDueOutbox(limitConnections?: number): DueOutboxGroup[];
  completeOutbox(
    connectionId: string,
    published: Array<{ entityKind: MetadataEntityKind; entityKey: string; targetVersion: number }>,
  ): void;
  cancelOutbox(connectionId: string, entityKind: MetadataEntityKind, entityKey: string): void;
  deferOutbox(
    connectionId: string,
    keys: Array<{ entityKind: MetadataEntityKind; entityKey: string }>,
    errorCode: string,
    nextAttemptAt: number,
  ): void;
  pendingCount(connectionId: string): number;
}

/** Input accepted by {@link ArtifactVisualUploader.upload}. */
export interface ArtifactVisualUploadInput {
  requesterId: string;
  connectionId: string;
  runId: string;
  key: string;
  bytes: Buffer;
  mimeType: AttachmentMimeType;
  displayName: string;
}

/** Uploader publishing run visual-evidence screenshots to `jobs/<runId>/visual-evidence/` on the artifact branch. */
export interface ArtifactVisualUploader {
  upload(input: ArtifactVisualUploadInput): Promise<{ url: string }>;
}
