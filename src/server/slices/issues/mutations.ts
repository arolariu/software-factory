import type { Requester } from '../../../shared/core/types.js';
import type { BrainstormPublication } from '../../../shared/slices/issues/brainstorm.js';
import { ISSUE_BODY_MAX_LENGTH } from '../../../shared/slices/issues/constants.js';
import type {
  CreateIssueDto,
  DraftedIssueDto,
  IssueCreatedDto,
  IssueRowDto,
  IssueUpdatedDto,
  UpdateIssueDto,
} from '../../../shared/slices/issues/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createGitHubRest } from '../../core/provider/github-rest.js';
import { neutralizeGitHubText } from '../../core/security/text-neutralizer.js';
import { recordSafeFailure } from '../../core/telemetry/errors.js';
import type { PublicationIntent } from './brainstorming/publication-store.js';
import type { BoardBinding } from './brainstorming/store.js';
import { issueUpdateFingerprint } from './updates-store.js';
import { appendVisualEvidenceBonus as defaultAppendVisualEvidenceBonus } from '../runs/module.js';
import {
  validateIssueAttachments,
  type ArtifactEffect,
  type WorkItemMetadataRecord,
} from '../artifacts/module.js';
import {
  DEFINITIVE_ISSUE_PUBLISH_ERROR_CODES,
  RECONCILE_RECENT_ISSUES_PER_PAGE,
} from './constants.js';
import type {
  IssueAttachmentEffectsPort,
  IssueIdentityPort,
  IssueMetadataSyncPort,
  IssueUpdatesPort,
  RepositoryAccess,
  RepositoryIssuesPort,
} from './types.js';

function sameConnection(first: RepositoryAccess, current: RepositoryAccess): boolean {
  return (
    first.id === current.id &&
    first.repoId === current.repoId &&
    first.repositoryId === current.repositoryId &&
    first.generation === current.generation &&
    first.grantId === current.grantId &&
    first.provider === current.provider &&
    first.target.host === current.target.host &&
    first.target.scope === current.target.scope &&
    first.target.name === current.target.name &&
    first.target.project === current.target.project
  );
}

function prepareHostedFields(
  input: CreateIssueDto, visual: boolean, append = defaultAppendVisualEvidenceBonus,
) {
  const title = input.title.trim();
  const neutralizedBody = input.body === undefined ? undefined : neutralizeGitHubText(input.body);
  const withBonus = visual ? append({ title, body: neutralizedBody, labels: input.labels ?? [] }) : neutralizedBody;
  return {
    title: neutralizeGitHubText(title), neutralizedBody,
    body: withBonus === undefined ? undefined : neutralizeGitHubText(withBonus),
  };
}

export function prepareIssueCandidate(
  draft: DraftedIssueDto, provider: 'github' | 'local_git', visual: boolean,
  append = defaultAppendVisualEvidenceBonus,
): DraftedIssueDto {
  if (provider === 'local_git') return {
    title: neutralizeGitHubText(draft.title.trim()), body: neutralizeGitHubText(draft.body),
    labels: draft.labels.map(neutralizeGitHubText),
  };
  const { title, body } = prepareHostedFields(draft, visual, append);
  return { title, body: body!, labels: draft.labels };
}

/** Creates an in-memory per-key promise mutex serializing concurrent attachment-batch publications. */
function createBatchPublishLock(): <T>(
  key: string,
  operation: () => Promise<T>,
) => Promise<T> {
  const locks = new Map<string, Promise<void>>();
  return async function withBatchPublishLock<T>(
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    locks.set(key, next);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (locks.get(key) === next) locks.delete(key);
    }
  };
}

/** Dependencies required to construct {@link createIssueMutations}. */
export interface IssueMutationsDeps {
  readonly identity: Pick<IssueIdentityPort, 'repositoryContext' | 'readGrant' | 'readTokens'>;
  readonly repositories: Pick<RepositoryIssuesPort, 'updateIssue' | 'sync'> & Partial<Pick<RepositoryIssuesPort, 'issue'>>;
  readonly artifactEffects: IssueAttachmentEffectsPort;
  readonly metadataSync: IssueMetadataSyncPort;
  readonly fetcher?: typeof fetch | undefined;
  readonly isVisualEvidenceEnabled?: (() => boolean) | undefined;
  readonly appendVisualEvidenceBonus?: typeof defaultAppendVisualEvidenceBonus | undefined;
  readonly decorateCreatedRow?:
    | ((requester: Requester, connectionId: string, row: IssueRowDto) => IssueRowDto)
    | undefined;
  readonly updates?: IssueUpdatesPort;
}

