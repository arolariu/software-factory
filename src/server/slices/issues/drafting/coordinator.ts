import type { Requester } from '../../../../shared/core/types.js';
import type { DraftContextSource } from '../../../../shared/slices/issues/brainstorm.js';
import { ISSUE_LABEL_MAX_LENGTH } from '../../../../shared/slices/issues/constants.js';
import type {
  DraftedIssueDto,
  DraftedIssueFieldDto,
  DraftIssueDto,
  DraftIssueFieldDto,
} from '../../../../shared/slices/issues/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { createGitHubRest } from '../../../core/provider/github-rest.js';
import { logEvent } from '../../../core/telemetry/logger.js';
import { selectRepositoryDocumentation, type RepositoryDocumentationEntry } from '../../repositories/module.js';
import { GITHUB_LABELS_PER_PAGE, RECENT_ISSUES_CONTEXT_LIMIT } from '../constants.js';
import { untilAborted, type IssueCreateOptionsReader } from '../options.js';
import type {
  DraftContext,
  FieldDraftContext,
  IssueIdentityPort,
  RepositoryDocumentationPort,
  RepositoryIssuesPort,
} from '../types.js';

/** Dependencies required to construct {@link createIssueDraftCoordinator}. */
export interface IssueDraftCoordinatorDeps {
  readonly localDocumentation?: ((id: string, requester: Requester, signal?: AbortSignal) => Promise<RepositoryDocumentationEntry[]>) | undefined;
  readonly identity: Pick<IssueIdentityPort, 'repositoryContext' | 'readGrant' | 'readTokens'>;
  readonly repositories: Pick<RepositoryIssuesPort, 'issues' | 'issue'>;
  readonly documentation: RepositoryDocumentationPort;
  readonly issueCreateOptions: IssueCreateOptionsReader;
  readonly workItemDrafter: (
    requester: Requester,
    context: DraftContext,
    signal?: AbortSignal,
  ) => Promise<DraftedIssueDto>;
  readonly workItemFieldDrafter: (
    requester: Requester,
    context: FieldDraftContext,
    signal?: AbortSignal,
  ) => Promise<DraftedIssueFieldDto>;
  readonly fetcher?: typeof fetch | undefined;
  readonly isVisualEvidenceEnabled?: (() => boolean) | undefined;
}

