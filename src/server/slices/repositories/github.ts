import type { IssueRowDto } from '../../../shared/slices/issues/schemas.js';
import { ISSUE_BODY_MAX_LENGTH } from '../../../shared/slices/issues/constants.js';
import type { PullRequestRowDto } from '../../../shared/slices/pull-requests/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { record } from '../../core/provider/http.js';
import { neutralizeGitHubText } from '../../core/security/text-neutralizer.js';
import {
  account,
  createProviderClient,
  disabled,
  encoded,
  id,
  invalid,
  list,
  numeric,
  optionalText,
  person,
  pullOrigin,
  text,
  type RecordValue,
} from './client.js';
import { GITHUB_DOTCOM_API_ORIGIN, GITHUB_PAGE_SIZE } from './constants.js';
import type {
  IssueChanges,
  IssueEdit,
  RepositoryAccess,
  RepositoryProvider,
} from './types.js';

const receiptSuffix = /\r?\n\r?\n<!-- software-factory:(?:issue|brainstorm):[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12} -->\s*$/;

function description(data: RecordValue) {
  return optionalText(data['body']).replace(receiptSuffix, '');
}

function editedDescription(data: RecordValue, content: string) {
  const body = content + (optionalText(data['body']).match(receiptSuffix)?.[0] ?? '');
  if (Array.from(body).length > ISSUE_BODY_MAX_LENGTH) {
    throw new ApiFailure('INVALID_REQUEST', undefined, [{ field: 'body', code: 'TOO_LONG' }]);
  }
  return body;
}

function listFailure(error: unknown): never {
  if (error instanceof ApiFailure && error.code === 'NOT_FOUND') {
    throw new ApiFailure('ACCESS_DENIED');
  }
  throw error;
}

function issueCloseReason(value: unknown): IssueRowDto['closeReason'] {
  if (
    value === undefined ||
    value === null ||
    value === 'completed' ||
    value === 'not_planned' ||
    value === 'reopened'
  ) {
    return value;
  }
  throw invalid();
}

