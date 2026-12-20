import type SQLite from 'better-sqlite3';
import { ApiFailure } from '../../core/http/problems.js';
import type { LocalWorkItems } from '../repo-connectors/module.js';
import { createBrainstormService, type BrainstormService, type BrainstormServiceDeps } from './brainstorming/service.js';
import { createBrainstormStore } from './brainstorming/store.js';
import { createBrainstormPublisher } from './brainstorming/publisher.js';
export type { WorkerFactory as BrainstormWorkerFactory } from './brainstorming/pool.js';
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
  prepareIssueCandidate,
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
  readonly cursorKey: Uint8Array;
  readonly connections: BrainstormServiceDeps['connections'];
  readonly catalog?: BrainstormServiceDeps['catalog'];
  readonly brainstormWorkerFactory?: BrainstormServiceDeps['workerFactory'];
  readonly localItems?: ((id: string, owner: Requester) => LocalWorkItems | undefined) | undefined;
  readonly localDocumentation?: IssueDraftCoordinatorDeps['localDocumentation'];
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
  readonly brainstorms: BrainstormService;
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

  const hostedOptions = createIssueCreateOptionsReader({
    identity,
    fetcher,
  });
  const issueCreateOptions: IssueCreateOptionsReader = async (requester, id, query, signal) => {
    const local = options.localItems?.(id, requester);
    if (!local) return hostedOptions(requester, id, query, signal);
    const all = await local.labels();
    const offset = (Number(query?.page ?? '1') - 1) * 100;
    return { labels: all.slice(offset, offset + 100), hasMore: all.length > offset + 100 };
  };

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
    localDocumentation: options.localDocumentation,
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

  const createIssue: IssueMutations['createIssue'] = async (requester, id, input) => {
    const local = options.localItems?.(id, requester);
    if (!local) return mutations.createIssue(requester, id, input);
    if (!input.requestId) throw new ApiFailure('INVALID_REQUEST');
    const created = await local.create({ ...input, requestId: input.requestId });
    repositories.sync(requester, id);
    const { description } = await local.issue(created.key, 1, null);
    return { issue: options.decorateIssueRow?.(requester, id, created) ?? created, description };
  };
  const updateIssue: IssueMutations['updateIssue'] = async (requester, id, key, input) => {
    const local = options.localItems?.(id, requester);
    if (!local) return mutations.updateIssue(requester, id, key, input);
    const issue = await local.update(key, input);
    repositories.sync(requester, id);
    return { issue };
  };
  const closeIssue: IssueMutations['closeIssue'] = (requester, id, key, input) => {
    const local = options.localItems?.(id, requester);
    if (!local) return mutations.closeIssue(requester, id, key, input);
    if (!input.requestId || !input.expectedRevision) throw new ApiFailure('INVALID_REQUEST');
    return local.close(key, input.expectedRevision, input.requestId).then((issue) => {
      repositories.sync(requester, id);
      return { issue: { ...issue, state: 'closed' as const } };
    });
  };
  const boardStore = createBrainstormStore(db, now, options.cursorKey);
  const prepareCandidate: BrainstormServiceDeps['prepareCandidate'] = (draft, provider) =>
    prepareIssueCandidate(draft, provider, options.isVisualEvidenceEnabled?.() === true, options.appendVisualEvidenceBonus);
  const brainstorms = createBrainstormService({
    connections: options.connections,
    identity, store: boardStore, catalog: options.catalog, workerFactory: options.brainstormWorkerFactory,
    loadDraftContext: draftCoordinator.loadDraftContext, prepareCandidate, now,
    publisher: createBrainstormPublisher({
      store: boardStore, prepareCandidate, publishHosted: mutations.publishBrainstorm,
      localItems: (id, owner) => options.localItems?.(id, owner), sync: repositories.sync,
    }),
  });
  const routesPort: IssueRoutesPort = {
    brainstorms,
    issues,
    issue,
    issueCreateOptions,
    createIssue,
    updateIssue,
    authorizeClose: (requester, id, key) => {
      if (!options.localItems?.(id, requester)) return options.authorizeClose?.(requester, id, key);
    },
    closeIssue,
    async comment(requester, id, key, input) {
      const local = options.localItems?.(id, requester);
      if (!local) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      await local.comment(key, input);
      repositories.sync(requester, id);
    },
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
    brainstorms,
    routesPort,
    issues,
    issue,
    issueCreateOptions,
    createIssue,
    updateIssue,
    closeIssue,
    draftIssue: draftCoordinator.draftIssue,
    draftIssueField: draftCoordinator.draftIssueField,
  };
}