/** Mutation command surface returned by {@link createIssueMutations}. */
export interface IssueMutations {
  publishBrainstorm(
    binding: BoardBinding, draft: DraftedIssueDto, intent: PublicationIntent, recheck: boolean, beforeDispatch: () => void,
  ): Promise<BrainstormPublication>;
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
  withBatchPublishLock<T>(key: string, operation: () => Promise<T>): Promise<T>;
}

interface RawGitHubIssue {
  state?: string;
  number?: number;
  title?: string;
  body?: string | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  pull_request?: unknown;
  user?: { id?: number | string; login?: string } | null;
  assignees?: { id?: number | string; login?: string }[];
  labels?: (string | { name: string })[];
}

interface HostedPublication {
  composer?: boolean;
  binding: BoardBinding;
  marker: string;
  recheck: boolean;
  beforeDispatch(): void;
  since: number;
  confirmed?: RawGitHubIssue;
}

/**
 * Constructs work-item mutation handlers (`createIssue` with attachment-batch reconciliation,
 * and `updateIssue`).
 */
export function createIssueMutations(deps: IssueMutationsDeps): IssueMutations {
  const {
    identity,
    repositories,
    artifactEffects,
    metadataSync,
    fetcher: request = fetch,
    appendVisualEvidenceBonus = defaultAppendVisualEvidenceBonus,
  } = deps;
  const withBatchPublishLock = createBatchPublishLock();

  async function publish(
    requester: Requester,
    connectionId: string,
    input: CreateIssueDto,
    publication?: HostedPublication,
  ): Promise<IssueCreatedDto> {
    const run = async (): Promise<IssueCreatedDto> => {
      const connection = identity.repositoryContext(connectionId, requester);
      if (!connection) throw new ApiFailure('NOT_FOUND');
      if (connection.provider !== 'github') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      if (publication && (connection.generation !== publication.binding.generation ||
        connection.repositoryId !== publication.binding.repositoryId || (!publication.composer && connection.target.host !== 'github.com'))) {
        throw new ApiFailure('ACCESS_UNVERIFIED');
      }
      const access = identity.readGrant(connectionId, requester);
      if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
      if (access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
      const capturedConnection: RepositoryAccess = {
        ...connection,
        target: { ...connection.target },
      };
      const { title, body: preparedBody, neutralizedBody } = prepareHostedFields(
        input, deps.isVisualEvidenceEnabled?.() === true, appendVisualEvidenceBonus,
      );
      if (publication && !publication.composer && !publication.recheck && (title !== input.title || preparedBody !== input.body)) {
        throw new ApiFailure('BRAINSTORM_CHANGED');
      }
      const body = publication ? `${preparedBody ?? ''}\n\n${publication.marker}` : preparedBody;
      if (!publication?.recheck && body && Array.from(body).length > ISSUE_BODY_MAX_LENGTH) {
        throw new ApiFailure('INVALID_REQUEST', undefined, [{ field: 'body', code: 'TOO_LONG' }]);
      }
      const batchId = input.attachmentBatchId;
      const existingBatch =
        batchId !== undefined
          ? artifactEffects.getAttachmentBatch(requester.id, connectionId, batchId)
          : undefined;
      if (
        batchId !== undefined &&
        (!existingBatch ||
          (existingBatch.state === 'published' && !publication?.recheck) ||
          existingBatch.state === 'abandoned')
      ) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      if (batchId === undefined || existingBatch?.state === 'active') {
        validateIssueAttachments({
          store: artifactEffects,
          requester,
          connectionId,
          target: capturedConnection.target,
          body: neutralizedBody,
          batchId,
          receiptIds: input.attachmentReceiptIds,
        });
      }
      const { accessToken } = await identity.readTokens(capturedConnection.grantId, requester);
      const origin =
        capturedConnection.target.host === 'github.com'
          ? 'https://api.github.com'
          : `https://api.${capturedConnection.target.host}`;
      const owner = encodeURIComponent(capturedConnection.target.scope);
      const repo = encodeURIComponent(capturedConnection.target.name);
      let dispatchGuardError: ApiFailure | undefined;
      const guardedFetcher: typeof fetch = async (url, init) => {
        if (init?.method && init.method !== 'GET') {
          const latest = identity.repositoryContext(connectionId, requester);
          if (!latest || latest.grantId === null || !sameConnection(capturedConnection, latest)) {
            dispatchGuardError = new ApiFailure('ACCESS_UNVERIFIED');
            throw dispatchGuardError;
          }
          const latestAccess = identity.readGrant(connectionId, requester);
          if (latestAccess === 'denied') {
            dispatchGuardError = new ApiFailure('ACCESS_DENIED');
            throw dispatchGuardError;
          }
          if (latestAccess !== 'valid') {
            dispatchGuardError = new ApiFailure('ACCESS_UNVERIFIED');
            throw dispatchGuardError;
          }
          try {
            const latestTokens = await identity.readTokens(capturedConnection.grantId, requester);
            if (latestTokens.accessToken !== accessToken) {
              dispatchGuardError = new ApiFailure('ACCESS_UNVERIFIED');
              throw dispatchGuardError;
            }
          } catch (error) {
            dispatchGuardError =
              error instanceof ApiFailure ? error : new ApiFailure('ACCESS_UNVERIFIED');
            throw dispatchGuardError;
          }
          publication?.beforeDispatch();
        }
        return request(url, init);
      };
      const rest = createGitHubRest({ token: accessToken, fetcher: guardedFetcher, origin });
      const { data: repository } = await rest.request<{ id?: number | string }>(
        'GET',
        `/repos/${owner}/${repo}`,
      );
      if (!repository || String(repository.id) !== capturedConnection.repositoryId) {
        throw new ApiFailure('NOT_FOUND');
      }

      const toIssueResult = (raw: RawGitHubIssue): IssueCreatedDto => {
        if (
          !raw ||
          typeof raw.number !== 'number' ||
          typeof raw.title !== 'string' ||
          typeof raw.created_at !== 'string'
        ) {
          throw new ApiFailure('PROVIDER_ERROR');
        }
        const key = String(raw.number);
        if (publication) publication.confirmed = raw;
        const issueUrl = `https://${capturedConnection.target.host}/${owner}/${repo}/issues/${key}`;
        let confirmedAttachments: WorkItemMetadataRecord['attachments'] = [];
        if (batchId !== undefined) {
          if (existingBatch?.state !== 'published') artifactEffects.completeAttachmentBatchPublish(
            requester.id,
            connectionId,
            batchId,
            issueUrl,
          );
          confirmedAttachments = (input.attachmentReceiptIds ?? [])
            .map((receiptId) => artifactEffects.get(receiptId))
            .filter(
              (effect): effect is ArtifactEffect =>
                effect !== undefined &&
                effect.userId === requester.id &&
                effect.connectionId === connectionId &&
                effect.scopeId === batchId &&
                effect.namespace === 'attachments' &&
                effect.state === 'confirmed' &&
                effect.commitSha !== null,
            )
            .map((effect) => ({
              repositoryPath: effect.repositoryPath,
              commitSha: effect.commitSha!,
              mimeType: effect.mimeType,
              displayName: effect.displayName,
            }));
        }
        const createdAtMs = Number.isFinite(Date.parse(raw.created_at))
          ? Date.parse(raw.created_at)
          : Date.now();
        try {
          metadataSync.recordCreatedWorkItem(requester, capturedConnection, {
            workItemKey: key,
            issueUrl,
            title: raw.title,
            origin: 'composer',
            createdAt: createdAtMs,
            ...(confirmedAttachments.length > 0 && { attachments: confirmedAttachments }),
          });
        } catch {
          recordSafeFailure('WORK_ITEM_PROVENANCE_CAPTURE_FAILED');
        }
        const baseRow: IssueRowDto = {
          key,
          title: raw.title,
          url: issueUrl,
          state: raw.state === 'closed' ? 'closed' : 'open',
          author:
            raw.user && raw.user.id !== undefined && raw.user.login
              ? { id: String(raw.user.id), displayName: raw.user.login }
              : null,
          createdAt: raw.created_at,
          assignees: (raw.assignees ?? [])
            .filter((a) => a.id !== undefined && typeof a.login === 'string')
            .map((a) => ({ id: String(a.id), displayName: a.login as string })),
          revision: typeof raw.updated_at === 'string' ? raw.updated_at : raw.created_at,
          linkedPr: null,
          launch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
          createdInFactory: true,
        };
        const issue = (!publication || publication.composer) && deps.decorateCreatedRow
          ? deps.decorateCreatedRow(requester, connectionId, baseRow)
          : baseRow;
        void Promise.resolve()
          .then(() => repositories.sync(requester, connectionId, { provisionArtifactBranch: false }))
          .catch(() => {});
        const description = raw.body === undefined ? (body ?? '') : (raw.body ?? '');
        const content = publication?.composer ? description.replace(`\n\n${publication.marker}`, '') : description;
        return { issue, description: { format: 'markdown', content } };
      };

      if (publication?.recheck) {
        const { items, complete } = await rest.paginate<RawGitHubIssue>(`/repos/${owner}/${repo}/issues`, {
          query: { state: 'all', since: new Date(publication.since - 300_000).toISOString(), sort: 'created', direction: 'desc' },
          maxPages: 3,
        });
        const matches = items.filter(item => !item.pull_request && capturedConnection.subject &&
          String(item.user?.id) === capturedConnection.subject && item.body?.includes(publication.marker));
        if (!complete || matches.length !== 1) throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
        const latest = identity.repositoryContext(connectionId, requester);
        if (!latest || latest.grantId === null || !sameConnection(capturedConnection, latest) || identity.readGrant(connectionId, requester) !== 'valid') {
          throw new ApiFailure('ACCESS_UNVERIFIED');
        }
        return toIssueResult(matches[0]!);
      }

      if (batchId !== undefined && existingBatch?.state === 'publishing') {
        if (publication?.composer || deps.updates?.pendingCreation(requester, connectionId, `create:${batchId}`)) {
          throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
        }
        const expectedBody = body ?? '';
        let recent: RawGitHubIssue[];
        try {
          const listed = await rest.request<RawGitHubIssue[]>(
            'GET',
            `/repos/${owner}/${repo}/issues`,
            {
              query: {
                state: 'all',
                sort: 'created',
                direction: 'desc',
                per_page: RECONCILE_RECENT_ISSUES_PER_PAGE,
              },
            },
          );
          if (!Array.isArray(listed.data)) throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
          recent = listed.data;
        } catch (error) {
          if (
            error instanceof ApiFailure &&
            ['AUTH_REQUIRED', 'ACCESS_DENIED', 'RATE_LIMITED'].includes(error.code)
          ) {
            throw error;
          }
          throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
        }
        const existing = recent.find(
          (item) =>
            item &&
            !('pull_request' in item && item.pull_request !== undefined) &&
            item.title === title &&
            (item.body ?? '') === expectedBody,
        );
        if (existing) {
          return toIssueResult(existing);
        }
        if (recent.length >= RECONCILE_RECENT_ISSUES_PER_PAGE) {
          throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
        }
        artifactEffects.revertAttachmentBatchPublish(requester.id, connectionId, batchId);
        validateIssueAttachments({
          store: artifactEffects,
          requester,
          connectionId,
          target: capturedConnection.target,
          body: neutralizedBody,
          batchId,
          receiptIds: input.attachmentReceiptIds,
        });
      }

      if (
        batchId !== undefined &&
        !artifactEffects.beginAttachmentBatchPublish(requester.id, connectionId, batchId)
      ) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      let raw: RawGitHubIssue;
      try {
        ({ data: raw } = await rest.request<RawGitHubIssue>('POST', `/repos/${owner}/${repo}/issues`, {
          body: {
            title,
            ...(body !== undefined && { body }),
            ...(input.labels && input.labels.length > 0 && { labels: input.labels }),
          },
        }));
      } catch (error) {
        const failure = dispatchGuardError ?? error;
        const definitive = dispatchGuardError !== undefined ||
          (failure instanceof ApiFailure && DEFINITIVE_ISSUE_PUBLISH_ERROR_CODES.some(code => failure.code === code));
        if (publication && definitive && failure instanceof ApiFailure) failure.effectState = 'failed';
        if (batchId !== undefined && definitive) {
          artifactEffects.revertAttachmentBatchPublish(requester.id, connectionId, batchId);
        }
        throw failure;
      }
      return toIssueResult(raw);
    };

    return input.attachmentBatchId !== undefined
      ? withBatchPublishLock(
          `${requester.id}\0${connectionId}\0${input.attachmentBatchId}`,
          run,
        )
      : run();
  }

  async function updateIssue(
    requester: Requester,
    connectionId: string,
    workItemKey: string,
    input: UpdateIssueDto,
  ): Promise<IssueUpdatedDto> {
    if (!repositories.updateIssue) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return repositories.updateIssue(requester, connectionId, workItemKey, input);
  }

  function composerBinding(requester: Requester, connectionId: string) {
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    if (connection.provider !== 'github') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    const access = identity.readGrant(connectionId, requester);
    if (access !== 'valid') throw new ApiFailure(access === 'denied' ? 'ACCESS_DENIED' : 'ACCESS_UNVERIFIED');
    const { generation, repositoryId, subject } = connection;
    return { generation, repositoryId, subject, ownerId: requester.id, connectionId, provider: connection.provider };
  }

  function reservation(requester: Requester, connectionId: string, submitted: string, fields: CreateIssueDto) {
    const { updates } = deps;
    if (!updates) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    const binding = composerBinding(requester, connectionId);
    const fingerprint = issueUpdateFingerprint({ binding, fields });
    const workItemKey = `create:${fields.attachmentBatchId ?? ''}`;
    const prior = updates.existing(requester, submitted, fingerprint);
    const pending = updates.pendingCreation(requester, connectionId, workItemKey, fingerprint);
    const requestId = prior?.state === 'confirmed' ? submitted : pending ?? submitted;
    const receipt = updates.begin(requester, {
      connectionId, connectionGeneration: binding.generation, workItemKey, requestId, fingerprint,
    });
    return { receipt, binding, updates, requestId, fingerprint };
  }

  async function createIssue(requester: Requester, connectionId: string, input: CreateIssueDto): Promise<IssueCreatedDto> {
    const { requestId: submitted, ...fields } = input;
    if (!submitted) return publish(requester, connectionId, input);
    const { receipt, binding, updates, requestId, fingerprint } = reservation(requester, connectionId, submitted, fields);
    if (receipt.state === 'failed') throw new ApiFailure(receipt.code);
    if (receipt.state === 'pending') throw new ApiFailure('ISSUE_UPDATE_PENDING');
    if (receipt.state === 'confirmed') {
      if (!repositories.issue) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const { issue, description } = await repositories.issue(requester, connectionId, receipt.result.issue.key, {});
      return { issue, description, recovered: true };
    }
    const intent = updates.existing(requester, requestId, fingerprint)!;
    const recheck = receipt.state === 'uncertain';
    let sent = false;
    try {
      const result = await publish(requester, connectionId, input, {
        composer: true, binding, recheck, since: intent.createdAt, marker: `<!-- software-factory:issue:${intent.id} -->`,
        beforeDispatch() { sent = true; },
      });
      updates.confirm(intent.id, result.issue.key, { issue: result.issue });
      return recheck ? { ...result, recovered: true } : result;
    } catch (error) {
      if (recheck) throw error;
      const code = error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
      if (!sent || (error instanceof ApiFailure && error.effectState === 'failed')) {
        updates.fail(intent.id, code);
        throw error;
      }
      updates.uncertain(intent.id, code);
      throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
    }
  }

  return {
    createIssue,
    async publishBrainstorm(binding, draft, intent, recheck, beforeDispatch) {
      const proof: HostedPublication = {
        binding, recheck, beforeDispatch, since: intent.createdAt, marker: `<!-- software-factory:brainstorm:${intent.effectId} -->`,
      };
      const { issue } = await publish({ id: binding.ownerId }, binding.connectionId, draft, proof);
      const raw = proof.confirmed!;
      const unverified: BrainstormPublication['unverified'] = [];
      if (raw.title !== draft.title) unverified.push('title');
      if (raw.body !== `${draft.body}\n\n${proof.marker}`) unverified.push('body');
      const labels = Array.isArray(raw.labels) ? raw.labels.map(label => typeof label === 'string' ? label : label.name) : null;
      if (labels ? labels.some(name => !name || !draft.labels.includes(name)) : draft.labels.length > 0) {
        unverified.push('labels');
      }
      return {
        key: issue.key, url: issue.url, unverified,
        missingLabels: labels ? draft.labels.filter(name => !labels.includes(name)) : [],
      };
    },
    updateIssue,
    withBatchPublishLock,
  };
}
