import type { Requester } from '../../../../shared/core/types.js';
import type {
  ArtifactManifest,
  ArtifactNamespace,
} from '../../../../shared/slices/artifacts/manifest.js';
import type {
  ArtifactBranchDriftResponse,
  ArtifactBranchStatus,
} from '../../../../shared/slices/artifacts/schemas.js';
import type { RepositoryAccess } from '../../repositories/types.js';
import type {
  ArtifactBranchRecord,
  ArtifactBranchStore,
  ArtifactEffect,
  ArtifactEffectStore,
} from '../types.js';

/** Effect-scoped `ApiFailure` problem codes emitted by `ArtifactGitHubService`. */
export type ArtifactGitHubErrorCode =
  | 'ATTACHMENT_UNCERTAIN'
  | 'ATTACHMENT_RETRYABLE'
  | 'ATTACHMENT_CONFLICT'
  | 'ATTACHMENT_ABANDONED';

/**
 * Raised by `commitArtifacts` when the artifact branch head advances via valid fast-forward commits
 * beyond the caller's `expectedBaseSha`, allowing callers (such as `jobs`) to re-read and retry cleanly.
 */
export class ArtifactStaleHeadError extends Error {
  readonly connectionId: string;
  readonly expectedHeadSha: string;
  readonly currentHeadSha: string;
  readonly effectId?: string;
  constructor(connectionId: string, expectedHeadSha: string, currentHeadSha: string, effectId?: string) {
    super('Artifact branch head advanced with owner-verified commits before write.');
    this.name = 'ArtifactStaleHeadError';
    this.connectionId = connectionId;
    this.expectedHeadSha = expectedHeadSha;
    this.currentHeadSha = currentHeadSha;
    if (effectId !== undefined) this.effectId = effectId;
  }
}

/** Blob entry returned by `listNamespaceTree`. */
export interface ArtifactTreeEntry {
  path: string;
  sha: string;
  size: number;
}

/** Single file staged inside a multi-file `commitArtifacts` write. */
export interface CommitArtifactFile {
  repositoryPath: string;
  displayName: string;
  mimeType: string;
  bytes: Buffer;
}

/** Input payload for `ArtifactGitHubService.commitArtifacts`. */
export interface CommitArtifactsInput {
  scopeId: string;
  namespace: ArtifactNamespace;
  requestId: string;
  primaryPath: string;
  files: readonly CommitArtifactFile[];
  commitMessage: string;
  expectedBaseSha?: string | null;
}

/** Construction options for `createArtifactGitHubService`. */
export interface ArtifactGitHubOptions {
  branches: ArtifactBranchStore;
  effects: ArtifactEffectStore;
  resolve(
    requester: Requester,
    connectionId: string,
  ): Promise<{ connection: RepositoryAccess; token: string; subject: string }>;
  resolveOwnerAlias(requester: Requester): Promise<{ ownerAlias: string }>;
  onFastForwardCommitted?: ((requester: Requester, connectionId: string, headSha: string) => void) | undefined;
  recheckOwnership?: (requester: Requester, connectionId: string, headSha: string) => Promise<void>;
  fetcher?: typeof fetch | undefined;
  now?: (() => number) | undefined;
}

/** Options controlling idempotency and post-delete re-initialization in `ensureBranch`. */
export interface EnsureBranchOptions {
  requestId?: string;
  allowReinitAfterDelete?: boolean;
}

/** Pagination options for `getDriftDiff`. */
export interface DriftDiffOptions {
  offset?: number;
  limit?: number;
}

/** Minimal GitHub commit provenance shape inspected by `isOwnerVerifiedCommit`. */
export interface VerifiedCommitRecord {
  parents: readonly unknown[];
  verification?: { verified?: boolean } | null;
  author?: { id?: string | number | null } | null;
  committer?: { id?: string | number | null; login?: string | null } | null;
}

/** Input payload for single-file `ArtifactGitHubService.putArtifact` writes. */
export interface PutArtifactInput {
  scopeId: string;
  namespace: ArtifactNamespace;
  requestId: string;
  repositoryPath: string;
  displayName: string;
  mimeType: string;
  bytes: Buffer;
  commitMessage: string;
  enforceAttachmentBatchLimit?: boolean;
}

/** Fast-forward delta reported to `PutMetadataBatchInput.onFastForward` on CAS conflict recovery. */
export interface FastForwardDelta {
  previousHeadSha: string;
  newHeadSha: string;
  etag: string | null;
  changedPaths: string[];
  manifestVersion: number;
}

/** Single UTF-8 JSON file staged in `putMetadataBatch`. */
export interface PutMetadataFile {
  repositoryPath: string;
  bytes: Buffer;
  /**
   * The blob last recorded for this path, set only when this record's version is already published. It usually holds that
   * version, but hydration also records snapshots it ignored or that were edited elsewhere. While the branch still has it,
   * the file counts as unchanged.
   */
  publishedBlobSha?: string;
}

