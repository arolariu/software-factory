import type SQLite from 'better-sqlite3';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import type {
  CloseIssueDto,
  CreateIssueDto,
  DraftedIssueDto,
  DraftedIssueFieldDto,
  DraftIssueDto,
  DraftIssueFieldDto,
  IssueClosedDto,
  IssueCreatedDto,
  IssueDetailDto,
  IssueDetailQueryDto,
  IssueQueryDto,
  IssueRowDto,
  IssuesSnapshotDto,
  IssueUpdatedDto,
  UpdateIssueDto,
} from '../../../shared/slices/issues/schemas.js';
import {
  createIssueDraftCoordinator,
  type IssueDraftCoordinator,
  type IssueDraftCoordinatorDeps,
} from './drafting/coordinator.js';
import {
  buildDraftPrompt,
  buildFieldDraftPrompt,
  createSdkWorkItemDrafter,
  createSdkWorkItemFieldDrafter,
  createWorkItemDrafter,
  createWorkItemFieldDrafter,
  DraftExecutionError,
  DraftResponseError,
  draftWorkItemFieldWithClient,
  draftWorkItemFieldWithSdk,
  draftWorkItemWithClient,
  draftWorkItemWithSdk,
  parseDraftResponse,
  parseFieldDraftResponse,
} from './drafting/drafter.js';
import {
  createBatchPublishLock,
  createIssueMutations,
  type IssueMutations,
  type IssueMutationsDeps,
} from './mutations.js';
import {
  createIssueCreateOptionsReader,
  untilAborted,
  type IssueCreateOptionsDeps,
  type IssueCreateOptionsReader,
} from './options.js';
import type { IssueRoutesPort } from './routes.js';
import type {
  ArtifactAttachmentPort,
  DraftAttemptOptions,
  DraftContext,
  DraftFailureDiagnostics,
  DraftResponseProblem,
  DraftResponseResult,
  FieldDraftContext,
  FieldDraftResult,
  IssueAttachmentEffectsPort,
  IssueIdentityPort,
  IssueMetadataSyncPort,
  IssueUpdatesStore,
  OfflineDraftClient,
  OfflineDraftSession,
  RepositoryDocumentationPort,
  RepositoryIssuesPort,
  StartedIssueUpdate,
  WorkItemDrafter,
  WorkItemFieldDrafter,
} from './types.js';
import { createIssueUpdates, issueUpdateFingerprint } from './updates-store.js';

export {
  buildDraftPrompt,
  buildFieldDraftPrompt,
  createBatchPublishLock,
  createIssueCreateOptionsReader,
  createIssueDraftCoordinator,
  createIssueMutations,
  createIssueUpdates,
  createSdkWorkItemDrafter,
  createSdkWorkItemFieldDrafter,
  createWorkItemDrafter,
  createWorkItemFieldDrafter,
  DraftExecutionError,
  DraftResponseError,
  draftWorkItemFieldWithClient,
  draftWorkItemFieldWithSdk,
  draftWorkItemWithClient,
  draftWorkItemWithSdk,
  issueUpdateFingerprint,
  parseDraftResponse,
  parseFieldDraftResponse,
  untilAborted,
  type ArtifactAttachmentPort,
  type DraftAttemptOptions,
  type DraftContext,
  type DraftFailureDiagnostics,
  type DraftResponseProblem,
  type DraftResponseResult,
  type FieldDraftContext,
  type FieldDraftResult,
  type IssueAttachmentEffectsPort,
  type IssueCreateOptionsDeps,
  type IssueCreateOptionsReader,
  type IssueDraftCoordinator,
  type IssueDraftCoordinatorDeps,
  type IssueIdentityPort,
  type IssueMetadataSyncPort,
  type IssueMutations,
  type IssueMutationsDeps,
  type IssueUpdatesStore,
  type OfflineDraftClient,
  type OfflineDraftSession,
  type RepositoryDocumentationPort,
  type RepositoryIssuesPort,
  type StartedIssueUpdate,
  type WorkItemDrafter,
  type WorkItemFieldDrafter,
};

/** Configuration dependencies required to construct {@link createIssuesModule}. */
export interface IssuesModuleOptions {
  readonly db: SQLite.Database;
  readonly now?: (() => number) | undefined;
  readonly fetcher?: typeof fetch | undefined;
  readonly identity: IssueIdentityPort;
  readonly repositories: RepositoryIssuesPort;
  readonly documentation: RepositoryDocumentationPort;
  readonly artifactEffects: IssueAttachmentEffectsPort;
  readonly metadataSync: IssueMetadataSyncPort;
  readonly attachments?: ArtifactAttachmentPort | undefined;
  readonly issueUpdates?: IssueUpdatesStore | undefined;
  readonly isVisualEvidenceEnabled?: (() => boolean) | undefined;
  readonly appendVisualEvidenceBonus?: IssueMutationsDeps['appendVisualEvidenceBonus'];
  readonly draftWorkItem?: WorkItemDrafter | undefined;
  readonly draftWorkItemField?: WorkItemFieldDrafter | undefined;
  readonly decorateIssueRow?:
    | ((requester: Requester, connectionId: string, row: IssueRowDto) => IssueRowDto)
    | undefined;
  readonly decorateIssueDetailRow?:
    | ((
        requester: Requester,
        connectionId: string,
        key: string,
        row: IssueRowDto,
      ) => IssueRowDto)
    | undefined;
  readonly authorizeClose?:
    | ((requester: Requester, connectionId: string, workItemKey: string) => MaybePromise<void>)
    | undefined;
  readonly closeIssue?:
    | ((
        requester: Requester,
        connectionId: string,
        workItemKey: string,
        input: CloseIssueDto,
      ) => MaybePromise<IssueClosedDto>)
    | undefined;
}

