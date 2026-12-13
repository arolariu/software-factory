import { ApiFailure } from '../http/problems.js';
import { domainOperation } from '../telemetry/domain.js';
import { classifyProviderOperation, rateLimitFailure, record, recordProviderResponse } from '../provider-http.js';
import { neutralizeGitHubText } from '../runs/instructions.js';
import {
  createProviderClient, disabled, encoded, id, invalid, list, maxPages, numeric, optionalText, person, pullOrigin, text,
  type RecordValue,
} from './client.js';
import type { IssueRow, PullRequestRow, RepositoryAccess, RepositoryProvider } from './provider.js';
import type { IssueChanges, IssueEdit } from './provider.js';

const version = 'api-version=7.1';
const pageSize = 100;
const safeHtml = (value: string) => value
  .replace(/&(?!amp;|lt;|gt;|quot;|#39;)/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;')
  .replace(/@(?!\u200b)/g, '@\u200b');

const normalizeAzureChanges = (changes: IssueChanges): IssueChanges => ({
  ...(changes.title !== undefined && { title: neutralizeGitHubText(changes.title.trim()) }),
  ...(changes.body !== undefined && { body: safeHtml(changes.body) }),
  ...(changes.labels !== undefined && { labels: [...changes.labels] }),
  ...(changes.assignees !== undefined && { assignees: [...changes.assignees] }),
});

function commentFormat(value: unknown): 'markdown' | 'html' | 'text' {
  if (value === 'markdown' || value === 'html') return value;
  return 'text';
}

export function createAzureDevOpsProvider(connection: RepositoryAccess, token: string, fetcher: typeof fetch): RepositoryProvider {
  const { target } = connection;
  const site = `https://${target.host}/${[target.scope, target.project, '_git', target.name]
    .filter((part): part is string => part !== null).map(encoded).join('/')}`;
  const projectPath = `/${encoded(target.scope)}/${encoded(connection.scope)}/_apis`;
  const git = `${projectPath}/git/repositories/${encoded(connection.repositoryId)}`;
  const client = createProviderClient('https://dev.azure.com', token, (input, init) =>
    domainOperation('provider.azure.request', {}, async () => {
      const operation = classifyProviderOperation(init?.method ?? 'GET', String(input));
      const response = await fetcher(input, init);
      const limited = rateLimitFailure(response);
      recordProviderResponse('azure_devops', operation, response.status, limited !== undefined, limited?.retryAfter);
      return response;
    }, (response) => !response.ok));

  const states = new Map<string, Promise<Map<string, string>>>();
  function stateCategory(type: string, state: string) {
    const pending = states.get(type) ?? client.get(`${projectPath}/wit/workitemtypes/${encoded(type)}/states?${version}`)
      .then(({ data }) => new Map(list(record(data)['value']).map((row) => [text(row['name']), text(row['category'])])))
      .catch((error: unknown) => { states.delete(type); throw error; });
    states.set(type, pending);
    return pending.then((categories) => {
      const category = categories.get(state);
      if (!category) throw invalid();
      return category;
    });
  }

  async function issueRow(data: RecordValue): Promise<IssueRow> {
    const fields = record(data['fields']);
    if (fields['System.TeamProject'] !== target.project) throw new ApiFailure('NOT_FOUND');
    const category = await stateCategory(text(fields['System.WorkItemType']), text(fields['System.State']));
    const key = id(data['id']);
    const assigned = person(fields['System.AssignedTo']);
    const closeReason = category === 'Completed' ? 'completed' : category === 'Removed' ? 'not_planned' : undefined;
    return {
      key, title: text(fields['System.Title']), url: `https://dev.azure.com/${encoded(target.scope)}/${encoded(target.project ?? '')}/_workitems/edit/${key}`,
      state: category === 'Completed' || category === 'Removed' ? 'closed' : 'open', ...(closeReason && { closeReason }),
      author: person(fields['System.CreatedBy']), createdAt: text(fields['System.CreatedDate']),
      assignees: assigned ? [assigned] : [], revision: id(data['rev']), taskId: null, linkedPr: null, launch: disabled,
    };
  }

  async function issueEditFrom(data: RecordValue): Promise<IssueEdit> {
    const issue = await issueRow(data);
    if (issue.state !== 'open') return { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' };
    return {
      available: true,
      revision: issue.revision as string,
      fields: [
        { name: 'title', required: true, generation: 'available', value: issue.title },
        {
          name: 'description', required: false, generation: 'available',
          value: { format: 'html', content: optionalText(record(data['fields'])['System.Description']) },
        },
      ],
    };
  }

  function matches(changes: IssueChanges, data: RecordValue): boolean {
    const canonical = normalizeAzureChanges(changes);
    const fields = record(data['fields']);
    if (canonical.title !== undefined && canonical.title !== fields['System.Title']) return false;
    if (canonical.body !== undefined && canonical.body !== optionalText(fields['System.Description'])) return false;
    return true;
  }

  function pullRow(data: RecordValue): PullRequestRow {
    const state = data['status'];
    if (state !== 'active' && state !== 'completed' && state !== 'abandoned') throw invalid();
    const author = person(data['createdBy']);
    const key = id(data['pullRequestId']);
    return {
      key, title: text(data['title']), url: `${site}/pullrequest/${key}`,
      sourceBranch: text(data['sourceRefName']), targetBranch: text(data['targetRefName']),
      state: state === 'active' ? 'active' : state === 'completed' ? 'merged' : 'closed',
      draft: data['isDraft'] === true, author, origin: pullOrigin(author, connection.subject),
      session: null,
    };
  }

  return {
    async issues() {
      const rows: IssueRow[] = [];
      let after = 0;
      for (let page = 1; page <= maxPages; page++) {
        const selected = await client.get(`${projectPath}/wit/wiql?${version}&$top=${pageSize}`, {
          query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject]=@project AND [System.Id]>${after} ORDER BY [System.Id]`,
        });
        const ids = list(record(selected.data)['workItems']).map((item) => numeric(id(item['id'])));
        if (ids.length === 0) return rows;
        const wanted = new Set(ids);
        for (const next of ids) {
          if (next <= after) throw invalid();
          after = next;
        }
        const data = list(record((await client.get(`${projectPath}/wit/workitems?${version}&ids=${ids.join(',')}`)).data)['value']);
        for (const item of data) if (!wanted.delete(numeric(id(item['id'])))) throw invalid();
        if (wanted.size !== 0) throw new ApiFailure('ACCESS_UNVERIFIED');
        rows.push(...await Promise.all(data.map(issueRow)));
        if (ids.length < pageSize) return rows;
      }
      throw new ApiFailure('ACCESS_UNVERIFIED');
    },
    async pullRequests() {
      const rows = await client.pages(
        (page) => `${git}/pullrequests?${version}&searchCriteria.status=all&$top=${pageSize}&$skip=${(page - 1) * pageSize}`,
        (data) => list(record(data)['value']), (length) => length === pageSize,
      );
      return rows.map(pullRow);
    },
    async issue(key, limit, cursor) {
      numeric(key);
      const path = `${projectPath}/wit/workitems/${key}`;
      const data = record((await client.get(`${path}?${version}`)).data);
      const issue = await issueRow(data);
      const continuation = cursor === null ? '' : `&continuationToken=${encoded(cursor)}`;
      const comments = record((await client.get(`${path}/comments?api-version=7.1-preview.4&$top=${limit}${continuation}`)).data);
      return {
        issue, description: { format: 'html', content: optionalText(record(data['fields'])['System.Description']) },
        edit: await issueEditFrom(data),
        fields: [], related: [],
        comments: {
          items: list(comments['comments']).map((row) => ({
            id: id(row['id']), author: person(row['createdBy']), createdAt: text(row['createdDate']),
            body: { format: commentFormat(row['format']), content: optionalText(row['text']) },
          })),
          nextCursor: optionalText(comments['continuationToken']) || null,
        },
      };
    },
    async editWorkItem(key) {
      numeric(key);
      return issueEditFrom(record((await client.get(`${projectPath}/wit/workitems/${key}?${version}`)).data));
    },
    normalizeWorkItemChanges: normalizeAzureChanges,
    async updateWorkItem(key, expectedRevision, changes) {
      numeric(key);
      const canonical = normalizeAzureChanges(changes);
      const path = `${projectPath}/wit/workitems/${key}`;
      const current = record((await client.get(`${path}?${version}`)).data);
      const row = await issueRow(current);
      if (row.state !== 'open' || row.revision !== expectedRevision) throw new ApiFailure('ISSUE_CHANGED');
      const operations: Record<string, unknown>[] = [
        { op: 'test', path: '/rev', value: Number(expectedRevision) },
      ];
      if (canonical.title !== undefined) operations.push({
        op: 'replace', path: '/fields/System.Title', value: canonical.title,
      });
      if (canonical.body !== undefined) operations.push({
        op: 'add', path: '/fields/System.Description', value: canonical.body,
      });
      if (canonical.labels !== undefined || canonical.assignees !== undefined) {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
      const updated = record((await client.request(`${path}?${version}`, {
        method: 'PATCH',
        body: operations,
        headers: { 'Content-Type': 'application/json-patch+json' },
        conflictIsChanged: true,
      })).data);
      const fresh = await issueRow(updated);
      if (fresh.state !== 'open' || !matches(canonical, updated)) throw new ApiFailure('PROVIDER_ERROR');
      return fresh;
    },
    async findUpdatedWorkItem(key, changes) {
      numeric(key);
      const current = record((await client.get(`${projectPath}/wit/workitems/${key}?${version}`)).data);
      const row = await issueRow(current);
      return row.state === 'open' && matches(changes, current) ? row : null;
    },
  };
}