/** Input payload for batched metadata commits via `putMetadataBatch`. */
export interface PutMetadataBatchInput {
  files: PutMetadataFile[];
  commitMessage: string;
  expectedHeadSha?: string;
  upgradeManifestIfV1?: boolean;
  onFastForward?: (delta: FastForwardDelta) => Promise<PutMetadataFile[] | null>;
}

/** Commit SHA, optional ETag, and blob SHAs returned by `putMetadataBatch`. */
export interface PutMetadataBatchResult {
  commitSha: string;
  headEtag: string | null;
  blobs: Array<{ repositoryPath: string; blobSha: string }>;
}

/** Blob entry in `work-items/` or `runs/` returned by `listMetadataTree`. */
export interface MetadataTreeEntry {
  repositoryPath: string;
  blobSha: string;
  size: number;
}

/** Outcome of conditional ETag head checks in `checkRefHead`. */
type RefHeadCheckResult =
  | { status: 'not_modified' }
  | { status: 'moved'; headSha: string; etag: string | null }
  | { status: 'missing' }
  | { status: 'unavailable' };

/** Classification reason returned by `inspectFileCommitProvenance`. */
export type FileCommitProvenanceReason =
  | 'verified_owner'
  | 'unsigned_commit'
  | 'different_author'
  | 'not_found'
  | 'provider_error';

/** Latest commit signature and author provenance for a single artifact-branch file. */
export interface FileCommitProvenance {
  verified: boolean;
  reason: FileCommitProvenanceReason;
  commitSha: string | null;
  authorLogin: string | null;
}

/** Detailed inspection result returned by `inspectBranchWithDelta`. */
export interface InspectBranchDeltaResult {
  status: ArtifactBranchStatus;
  headChanged: boolean;
  fastForwarded: boolean;
  headSha: string | null;
}

