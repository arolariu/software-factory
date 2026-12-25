import type { Static } from 'typebox';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import type {
  AttachmentMimeType,
  AttachmentUploadRequest,
  AttachmentUploadResponse,
} from '../../../shared/slices/artifacts/attachments.js';
import type { CopilotAccountsResponse } from '../../../shared/slices/identity/schemas.js';
import type { DraftContextSource } from '../../../shared/slices/issues/brainstorm.js';
import type {
  DraftedIssueDto,
  DraftedIssueFieldDto,
  DraftIssueDto,
  DraftIssueFieldDto,
  IssueDetailDto,
  IssueDetailQueryDto,
  IssueQueryDto,
  IssuesSnapshotDto,
  IssueUpdatedDto,
  UpdateIssueDto,
} from '../../../shared/slices/issues/schemas.js';
import type { OperationAcceptedDto } from '../../../shared/slices/repositories/schemas.js';
import type { DenyPermission } from '../../core/copilot/generation.js';
import type { Runtime } from '../../core/copilot/runtime.js';
import type { BoundRepositoryAccess } from '../repositories/types.js';
import type {
  ArtifactEffectStore,
  MetadataSyncService,
} from '../artifacts/module.js';
import type {
  GitHubDocumentationService,
  IssueUpdatesPort,
  RepositoryAccess,
  StartedIssueUpdate,
} from '../repositories/module.js';

export type { IssueUpdatesPort, RepositoryAccess, StartedIssueUpdate };

/** Context supplied to {@link buildDraftPrompt} and {@link WorkItemDrafter}. */
export interface DraftContext {
  repoName: string;
  recentIssues: readonly string[];
  availableLabels?: readonly string[];
  repositoryDocuments?: readonly { path: string; excerpt: string }[];
  missingContext?: DraftContextSource[];
  visualEvidenceEnabled?: boolean;
  input: DraftIssueDto;
}

/** Minimal tool-less Copilot session contract used during issue and field drafting. */
export interface OfflineDraftSession {
  sendAndWait(
    options: { prompt: string },
    timeout?: number,
  ): Promise<{ data?: { content?: string } } | undefined>;
  disconnect(): Promise<void>;
}

/** Copilot runtime client capable of opening offline tool-less drafting sessions. */
export interface OfflineDraftClient extends Runtime {
  createSession(config: {
    availableTools: [];
    onPermissionRequest: () => DenyPermission;
  }): Promise<OfflineDraftSession>;
}

/** Context supplied to {@link buildFieldDraftPrompt} and {@link WorkItemFieldDrafter}. */
export interface FieldDraftContext {
  repoName: string;
  field: DraftIssueFieldDto['field'];
  prompt?: string;
  title: string;
  body: string;
  labels: readonly string[];
  assignees: readonly string[];
  choices?: {
    labels?: readonly string[];
    assignees?: readonly { id: string; displayName: string }[];
  };
}

/** Machine-readable validation problems returned when parsing model draft output. */
export type DraftResponseProblem =
  | 'EMPTY_RESPONSE'
  | 'INVALID_JSON'
  | 'MISSING_FIELD'
  | 'EXTRA_FIELD'
  | 'INVALID_TYPE'
  | 'TITLE_TOO_LONG'
  | 'BODY_TOO_LONG'
  | 'TOO_MANY_LABELS'
  | 'TOO_MANY_VALUES'
  | 'RESPONSE_TOO_LARGE'
  | 'LABEL_TOO_LONG'
  | 'EMPTY_TITLE'
  | 'EMPTY_BODY'
  | 'EMPTY_LABEL'
  | 'UNKNOWN_LABEL';

/** Outcome of {@link parseDraftResponse}. */
export type DraftResponseResult =
  | { ok: true; draft: DraftedIssueDto }
  | { ok: false; problem: DraftResponseProblem };

/** Outcome of {@link parseFieldDraftResponse}. */
export type FieldDraftResult =
  | { ok: true; draft: DraftedIssueFieldDto }
  | { ok: false; problem: DraftResponseProblem };

/** Redacted-at-boundary diagnostic metadata attached to drafting exceptions. */
export interface DraftFailureDiagnostics {
  phase?: string;
  attempts?: number;
  source?: unknown;
  response?: string;
}