/** Composed `issues` vertical slice module surface. */
export interface IssuesModule {
  readonly updates: IssueUpdatesStore;
  readonly routesPort: IssueRoutesPort;
  issues(requester: Requester, connectionId: string, query: IssueQueryDto): IssuesSnapshotDto;
  issue(
    requester: Requester,
    connectionId: string,
    key: string,
    query: IssueDetailQueryDto,
  ): Promise<IssueDetailDto>;
  issueCreateOptions: IssueCreateOptionsReader;
  createIssue(
    requester: Requester,
    connectionId: string,
    input: CreateIssueDto,
  ): Promise<IssueCreatedDto>;
  updateIssue(
    requester: Requester,
    connectionId: string,
    workItemKey: string,
    input: UpdateIssueDto,
  ): Promise<IssueUpdatedDto>;
  closeIssue(
    requester: Requester,
    connectionId: string,
    workItemKey: string,
    input: CloseIssueDto,
  ): MaybePromise<IssueClosedDto>;
  draftIssue(
    requester: Requester,
    connectionId: string,
    input: DraftIssueDto,
    signal?: AbortSignal,
  ): Promise<DraftedIssueDto>;
  draftIssueField(
    requester: Requester,
    connectionId: string,
    input: DraftIssueFieldDto,
    signal?: AbortSignal,
  ): Promise<DraftedIssueFieldDto>;
}

/**
 * Constructs the `issues` domain module composing work-item snapshot/detail reads, creation with
 * attachment-batch reconciliation, sparse revision-checked updates, label option lookup, and
 * tool-less Copilot drafting.
 */
export function createIssuesModule(options: IssuesModuleOptions): IssuesModule {
  const {
    db,
    now = Date.now,
    fetcher = fetch,
    identity,
    repositories,
    documentation,
    artifactEffects,
    metadataSync,
    attachments,
  } = options;

  const updates = options.issueUpdates ?? createIssueUpdates(db, now);

  const issueCreateOptions = createIssueCreateOptionsReader({
    identity,
    fetcher,
  });

  const workItemDrafter = createWorkItemDrafter({
    copilotAccounts: identity.copilotAccounts,
    readCopilotToken: identity.readCopilotToken,
    ...(options.draftWorkItem && { draft: options.draftWorkItem }),
  });

  const workItemFieldDrafter = createWorkItemFieldDrafter({
    copilotAccounts: identity.copilotAccounts,
    readCopilotToken: identity.readCopilotToken,
    ...(options.draftWorkItemField && { draft: options.draftWorkItemField }),
  });

  const draftCoordinator = createIssueDraftCoordinator({
    identity,
    repositories,
    documentation,
    issueCreateOptions,
    workItemDrafter,
    workItemFieldDrafter,
    fetcher,
    isVisualEvidenceEnabled: options.isVisualEvidenceEnabled,
  });

  const mutations = createIssueMutations({
    identity,
    repositories,
    artifactEffects,
    metadataSync,
    fetcher,
    isVisualEvidenceEnabled: options.isVisualEvidenceEnabled,
    appendVisualEvidenceBonus: options.appendVisualEvidenceBonus,
    decorateCreatedRow: options.decorateIssueRow,
    closeIssue: options.closeIssue,
  });

  function issues(
    requester: Requester,
    connectionId: string,
    query: IssueQueryDto,
  ): IssuesSnapshotDto {
    const snapshot = repositories.issues(requester, connectionId, query);
    if (snapshot.items === null || !options.decorateIssueRow) return snapshot;
    return {
      ...snapshot,
      items: snapshot.items.map((row) => options.decorateIssueRow!(requester, connectionId, row)),
    };
  }

  async function issue(
    requester: Requester,
    connectionId: string,
    key: string,
    query: IssueDetailQueryDto,
  ): Promise<IssueDetailDto> {
    const result = await repositories.issue(requester, connectionId, key, query);
    const withDetail = options.decorateIssueDetailRow
      ? options.decorateIssueDetailRow(requester, connectionId, key, result.issue)
      : result.issue;
    const decorated = options.decorateIssueRow
      ? options.decorateIssueRow(requester, connectionId, withDetail)
      : withDetail;
    return { ...result, issue: decorated };
  }

  const routesPort: IssueRoutesPort = {
    issues,
    issue,
    issueCreateOptions,
    createIssue: mutations.createIssue,
    updateIssue: mutations.updateIssue,
    authorizeClose: options.authorizeClose,
    closeIssue: mutations.closeIssue,
    draftIssue: draftCoordinator.draftIssue,
    draftIssueField: draftCoordinator.draftIssueField,
    uploadAttachment: attachments?.upload,
    recheckAttachment: attachments?.recheck,
    cancelAttachment: attachments?.cancel,
    abandonAttachmentBatch: attachments?.abandonBatch,
    previewAttachment: attachments?.preview,
  };

  return {
    updates,
    routesPort,
    issues,
    issue,
    issueCreateOptions,
    createIssue: mutations.createIssue,
    updateIssue: mutations.updateIssue,
    closeIssue: mutations.closeIssue,
    draftIssue: draftCoordinator.draftIssue,
    draftIssueField: draftCoordinator.draftIssueField,
  };
}