/** GitHub Git Data & GraphQL service managing orphan artifact branches, effects, drift, and metadata commits. */
export interface ArtifactGitHubService {
  getBranchStatus(requester: Requester, connectionId: string): ArtifactBranchStatus | null;
  ensureBranch(requester: Requester, connectionId: string, options?: EnsureBranchOptions): Promise<ArtifactBranchStatus>;
  inspectBranch(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
  inspectBranchWithDelta(requester: Requester, connectionId: string): Promise<InspectBranchDeltaResult>;
  syncBranch(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
  hasArtifactWrite(requester: Requester, connectionId: string, scopeId: string, requestId: string): boolean;
  unsettledJobDefinition(requester: Requester, connectionId: string): { jobId: string; requestId: string } | undefined;
  checkJobCreation(requester: Requester, connectionId: string, jobId: string, requestId: string, headSha: string):
    Promise<'missing' | 'reserved' | 'unconfirmed' | 'closed'>;
  getDriftDiff(requester: Requester, connectionId: string, options?: DriftDiffOptions): Promise<ArtifactBranchDriftResponse>;
  acknowledgeDrift(requester: Requester, connectionId: string, reviewedHead?: string): Promise<ArtifactBranchStatus>;
  putArtifact(requester: Requester, connectionId: string, input: PutArtifactInput):
    Promise<{ effect: ArtifactEffect; branch: ArtifactBranchRecord; connection: RepositoryAccess }>;
  commitArtifacts(requester: Requester, connectionId: string, input: CommitArtifactsInput):
    Promise<{
      effect: ArtifactEffect;
      branch: ArtifactBranchRecord;
      connection: RepositoryAccess;
      commitSha: string;
      fileShas: Record<string, string>;
    }>;
  putMetadataBatch(requester: Requester, connectionId: string, input: PutMetadataBatchInput):
    Promise<PutMetadataBatchResult>;
  listNamespaceTree(
    requester: Requester,
    connectionId: string,
    namespace: ArtifactNamespace,
    commitSha?: string,
  ): Promise<{ commitSha: string; entries: ArtifactTreeEntry[] }>;
  listMetadataTree(requester: Requester, connectionId: string, commitSha: string): Promise<MetadataTreeEntry[]>;
  readBlobBySha(requester: Requester, connectionId: string, blobSha: string, maxBytes: number): Promise<Buffer | null>;
  checkRefHead(requester: Requester, connectionId: string): Promise<RefHeadCheckResult>;
  /** Whether the branch at `headSha` still has a v1 manifest or a run schema from an earlier release. */
  isFormatOutdated(requester: Requester, connectionId: string, headSha: string): Promise<boolean>;
  inspectFileCommitProvenance(
    requester: Requester,
    connectionId: string,
    repositoryPath: string,
    ownerGithubId: string,
    atCommitSha?: string,
  ): Promise<FileCommitProvenance>;
  readArtifactBlob(requester: Requester, connectionId: string, effect: ArtifactEffect): Promise<Buffer>;
  recheckEffect(requester: Requester, connectionId: string, effectId: string):
    Promise<{ effect: ArtifactEffect; connection: RepositoryAccess }>;
  abandonEffect(requester: Requester, connectionId: string, effectId: string): Promise<void>;
  abandonAttachmentBatch(requester: Requester, connectionId: string, batchId: string): Promise<void>;
}

/** Verified GitHub connection access bundle resolved inside `withGitHubAccess`. */
export interface ResolvedGitHubAccess {
  connection: RepositoryAccess;
  token: string;
  subject: string;
}

/** Discriminated connection access result distinguishing GitHub from unsupported platforms (`azure_devops`). */
export type ResolvedAccess =
  | ({ kind: 'github' } & ResolvedGitHubAccess)
  | { kind: 'unsupported'; connection: RepositoryAccess };

/** Repository push/branch metadata returned by `verifyRepository`. */
export interface VerifiedRepoInfo {
  pushAllowed: boolean | undefined;
  defaultBranch: string | null;
  nodeId: string | null;
}

/** Normalized commit provenance parsed from GitHub REST `/commits` and `/compare` payloads. */
export interface ParsedCommitProvenance {
  sha: string;
  parents: string[];
  author: { id: string } | null;
  committer: { id: string | null; login: string | null } | null;
  verification: { verified: boolean };
}

/** Internal Git Data and GraphQL transport client bound to a single repository connection. */
export interface GitDataApiClient {
  request(
    path: string,
    method?: 'GET' | 'POST' | 'PATCH',
    body?: unknown,
    accept?: string,
  ): Promise<unknown>;
  requestWithMeta(
    path: string,
    method?: 'GET' | 'POST' | 'PATCH',
    options?: { body?: unknown; accept?: string; ifNoneMatch?: string },
  ): Promise<{ status: number; data: unknown; etag: string | null }>;
  verifyRepository(): Promise<VerifiedRepoInfo>;
  ref(branch: string, ifNoneMatch?: string | null): Promise<{ sha: string; etag: string | null } | 'not_modified' | null>;
  pathBlob(repositoryPath: string, commit: string): Promise<{ kind: 'file'; sha: string } | { kind: 'other' } | null>;
  commit(commitSha: string): Promise<{ sha: string; treeSha: string; parents: string[] }>;
  repoCommit(commitSha: string): Promise<ParsedCommitProvenance | null>;
  tree(
    treeOrCommitSha: string,
    recursive?: boolean,
  ): Promise<{ truncated: boolean; entries: Array<{ path: string; type: string; sha: string; size: number }> }>;
  compare(
    baseRef: string,
    headRef: string,
  ): Promise<{
    status: string;
    baseCommitSha: string | null;
    aheadBy: number;
    totalCommits: number;
    commits: Array<ParsedCommitProvenance | null>;
    files: unknown[];
  } | null>;
  listFileCommits(branch: string, repositoryPath: string): Promise<unknown[] | null>;
  hasCommonAncestor(baseRef: string, headSha: string): Promise<boolean>;
  createCommitOnBranch(params: {
    branch: string;
    expectedHeadOid: string;
    message: string;
    additions?: ReadonlyArray<{ path: string; contentsBase64: string }>;
    deletions?: ReadonlyArray<{ path: string }>;
  }): Promise<{ commitSha: string }>;
}

/** Verified `manifest.json` blob and parsed manifest returned by `readManifestAt`. */
export interface VerifiedManifest {
  blobSha: string;
  digest: string;
  manifest: ArtifactManifest;
}

/** Outcome of evaluating an existing remote artifact branch for initial adoption. */
export type AdoptionEvaluation =
  | { outcome: 'ready'; verified: VerifiedManifest }
  | { outcome: 'drifted'; reasonCode: 'EXTERNAL_COMMITS_DETECTED' | 'FOREIGN_BRANCH_CONTENT' };

/** Outcome of analyzing ahead commits between `baseSha` and `headSha` during fast-forward inspection. */
export type FastForwardOutcome =
  | {
    kind: 'fast_forwarded';
    etag: string | null;
    changedPaths: string[];
    manifestVersion: number;
    verified: VerifiedManifest;
  }
  | {
    kind: 'drifted';
    reasonCode: 'EXTERNAL_COMMITS_DETECTED' | 'FOREIGN_BRANCH_CONTENT';
    etag: string | null;
  };

/** Validated or rejected `jobs/` YAML blob entry inspected during drift diff generation. */
export interface InspectedJobFile {
  entry: ArtifactTreeEntry;
  bytes: Buffer | null;
  valid: boolean;
  validationError: string | null;
}
