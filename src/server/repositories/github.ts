import { ApiFailure } from '../http/problems.js';
import { record } from '../provider-http.js';
import {
  account, createProviderClient, disabled, encoded, id, invalid, list, numeric, optionalText, person, pullOrigin, text,
  type RecordValue,
} from './client.js';
import type { IssueRow, PullRequestRow, RepositoryAccess, RepositoryProvider } from './provider.js';

function listFailure(error: unknown): never {
  if (error instanceof ApiFailure && error.code === 'NOT_FOUND') throw new ApiFailure('ACCESS_DENIED');
  throw error;
}

function issueCloseReason(value: unknown): IssueRow['closeReason'] {
  if (value === undefined || value === null || value === 'completed' || value === 'not_planned' || value === 'reopened') return value;
  throw invalid();
}

export function createGitHubProvider(connection: RepositoryAccess, token: string, fetcher: typeof fetch): RepositoryProvider {
  const { target } = connection;
  const origin = target.host === 'github.com' ? 'https://api.github.com' : `https://api.${target.host}`;
  const site = `https://${target.host}/${[target.scope, target.name].map(encoded).join('/')}`;
  const git = `/repositories/${encoded(connection.repositoryId)}`;
  const client = createProviderClient(origin, token, fetcher);

  const paged = (path: string) => client.pages(
    (page) => `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, list, (_length, next) => next,
  );

  function issueRow(data: RecordValue): IssueRow {
    if (data['pull_request']) throw new ApiFailure('NOT_FOUND');
    const key = id(data['number']);
    const state = data['state'];
    if (state !== 'open' && state !== 'closed') throw invalid();
    const closeReason = issueCloseReason(data['state_reason']);
    return { key, state, ...(closeReason !== undefined && { closeReason }),
      title: text(data['title']), url: `${site}/issues/${key}`, author: person(data['user']),
      createdAt: text(data['created_at']), assignees: list(data['assignees']).map(account),
      revision: text(data['updated_at']), taskId: null, linkedPr: null, launch: disabled };
  }

  function pullRow(data: RecordValue): PullRequestRow {
    const state = data['state'];
    if (state !== 'open' && state !== 'closed') throw invalid();
    const author = person(data['user']);
    const key = id(data['number']);
    const head = record(data['head']);
    return {
      key, title: text(data['title']), url: `${site}/pull/${key}`,
      sourceBranch: text(head['ref']), targetBranch: text(record(data['base'])['ref']),
      state: state === 'open' ? 'active' : data['merged_at'] ? 'merged' : 'closed',
      draft: data['draft'] === true, author, origin: pullOrigin(author, connection.subject),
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
      const comments = await client.get(`${path}/comments?per_page=${limit}&page=${cursor === null ? 1 : numeric(cursor)}`);
      return {
        issue, description: { format: 'markdown', content: optionalText(data['body']) }, fields: [], related: [],
        comments: {
          items: list(comments.data).map((row) => ({
            id: id(row['id']), author: person(row['user']), createdAt: text(row['created_at']),
            body: { format: 'markdown', content: optionalText(row['body']) },
          })),
          nextCursor: comments.next ? String(Number(cursor ?? '1') + 1) : null,
        },
      };
    },
  };
}