/** Timing and cancellation options accepted by client-level draft runners. */
export interface DraftAttemptOptions {
  deadlineAt?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  signal?: AbortSignal;
}

/** Low-level whole-work-item drafter signature bound to a Copilot token. */
export type WorkItemDrafter = (
  token: string,
  context: DraftContext,
  signal?: AbortSignal,
) => Promise<DraftedIssueDto>;

/** Low-level single-field drafter signature bound to a Copilot token. */
export type WorkItemFieldDrafter = (
  token: string,
  context: FieldDraftContext,
  signal?: AbortSignal,
) => Promise<DraftedIssueFieldDto>;

/** Narrow attachment operations port consumed from `slices/artifacts`. */
export interface ArtifactAttachmentPort {
  upload(
    requester: Requester,
    connectionId: string,
    input: AttachmentUploadRequest,
  ): MaybePromise<AttachmentUploadResponse>;
  recheck(
    requester: Requester,
    connectionId: string,
    attachmentId: string,
  ): MaybePromise<AttachmentUploadResponse>;
  cancel(requester: Requester, connectionId: string, attachmentId: string): MaybePromise<void>;
  abandonBatch(requester: Requester, connectionId: string, batchId: string): MaybePromise<void>;
  preview(
    requester: Requester,
    connectionId: string,
    attachmentId: string,
  ): MaybePromise<{ bytes: Buffer; mimeType: AttachmentMimeType }>;
}

/** Narrow attachment-batch ledger port consumed from `slices/artifacts` during issue creation. */
export type IssueAttachmentEffectsPort = Pick<
  ArtifactEffectStore,
  | 'get'
  | 'getAttachmentBatch'
  | 'isAttachmentBatchPublishable'
  | 'beginAttachmentBatchPublish'
  | 'revertAttachmentBatchPublish'
  | 'completeAttachmentBatchPublish'
>;

/** Narrow work-item provenance port consumed from `slices/artifacts` when an issue is created. */
export type IssueMetadataSyncPort = Pick<MetadataSyncService, 'recordCreatedWorkItem'>;

/** Narrow repository issue snapshot, detail, update, and background-sync port consumed from `slices/repositories`. */
export interface RepositoryIssuesPort {
  issues(requester: Requester, connectionId: string, query: IssueQueryDto): IssuesSnapshotDto;
  issue(
    requester: Requester,
    connectionId: string,
    key: string,
    query: IssueDetailQueryDto,
  ): Promise<IssueDetailDto>;
  updateIssue?(
    requester: Requester,
    connectionId: string,
    key: string,
    input: UpdateIssueDto & { changes: { state?: 'open' | 'closed' } },
  ): Promise<IssueUpdatedDto>;
  sync(
    requester: Requester,
    connectionId: string,
    options?: { provisionArtifactBranch?: boolean },
  ): OperationAcceptedDto;
}

/** Narrow documentation index port consumed from `slices/repositories` during AI drafting. */
export type RepositoryDocumentationPort = Pick<GitHubDocumentationService, 'index'>;

/** Static DTO shape returned by `identity.copilotAccounts(requester)`. */
export type CopilotAccountsSnapshot = Static<typeof CopilotAccountsResponse>;

/** Narrow identity and credential port consumed from `slices/identity`. */
export interface IssueIdentityPort {
  repositoryContext(connectionId: string, requester: Requester): BoundRepositoryAccess | undefined;
  readGrant(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  readTokens(grantId: string, requester: Requester): Promise<{ accessToken: string }>;
  copilotAccounts(requester: Requester): CopilotAccountsSnapshot;
  readCopilotToken(accountId: string, requester: Requester): Promise<string>;
}

/** A discussion that is ready, has an unconfirmed publication, or stopped by itself. */
export interface WaitingDiscussion {
  id: string;
  connectionId: string;
  title: string;
  state: 'ready' | 'uncertain' | 'paused';
  since: string;
}

/** The discussions that the desktop app shows. It asks every five seconds, so these only read the database. */
export interface DiscussionDesktopReads {
  waiting(owner: Requester): WaitingDiscussion[];
  localSessions(): number;
}
