import type { ApiDto } from '../../shared/api/schemas.js';
import { issueStatusLabels, workflowStatusFromLabels } from '../../shared/api/issue-actions.js';
import { ApiFailure, PartialWriteFailure } from '../http/problems.js';
import { publicHttpsUrl, record } from '../provider-http.js';
import { createGitHubRest, lookup, payload } from '../runs/github/rest.js';
import { neutralizeGitHubText } from '../runs/instructions.js';
import {
  account, createProviderClient, disabled, encoded, id, invalid, list, numeric, optionalText, person, pullOrigin, text,
  unloadedChecks, type RecordValue,
} from './client.js';
import type {
  CheckRow, IssueRow, PullRequestRow, RepositoryAccess, RepositoryIssueEffect, RepositoryProvider,
} from './provider.js';
import Type, { type Static } from 'typebox';

const ciForbidden = { available: false, reasonCode: 'CHECKS_NOT_PERMITTED' } as const;
const failedConclusions = ['failure', 'cancelled', 'timed_out', 'action_required'];
const issueActionUnavailable = { available: false, reasonCode: 'ISSUES_NOT_PERMITTED' } as const;
const installation = Type.Object({
  id: Type.Integer({ minimum: 1 }),
  account: Type.Object({ id: Type.Integer({ minimum: 1 }) }),
  permissions: Type.Optional(Type.Object({ issues: Type.Optional(Type.String()) })),
});
const issueActionDetail = Type.Object({
  number: Type.Integer({ minimum: 1 }), id: Type.Integer({ minimum: 1 }), html_url: Type.String({ minLength: 1 }),
  state: Type.Enum(['open', 'closed']), state_reason: Type.Optional(Type.Union([
    Type.Enum(['completed', 'not_planned', 'duplicate', 'reopened']), Type.Null(),
  ])),
  title: Type.String(), body: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  created_at: Type.String(), updated_at: Type.String(), user: Type.Unknown(),
  assignees: Type.Optional(Type.Union([Type.Array(Type.Unknown()), Type.Null()])),
  labels: Type.Optional(Type.Array(Type.Object({ name: Type.String() }))), pull_request: Type.Optional(Type.Unknown()),
});
const commentList = Type.Array(Type.Object({
  id: Type.Integer({ minimum: 1 }), body: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  user: Type.Optional(Type.Union([Type.Object({ id: Type.Integer({ minimum: 1 }) }), Type.Null()])),
}));
const identified = Type.Object({ id: Type.Integer({ minimum: 1 }) });
const label = Type.Object({ name: Type.String() });

function listFailure(error: unknown): never {
  if (error instanceof ApiFailure && error.code === 'NOT_FOUND') throw new ApiFailure('ACCESS_DENIED');
  throw error;
}

async function checkSource<T>(pending: Promise<T>) {
  try {
    return { status: 'fulfilled', value: await pending } as const;
  } catch (error) {
    if (error instanceof ApiFailure && error.code === 'ACCESS_DENIED') throw error;
    return { status: 'rejected', reason: error } as const;
  }
}

function runState(run: RecordValue): CheckRow['state'] {
  if (run['status'] !== 'completed') return 'pending';
  if (run['conclusion'] === 'success') return 'passed';
  return failedConclusions.includes(String(run['conclusion'])) ? 'failed' : 'not_run';
}

function statusState(state: unknown): CheckRow['state'] {
  if (state === 'success') return 'passed';
  if (state === 'failure' || state === 'error') return 'failed';
  return state === 'pending' ? 'pending' : 'unknown';
}

function checkRows(runs: RecordValue[], statuses: RecordValue[]): CheckRow[] {
  const rows: CheckRow[] = runs.map((run) => ({
    id: `run:${id(run['id'])}`, name: text(run['name']), url: publicHttpsUrl(run['html_url']), state: runState(run),
  }));
  const seen = new Set<string>();
  for (const entry of statuses) {
    const name = text(entry['context']);
    if (seen.has(name)) continue;
    seen.add(name);
    rows.push({ id: `status:${id(entry['id'])}`, name, url: publicHttpsUrl(entry['target_url']), state: statusState(entry['state']) });
  }
  return rows;
}