/** Creates a {@link RepositoryProvider} backed by the GitHub.com or GitHub Enterprise REST API. */
export function createGitHubProvider(
  connection: RepositoryAccess,
  token: string,
  fetcher: typeof fetch,
): RepositoryProvider {
  const { target } = connection;
  const origin =
    target.host === 'github.com' ? GITHUB_DOTCOM_API_ORIGIN : `https://api.${target.host}`;
  const site = `https://${target.host}/${[target.scope, target.name].map(encoded).join('/')}`;
  const git = `/repositories/${encoded(connection.repositoryId)}`;
  const client = createProviderClient(origin, token, fetcher, 'github');

  const paged = (path: string) =>
    client.pages(
      (page) =>
        `${path}${path.includes('?') ? '&' : '?'}per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
      list,
      (_length, next) => next,
    );

  function issueRow(data: RecordValue): IssueRowDto {
    if (data['pull_request']) throw new ApiFailure('NOT_FOUND');
    const key = id(data['number']);
    const state = data['state'];
    if (state !== 'open' && state !== 'closed') throw invalid();
    const closeReason = issueCloseReason(data['state_reason']);
    return {
      key,
      state,
      ...(closeReason !== undefined && { closeReason }),
      title: text(data['title']),
      url: `${site}/issues/${key}`,
      author: person(data['user']),
      createdAt: text(data['created_at']),
      assignees: list(data['assignees']).map(account),
      revision: text(data['updated_at']),
      linkedPr: null,
      launch: disabled,
    };
  }

  function labels(data: RecordValue): string[] {
    return list(data['labels']).map((label) => text(label['name']));
  }

  function normalizeWorkItemChanges(changes: IssueChanges): IssueChanges {
    return {
      ...(changes.title !== undefined && { title: neutralizeGitHubText(changes.title.trim()) }),
      ...(changes.body !== undefined && { body: neutralizeGitHubText(changes.body) }),
      ...(changes.labels !== undefined && { labels: [...changes.labels] }),
      ...(changes.assignees !== undefined && { assignees: [...changes.assignees] }),
    };
  }

  async function issueEditFrom(data: RecordValue): Promise<IssueEdit> {
    const issue = issueRow(data);
    if (issue.state !== 'open') return { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' };
    const [labelPage, assigneePage] = await Promise.all([
      client
        .pages(
          (page) => `${git}/labels?per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
          list,
          (length, next) => length === GITHUB_PAGE_SIZE && next,
        )
        .catch(() => null),
      client
        .pages(
          (page) => `${git}/assignees?per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
          list,
          (length, next) => length === GITHUB_PAGE_SIZE && next,
        )
        .catch(() => null),
    ]);
    const fields: Extract<IssueEdit, { available: true }>['fields'] = [
      { name: 'title', required: true, generation: 'available', value: issue.title },
      {
        name: 'description',
        required: false,
        generation: 'available',
        value: { format: 'markdown', content: description(data) },
      },
    ];
    if (labelPage) {
      fields.push({
        name: 'labels',
        required: false,
        generation: 'available',
        value: labels(data),
        options: labelPage.map((label) => text(label['name'])),
      });
    }
    if (assigneePage) {
      fields.push({
        name: 'assignees',
        required: false,
        generation: 'unavailable',
        value: issue.assignees,
        options: assigneePage.map(account),
      });
    }
    return {
      available: true,
      revision: issue.revision as string,
      fields,
    };
  }

  async function changeState(path: string, current: IssueRowDto, state: 'open' | 'closed') {
    if (current.state === state) throw new ApiFailure('ISSUE_CHANGED');
    const saved = issueRow(record((await client.request(path, { method: 'PATCH', body: { state }, conflictIsChanged: true })).data));
    if (saved.key !== current.key || saved.state !== state) throw new ApiFailure('PROVIDER_ERROR');
    return saved;
  }

  function matches(changes: IssueChanges, data: RecordValue): boolean {
    const canonical = normalizeWorkItemChanges(changes);
    const issue = issueRow(data);
    if (changes.state) return issue.state === changes.state;
    if (issue.state !== 'open') return false;
    if (canonical.title !== undefined && canonical.title !== issue.title) return false;
    if (canonical.body !== undefined && canonical.body !== description(data)) return false;
    if (canonical.labels !== undefined) {
      const current = labels(data);
      if (
        current.length !== canonical.labels.length ||
        current.some((label) => !canonical.labels?.includes(label))
      ) {
        return false;
      }
    }
    if (canonical.assignees !== undefined) {
      const current = issue.assignees.map(({ id: personId }) => personId);
      if (
        current.length !== canonical.assignees.length ||
        current.some((personId) => !canonical.assignees?.includes(personId))
      ) {
        return false;
      }
    }
    return true;
  }

  function pullRow(data: RecordValue): PullRequestRowDto {
    const state = data['state'];
    if (state !== 'open' && state !== 'closed') throw invalid();
    const author = person(data['user']);
    const key = id(data['number']);
    const head = record(data['head']);
    return {
      key,
      title: text(data['title']),
      url: `${site}/pull/${key}`,
      sourceBranch: text(head['ref']),
      targetBranch: text(record(data['base'])['ref']),
      state: state === 'open' ? 'active' : data['merged_at'] ? 'merged' : 'closed',
      draft: data['draft'] === true,
      author,
      origin: pullOrigin(author, connection.subject),
      session: null,
    };
  }

  return {
    async issues() {
      const rows = await paged(`${git}/issues?state=all`).catch(listFailure);
      return rows.filter((entry) => !entry['pull_request']).map(issueRow);
    },
    async pullRequests() {
      return (await paged(`${git}/pulls?state=all`).catch(listFailure)).map(pullRow);
    },
    async issue(key, limit, cursor) {
      numeric(key);
      const path = `${git}/issues/${key}`;
      const data = record((await client.get(path)).data);
      const issue = issueRow(data);
      const [comments, edit] = await Promise.all([
        client.get(`${path}/comments?per_page=${limit}&page=${cursor === null ? 1 : numeric(cursor)}`),
        issueEditFrom(data),
      ]);
      return {
        issue,
        description: { format: 'markdown', content: description(data) },
        edit,
        fields: [],
        related: [],
        comments: {
          items: list(comments.data).map((row) => ({
            id: id(row['id']),
            author: person(row['user']),
            createdAt: text(row['created_at']),
            body: { format: 'markdown', content: optionalText(row['body']) },
          })),
          nextCursor: comments.next ? String(Number(cursor ?? '1') + 1) : null,
        },
      };
    },
    async editWorkItem(key) {
      numeric(key);
      return issueEditFrom(record((await client.get(`${git}/issues/${key}`)).data));
    },
    normalizeWorkItemChanges,
    async updateWorkItem(key, expectedRevision, changes) {
      numeric(key);
      const canonical = normalizeWorkItemChanges(changes);
      const path = `${git}/issues/${key}`;
      const current = record((await client.get(path)).data);
      const currentIssue = issueRow(current);
      if (currentIssue.key !== key || currentIssue.revision !== expectedRevision) {
        throw new ApiFailure('ISSUE_CHANGED');
      }
      if (changes.state) return changeState(path, currentIssue, changes.state);
      if (currentIssue.state !== 'open') throw new ApiFailure('ISSUE_CHANGED');
      const edit = await issueEditFrom(current);
      if (!edit.available) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const labelNames = edit.fields.find((field) => field.name === 'labels');
      const assigneeNames = edit.fields.find((field) => field.name === 'assignees');
      const failField = (field: string, code: string): never => {
        throw new ApiFailure('INVALID_REQUEST', undefined, [{ field, code }]);
      };
      if (
        canonical.labels?.some(
          (name) => labelNames?.name !== 'labels' || !labelNames.options.includes(name),
        )
      ) {
        failField('labels', 'UNKNOWN_OPTION');
      }
      if (
        canonical.assignees?.some(
          (selected) =>
            assigneeNames?.name !== 'assignees' ||
            !assigneeNames.options.some(({ id: optionId }) => optionId === selected),
        )
      ) {
        failField('assignees', 'UNKNOWN_OPTION');
      }
      const body: Record<string, unknown> = {};
      if (canonical.title !== undefined) body['title'] = canonical.title;
      if (canonical.body !== undefined) body['body'] = editedDescription(current, canonical.body);
      if (canonical.labels !== undefined) body['labels'] = canonical.labels;
      if (canonical.assignees !== undefined) {
        body['assignees'] = canonical.assignees.map((selected) => {
          const option =
            assigneeNames?.name === 'assignees'
              ? assigneeNames.options.find(({ id: optionId }) => optionId === selected)
              : undefined;
          if (!option) return failField('assignees', 'UNKNOWN_OPTION');
          return option.displayName;
        });
      }
      const updated = record(
        (await client.request(path, { method: 'PATCH', body, conflictIsChanged: true })).data,
      );
      const row = issueRow(updated);
      if (row.state !== 'open' || !matches(canonical, updated)) {
        throw new ApiFailure('PROVIDER_ERROR');
      }
      return row;
    },
    async findUpdatedWorkItem(key, changes) {
      numeric(key);
      const current = record((await client.get(`${git}/issues/${key}`)).data);
      return matches(changes, current) && issueRow(current).key === key ? issueRow(current) : null;
    },
  };
}