/** Coordinator surface returned by {@link createIssueDraftCoordinator}. */
export interface IssueDraftCoordinator {
  loadDraftContext(
    requester: Requester, connectionId: string, input: DraftIssueDto, signal?: AbortSignal,
  ): Promise<DraftContext>;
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
 * Coordinates repository context enrichment (recent issues, GitHub labels, and indexed Markdown/ADR
 * documents) before delegating to the tool-less Copilot work-item and field drafters.
 */
export function createIssueDraftCoordinator(
  deps: IssueDraftCoordinatorDeps,
): IssueDraftCoordinator {
  const {
    identity,
    repositories,
    documentation,
    issueCreateOptions,
    workItemDrafter,
    workItemFieldDrafter,
    fetcher: request = fetch,
  } = deps;

  async function loadDraftContext(
    requester: Requester,
    connectionId: string,
    input: DraftIssueDto,
    signal?: AbortSignal,
  ): Promise<DraftContext> {
    signal?.throwIfAborted();
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    const access = identity.readGrant(connectionId, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');

    const missingContext = new Set<DraftContextSource>();
    let recentIssues: string[] = [];
    try {
      const snapshot = repositories.issues(requester, connectionId, {
        state: 'open',
        limit: String(RECENT_ISSUES_CONTEXT_LIMIT),
      });
      if (snapshot.freshness !== 'current') missingContext.add('recent_issues');
      recentIssues = (snapshot.items ?? [])
        .map((item) => item.title)
        .slice(0, RECENT_ISSUES_CONTEXT_LIMIT);
    } catch {
      missingContext.add('recent_issues');
    }

    let availableLabels: string[] = [];
    let repositoryDocuments: ReturnType<typeof selectRepositoryDocumentation> = [];
    if (connection.grantId === null && deps.localDocumentation && access === 'valid') {
      const documents = await deps.localDocumentation(connectionId, requester, signal);
      repositoryDocuments = selectRepositoryDocumentation(documents, [input.prompt, input.title, input.body].filter(Boolean).join('\n'));
      availableLabels = (await issueCreateOptions(requester, connectionId, {}, signal)).labels;
    } else if (connection.provider === 'github' && access === 'valid') {
      missingContext.add('documentation');
      missingContext.add('labels');
      try {
        const { accessToken } = await untilAborted(signal, () =>
          identity.readTokens(connection.grantId, requester),
        );
        signal?.throwIfAborted();
        try {
          const origin =
            connection.target.host === 'github.com'
              ? 'https://api.github.com'
              : `https://api.${connection.target.host}`;
          const owner = encodeURIComponent(connection.target.scope);
          const repo = encodeURIComponent(connection.target.name);
          const fetcher: typeof fetch = (url, options) => {
            const combined =
              signal && options?.signal
                ? AbortSignal.any([signal, options.signal])
                : (signal ?? options?.signal);
            return request(url, {
              ...options,
              ...(combined === undefined ? {} : { signal: combined }),
            });
          };
          const rest = createGitHubRest({ token: accessToken, fetcher, origin });
          const { data } = await untilAborted(signal, () =>
            rest.request<{ name?: string }[]>(
              'GET',
              `/repos/${owner}/${repo}/labels?per_page=${GITHUB_LABELS_PER_PAGE}`,
            ),
          );
          if (Array.isArray(data)) {
            availableLabels = data
              .map((entry) => (typeof entry?.name === 'string' ? entry.name.trim() : ''))
              .filter((name) => name.length > 0 && name.length <= ISSUE_LABEL_MAX_LENGTH)
              .slice(0, GITHUB_LABELS_PER_PAGE);
            missingContext.delete('labels');
          }
        } catch {
          // Labels are optional.
        }
        signal?.throwIfAborted();
        const started = performance.now();
        let cache: 'hit' | 'miss' | 'unavailable' = 'unavailable';
        try {
          const index = await untilAborted(signal, () =>
            documentation.index(
              {
                connectionId,
                repositoryId: connection.repositoryId,
                host: connection.target.host,
              },
              accessToken,
              signal,
            ),
          );
          signal?.throwIfAborted();
          cache = index.cache;
          repositoryDocuments = selectRepositoryDocumentation(
            index.entries,
            [input.prompt, input.title, input.body].filter(Boolean).join('\n'),
          );
          if (cache !== 'unavailable') missingContext.delete('documentation');
        } catch {
          // Documentation is optional.
        }
        if (!signal?.aborted) {
          logEvent('info', 'REPOSITORY_DOCUMENTATION_RETRIEVED', {
            cache,
            characters: repositoryDocuments.reduce((sum, { excerpt }) => sum + excerpt.length, 0),
            durationMs: Math.max(0, performance.now() - started),
          });
        }
      } catch {
        // The original idea-only prompt remains available.
      }
    }
    signal?.throwIfAborted();
    const repoName = `${connection.target.scope}/${connection.target.name}`;
    return {
      repoName, recentIssues, availableLabels, repositoryDocuments,
      ...(missingContext.size > 0 && { missingContext: [...missingContext] }),
      visualEvidenceEnabled: deps.isVisualEvidenceEnabled?.() === true, input,
    };
  }

  async function draftIssueField(
    requester: Requester,
    connectionId: string,
    input: DraftIssueFieldDto,
    signal?: AbortSignal,
  ): Promise<DraftedIssueFieldDto> {
    signal?.throwIfAborted();
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    const access = identity.readGrant(connectionId, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');

    let choices: FieldDraftContext['choices'] = {};
    let title = input.title ?? '';
    let body = input.body ?? '';
    let labels = input.labels ?? [];
    let assignees = input.assignees ?? [];

    if (input.issueKey) {
      const detail = await untilAborted(signal, () =>
        repositories.issue(requester, connectionId, input.issueKey as string, { limit: '1' }),
      );
      signal?.throwIfAborted();
      if (!detail.edit.available) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const requested = detail.edit.fields.find(
        (field) => field.name === (input.field === 'description' ? 'description' : input.field),
      );
      if (!requested || requested.generation !== 'available') {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
      title = input.title ?? detail.issue.title;
      body = input.body ?? detail.description.content;
      const labelField = detail.edit.fields.find((field) => field.name === 'labels');
      if (labelField?.name === 'labels') {
        labels = input.labels ?? labelField.value;
        choices = { ...choices, labels: labelField.options };
      }
      const assigneeField = detail.edit.fields.find((field) => field.name === 'assignees');
      if (assigneeField?.name === 'assignees') {
        assignees = input.assignees ?? assigneeField.value.map(({ id }) => id);
        choices = { ...choices, assignees: assigneeField.options };
      }
    } else {
      if (input.field === 'assignees' ||
        (input.field === 'labels' && connection.provider !== 'github' && connection.grantId !== null)) {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
      if (input.field === 'labels') {
        if (access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
        const options = await issueCreateOptions(
          requester,
          connectionId,
          input.labelPage === undefined ? {} : { page: String(input.labelPage) },
          signal,
        );
        choices = { labels: options.labels };
      }
    }
    signal?.throwIfAborted();
    return workItemFieldDrafter(
      requester,
      {
        repoName: `${connection.target.scope}/${connection.target.name}`,
        field: input.field,
        ...(input.prompt !== undefined && { prompt: input.prompt }),
        title,
        body,
        labels,
        assignees,
        ...(Object.keys(choices).length > 0 && { choices }),
      },
      signal,
    );
  }

  return {
    loadDraftContext,
    async draftIssue(requester, connectionId, input, signal) {
      const context = await loadDraftContext(requester, connectionId, input, signal);
      return workItemDrafter(requester, context, signal);
    },
    draftIssueField,
  };
}