export function createGitHubProvider(connection: RepositoryAccess, token: string, fetcher: typeof fetch): RepositoryProvider {
  const { target } = connection;
  const origin = target.host === 'github.com' ? 'https://api.github.com' : `https://api.${target.host}`;
  const site = `https://${target.host}/${[target.scope, target.name].map(encoded).join('/')}`;
  const git = `/repositories/${encoded(connection.repositoryId)}`;
  const client = createProviderClient(origin, token, fetcher);
  const rest = createGitHubRest({ token, fetcher, origin });
  const repo = `/repos/${encoded(target.scope)}/${encoded(target.name)}`;

  const paged = (path: string, read = list, optionalCi = false) => client.pages(
    (page) => `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, read, (_length, next) => next, optionalCi,
  );

  function issueRow(data: RecordValue): IssueRow {
    if (data['pull_request']) throw new ApiFailure('NOT_FOUND');
    const key = id(data['number']);
    const state = data['state'];
    if (state !== 'open' && state !== 'closed') throw invalid();
    const labels = data['labels'] === undefined ? [] : list(data['labels']).map((label) => text(label['name']));
    return { key, state, title: text(data['title']), url: `${site}/issues/${key}`, author: person(data['user']),
      createdAt: text(data['created_at']), assignees: list(data['assignees']).map(account),
      revision: text(data['updated_at']), taskId: null, linkedPr: null, launch: disabled,
      workflowStatus: workflowStatusFromLabels(labels), triage: disabled };
  }

  function actionIssueRow(data: Static<typeof issueActionDetail>): IssueRow {
    const labels = (data.labels ?? []).map(({ name }) => name);
    const url = publicHttpsUrl(data.html_url);
    if (url === null) throw invalid();
    return {
      key: String(data.number), state: data.state, title: data.title, url,
      author: data.user === null ? null : person(record(data.user)), createdAt: data.created_at,
      assignees: (data.assignees ?? []).map((value) => account(record(value))),
      revision: data.updated_at, taskId: null, linkedPr: null, launch: disabled,
      workflowStatus: workflowStatusFromLabels(labels), triage: { available: true },
    };
  }

  async function actionIssue(issueKey: string) {
    numeric(issueKey);
    const issue = payload(issueActionDetail, (await rest.request('GET', `${repo}/issues/${issueKey}`)).data);
    if (issue.pull_request) throw new ApiFailure('NOT_FOUND');
    return issue;
  }

  function assertRevision(effect: RepositoryIssueEffect, issue: Static<typeof issueActionDetail>) {
    if (issue.state !== 'open' || issue.updated_at !== effect.expectedRevision) throw new ApiFailure('ISSUE_CHANGED');
  }

  const markerFor = (id: string) => `<!-- software-factory issue-action-effect=${id} -->`;
  const partialWriteFailure = (error: unknown) => error instanceof ApiFailure
    ? new PartialWriteFailure(error.code, error.retryAfter, error.fields, error.existingId)
    : new PartialWriteFailure('PROVIDER_ERROR');

  async function readIssueActionCapability() {
    const { items, complete } = await rest.paginate('/user/installations', { maxPages: 10, key: 'installations' });
    const installations = payload(Type.Array(installation), items);
    const matching = installations.find(({ account }) => String(account.id) === connection.scope);
    if (matching?.permissions?.issues === 'write') return { available: true } as const;
    if (!complete && matching === undefined) throw new ApiFailure('ACCESS_UNVERIFIED');
    return issueActionUnavailable;
  }

  async function ensureStatusLabels() {
    const colors = { backlog: '6f42c1', todo: '1d76db', 'in-review': '0e8a16' };
    for (const [status, name] of Object.entries(issueStatusLabels)) {
      const existing = await lookup(rest.request('GET', `${repo}/labels/${encodeURIComponent(name)}`));
      if (existing !== null) {
        payload(label, existing.data);
        continue;
      }
      try {
        payload(label, (await rest.request('POST', `${repo}/labels`, {
          body: { name, color: colors[status as keyof typeof colors], description: 'Software Factory issue workflow status' },
        })).data);
      } catch (error) {
        // A concurrent creator may win the same label name. Only exact confirmation makes this a success.
        if (!(error instanceof ApiFailure) || error.code !== 'INVALID_REQUEST') throw error;
        payload(label, (await rest.request('GET', `${repo}/labels/${encodeURIComponent(name)}`)).data);
      }
    }
  }

  async function issueCommentState(issueNumber: number, markerText: string, since: number) {
    const { items, complete } = await rest.paginate(`${repo}/issues/${issueNumber}/comments`, {
      query: { since: new Date(since - 300_000).toISOString() }, maxPages: 3,
    });
    const comments = payload(Type.Array(commentList.items), items);
    return {
      found: comments.some(({ body, user }) => user?.id !== undefined && String(user.id) === connection.subject &&
        body?.includes(markerText)),
      complete,
    };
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
      checks: unloadedChecks(head['sha']), session: null,
    };
  }

  return {
    async issues() {
      const rows = await paged(`${git}/issues?state=all`).catch(listFailure);
      const issues = rows.filter((entry) => !entry['pull_request']).map(issueRow);
      const capability = await readIssueActionCapability().catch(() => issueActionUnavailable);
      return issues.map((issue) => ({ ...issue, triage: capability }));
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
    async checks(key, revision) {
      numeric(key);
      const item = record((await client.get(`${git}/pulls/${key}`)).data);
      const head = text(record(item['head'])['sha']);
      if (head !== revision) throw new ApiFailure('PR_REVISION_CHANGED');
      const withheld = (availability: Extract<ApiDto<'checks'>['availability'], { available: false }>): ApiDto<'checks'> =>
        ({ headRevision: head, availability, passed: null, total: null, items: null });
      try {
        const commit = `${git}/commits/${encoded(head)}`;
        const [runPage, statusPage] = await Promise.all([
          checkSource(paged(`${commit}/check-runs`, (data) => list(record(data)['check_runs']), true)),
          checkSource(paged(`${commit}/statuses`, list, true)),
        ]);
        if (runPage.status === 'rejected') throw runPage.reason;
        if (statusPage.status === 'rejected') throw statusPage.reason;
        const details = checkRows(runPage.value, statusPage.value);
        return { headRevision: head, availability: { available: true }, passed: details.filter((row) => row.state === 'passed').length,
          total: details.length, items: { items: details, nextCursor: null } };
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'ACCESS_UNVERIFIED') {
          return withheld({ available: false, reasonCode: 'CHECKS_INCOMPLETE' });
        }
        if (error instanceof ApiFailure && ['CAPABILITY_UNAVAILABLE', 'NOT_FOUND'].includes(error.code)) return withheld(ciForbidden);
        throw error;
      }
    },
    issueActionCapability: readIssueActionCapability,
    async applyIssueAction(effect) {
      if (effect.stage === 'duplicate_comment_confirmed') {
        if (effect.plan.kind !== 'close' || effect.plan.duplicateOf === null) throw new ApiFailure('PROVIDER_ERROR');
        const issue = await actionIssue(effect.issueKey);
        const comments = await issueCommentState(issue.number, markerFor(effect.id), effect.reservedAt);
        if (!comments.found) throw new ApiFailure('PROVIDER_ERROR');
        if (issue.state === 'closed') {
          if (issue.state_reason !== effect.plan.reason) throw new ApiFailure('PROVIDER_ERROR');
          return { providerRef: `${issue.id}#${issue.number}`, issue: actionIssueRow(issue) };
        }
        const updated = payload(issueActionDetail, (await rest.request('PATCH', `${repo}/issues/${effect.issueKey}`, {
          body: { state: 'closed', state_reason: effect.plan.reason },
        })).data);
        if (updated.pull_request) throw new ApiFailure('PROVIDER_ERROR');
        return { providerRef: `${updated.id}#${updated.number}`, issue: actionIssueRow(updated) };
      }
      let issue = await actionIssue(effect.issueKey);
      assertRevision(effect, issue);
      let updated: Static<typeof issueActionDetail>;
      if (effect.plan.kind === 'set_status') {
        await ensureStatusLabels();
        issue = await actionIssue(effect.issueKey);
        assertRevision(effect, issue);
        let writesStarted = false;
        try {
          const reservedByNormalizedName = new Map(
            Object.values(issueStatusLabels).map((name) => [name.toLocaleLowerCase(), name]),
          );
          const selected = effect.plan.label.toLocaleLowerCase();
          for (const label of issue.labels ?? []) {
            const normalized = label.name.toLocaleLowerCase();
            if (normalized === selected || !reservedByNormalizedName.has(normalized)) continue;
            writesStarted = true;
            try {
              await rest.request('DELETE', `${repo}/issues/${effect.issueKey}/labels/${encodeURIComponent(label.name)}`);
            } catch (error) {
              if (error instanceof ApiFailure && error.code === 'NOT_FOUND') continue;
              throw error;
            }
          }
          writesStarted = true;
          await rest.request('POST', `${repo}/issues/${effect.issueKey}/labels`, {
            body: { labels: [effect.plan.label] },
          });
          updated = await actionIssue(effect.issueKey);
          const labels = (updated.labels ?? []).map(({ name }) => name);
          const reserved = labels.filter((name) => reservedByNormalizedName.has(name.toLocaleLowerCase()));
          if (updated.state !== 'open' || reserved.length !== 1 || reserved[0]?.toLocaleLowerCase() !== selected) {
            throw new ApiFailure('PROVIDER_ERROR');
          }
        } catch (error) {
          if (writesStarted && (!(error instanceof ApiFailure) || error.code !== 'RATE_LIMITED')) {
            throw partialWriteFailure(error);
          }
          throw error;
        }
      } else {
        let commentCreated = false;
        if (effect.plan.duplicateOf !== null) {
          if (effect.plan.duplicateOf === Number(effect.issueKey)) throw new ApiFailure('INVALID_REQUEST');
          await actionIssue(String(effect.plan.duplicateOf));
        }
        issue = await actionIssue(effect.issueKey);
        assertRevision(effect, issue);
        if (effect.plan.duplicateOf !== null) {
          const body = `${neutralizeGitHubText(`Duplicate of #${effect.plan.duplicateOf}`)}\n\n${markerFor(effect.id)}`;
          payload(identified, (await rest.request('POST', `${repo}/issues/${effect.issueKey}/comments`, { body: { body } })).data);
          commentCreated = true;
        }
        try {
          updated = payload(issueActionDetail, (await rest.request('PATCH', `${repo}/issues/${effect.issueKey}`, {
            body: { state: 'closed', state_reason: effect.plan.reason },
          })).data);
        } catch (error) {
          // A close refusal after a confirmed comment is a partial external write, not a cleanly failed operation.
          if (commentCreated) throw partialWriteFailure(error);
          throw error;
        }
      }
      if (updated.pull_request) throw new ApiFailure('PROVIDER_ERROR');
      return { providerRef: `${updated.id}#${updated.number}`, issue: actionIssueRow(updated) };
    },
    async reconcileIssueAction(effect) {
      const issue = await actionIssue(effect.issueKey);
      const labels = (issue.labels ?? []).map(({ name }) => name);
      if (effect.plan.kind === 'set_status') {
        const reservedLabels = new Set(Object.values(issueStatusLabels).map((name) => name.toLocaleLowerCase()));
        const desired = workflowStatusFromLabels(labels) === effect.plan.status &&
          labels.filter((name) => reservedLabels.has(name.toLocaleLowerCase())).length === 1 &&
          issue.state === 'open';
        if (desired) return { state: 'confirmed' as const, providerRef: `${issue.id}#${issue.number}`, issue: actionIssueRow(issue) };
        return { state: issue.updated_at === effect.expectedRevision ? 'absent' as const : 'unknown' as const };
      }
      const closed = issue.state === 'closed' && issue.state_reason === effect.plan.reason;
      if (effect.plan.duplicateOf === null) {
        if (closed) return { state: 'confirmed' as const, providerRef: `${issue.id}#${issue.number}`, issue: actionIssueRow(issue) };
        return { state: issue.updated_at === effect.expectedRevision ? 'absent' as const : 'unknown' as const };
      }
      const comments = await issueCommentState(issue.number, markerFor(effect.id), effect.reservedAt);
      if (comments.found && closed) return {
        state: 'confirmed' as const, providerRef: `${issue.id}#${issue.number}`, issue: actionIssueRow(issue),
      };
      if (comments.found && issue.state === 'open') return { state: 'duplicate_comment_confirmed' };
      if (comments.found || !comments.complete) return { state: 'unknown' };
      return { state: issue.updated_at === effect.expectedRevision ? 'absent' as const : 'unknown' as const };
    },
  };
}
