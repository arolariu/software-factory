import Type, { type TSchema } from 'typebox';
import { ApiFailure } from '../../http/problems.js';
import { publicHttpsUrl } from '../../provider-http.js';
import { numeric } from '../../repositories/client.js';
import type { GitHubPort, IssueRef, PullFile } from '../types.js';
import { lookup, payload, type GitHubRest, type Query } from './rest.js';

const copilotLogin = 'copilot-swe-agent';
const copilotAssignee = `${copilotLogin}[bot]`;
const maxRequesterComments = 20;
const maxListedFiles = 3_000;
const maxComparedFiles = 300;

const databaseId = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const text = Type.String({ minLength: 1 });
const nullableText = Type.Optional(Type.Union([Type.String(), Type.Null()]));
const openOrClosed = Type.Enum(['open', 'closed']);
const account = Type.Object({ login: text });
const identified = Type.Object({ id: databaseId });
const issueFields = { number: databaseId, id: databaseId, html_url: text };
const issueRef = Type.Object(issueFields);
const listedIssue = Type.Object({ ...issueFields, body: nullableText, pull_request: Type.Optional(Type.Unknown()) });
const issueDetail = Type.Object({
  ...issueFields, state: openOrClosed, title: Type.String(), body: nullableText,
  assignees: Type.Optional(Type.Union([Type.Array(account), Type.Null()])), pull_request: Type.Optional(Type.Unknown()),
});
const comment = Type.Object({ id: databaseId, body: nullableText, user: Type.Optional(Type.Union([account, Type.Null()])) });
const user = Type.Object({ login: text, id: databaseId });
const repositoryDetail = Type.Object({
  id: databaseId, default_branch: text, permissions: Type.Optional(Type.Object({ push: Type.Optional(Type.Boolean()) })),
});
const requiredStatusChecks = Type.Object({
  contexts: Type.Optional(Type.Array(Type.String())),
  checks: Type.Optional(Type.Array(Type.Object({
    context: Type.String(),
    app_id: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  }))),
});
const repositoryRule = Type.Object({
  type: Type.String(),
  parameters: Type.Optional(Type.Unknown()),
});
const requiredRulesetChecks = Type.Object({
  required_status_checks: Type.Array(Type.Object({
    context: Type.String(),
    integration_id: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  })),
});
const branchDetail = Type.Object({
  commit: Type.Object({ sha: text }),
  protection: Type.Optional(Type.Union([
    Type.Object({ required_status_checks: Type.Optional(Type.Union([requiredStatusChecks, Type.Null()])) }),
    Type.Null(),
  ])),
});
const nonNegative = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const nullableCount = Type.Optional(Type.Union([nonNegative, Type.Null()]));
const pullDetail = Type.Object({
  number: databaseId, html_url: text, state: openOrClosed, merged: Type.Optional(Type.Boolean()), draft: Type.Optional(Type.Boolean()),
  title: Type.Optional(Type.String()), mergeable: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  merge_commit_sha: nullableText,
  mergeable_state: nullableText, additions: nullableCount, deletions: nullableCount, changed_files: nullableCount,
  user: Type.Optional(Type.Union([account, Type.Null()])), base: Type.Object({ ref: text, sha: Type.Optional(text) }),
  head: Type.Object({ sha: text, ref: text, repo: Type.Optional(Type.Union([identified, Type.Null()])) }),
});
const mergeResponse = Type.Object({ sha: text, merged: Type.Optional(Type.Boolean()) });
const pullFile = Type.Object({ filename: text, previous_filename: Type.Optional(Type.String()) });
const readiness = Type.Object({ node_id: text, draft: Type.Optional(Type.Boolean()) });
// A file comes with its content inlined; a directory lists its entries, and a symlink or submodule describes itself.
const contents = Type.Union([
  Type.Object({ type: Type.Literal('file'), encoding: Type.String(), content: Type.String() }),
  Type.Object({ type: Type.Enum(['symlink', 'submodule']) }), Type.Array(Type.Unknown()),
]);
const comparison = Type.Object({
  status: Type.Optional(Type.Enum(['ahead', 'behind', 'diverged', 'identical'])),
  files: Type.Optional(Type.Array(pullFile)),
});
const checkRun = Type.Object({
  name: Type.String(), status: text, conclusion: nullableText, html_url: nullableText,
  app: Type.Optional(Type.Union([Type.Object({ id: databaseId }), Type.Null()])),
});
const combinedStatus = Type.Object({
  statuses: Type.Array(Type.Object({
    context: Type.String(), state: Type.Enum(['error', 'failure', 'pending', 'success']), target_url: nullableText,
  })),
});
const workflowRun = Type.Object({
  id: databaseId, status: nullableText, conclusion: nullableText, event: Type.String(), head_sha: text, html_url: nullableText,
  pull_requests: Type.Optional(Type.Union([Type.Array(Type.Object({ number: databaseId })), Type.Null()])),
});
const installation = Type.Object({ id: databaseId, permissions: Type.Record(Type.String(), Type.String()) });
const assignable = Type.Object({ repository: Type.Object({ suggestedActors: Type.Object({
  nodes: Type.Array(Type.Object({ login: Type.String() })),
}) }) });
const closing = Type.Object({ repository: Type.Object({ pullRequest: Type.Object({ closingIssuesReferences: Type.Object({
  nodes: Type.Array(Type.Object({ number: databaseId, repository: Type.Object({ databaseId }) })),
}) }) }) });

const assignableQuery = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    suggestedActors(capabilities: [CAN_BE_ASSIGNED], first: 100) { nodes { login } }
  }
}`;
const closingQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 50) { nodes { number repository { databaseId } } }
    }
  }
}`;
const readyMutation = `mutation($pullRequestId: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) { pullRequest { isDraft } }
}`;

const refOf = ({ number, id, html_url }: { number: number; id: number; html_url: string }): IssueRef =>
  ({ number, id: String(id), url: html_url });
const changedFile = (file: { filename: string; previous_filename?: string }): PullFile =>
  ({ path: file.filename, previousPath: file.previous_filename ?? null });

export function createGitHubPort({ rest, owner, name, repoId }: {
  rest: GitHubRest; owner: string; name: string; repoId: string;
}): GitHubPort {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

  async function read<T extends TSchema>(schema: T, path: string, query: Query = {}) {
    return payload(schema, (await rest.request('GET', path, { query })).data);
  }

  async function list<T extends TSchema>(schema: T, path: string, maxPages: number, options: { query?: Query; key?: string } = {}) {
    const { items, complete } = await rest.paginate(path, { ...options, maxPages });
    return { items: payload(Type.Array(schema), items), complete };
  }

  async function post<T extends TSchema>(schema: T, path: string, body: unknown) {
    return payload(schema, (await rest.request('POST', path, { body })).data);
  }

  return {
    async viewer() {
      const data = await read(user, '/user');
      return { login: data.login, id: String(data.id) };
    },
    async repository() {
      const data = await read(repositoryDetail, base);
      return { id: String(data.id), defaultBranch: data.default_branch, canPush: data.permissions?.push === true };
    },
    async issue(issueNumber) {
      const data = await lookup(read(issueDetail, `${base}/issues/${issueNumber}`));
      if (!data || data.pull_request) return null;
      return {
        ...refOf(data), state: data.state, title: data.title, body: data.body ?? '',
        assigneeLogins: (data.assignees ?? []).map(({ login }) => login),
      };
    },
    async requesterComments(issueNumber, login) {
      const { items } = await list(comment, `${base}/issues/${issueNumber}/comments`, 5);
      return items.flatMap(({ user, body }) => user?.login === login && body ? [body] : []).slice(0, maxRequesterComments);
    },
    async createIssue({ title, body }) {
      return refOf(await post(issueRef, `${base}/issues`, { title, body }));
    },
    // A search cut off before the end of the listing proves nothing by missing the marker: only a complete search reports the
    // issue absent, and an incomplete one leaves the outcome unknown.
    async findIssueByMarker(marker, createdSince, creatorLogin) {
      const { items, complete } = await list(listedIssue, `${base}/issues`, 3, { query: {
        creator: creatorLogin, state: 'all', since: new Date(createdSince).toISOString(), sort: 'created', direction: 'desc',
      } });
      const found = items.find((item) => !item.pull_request && item.body?.includes(marker));
      if (found) return refOf(found);
      if (!complete) throw new ApiFailure('PROVIDER_ERROR');
      return null;
    },
    async addSubIssue(parentNumber, childId) {
      await rest.request('POST', `${base}/issues/${parentNumber}/sub_issues`, { body: { sub_issue_id: numeric(childId) } });
    },
    async subIssueIds(parentNumber) {
      return (await list(identified, `${base}/issues/${parentNumber}/sub_issues`, 3)).items.map(({ id }) => String(id));
    },
    async addBlockedBy(issueNumber, blockerId) {
      await rest.request('POST', `${base}/issues/${issueNumber}/dependencies/blocked_by`, { body: { issue_id: numeric(blockerId) } });
    },
    async blockedByIds(issueNumber) {
      return (await list(identified, `${base}/issues/${issueNumber}/dependencies/blocked_by`, 2)).items.map(({ id }) => String(id));
    },
    async createComment(issueNumber, body) {
      return { id: String((await post(identified, `${base}/issues/${issueNumber}/comments`, { body })).id) };
    },
    // Looks only among the comments updated since `since`, when given. As with issues, a search cut off before the end of the
    // listing proves nothing by missing the marker.
    async findCommentByMarker(issueNumber, marker, since) {
      const query: Query = since === undefined ? {} : { since: new Date(since).toISOString() };
      const { items, complete } = await list(comment, `${base}/issues/${issueNumber}/comments`, 10, { query });
      const found = items.find(({ body }) => body?.includes(marker));
      if (found) return { id: String(found.id) };
      if (!complete) throw new ApiFailure('PROVIDER_ERROR');
      return null;
    },
    async assignCopilot(issueNumber, { baseBranch, instructions, model }) {
      await rest.request('POST', `${base}/issues/${issueNumber}/assignees`, { body: {
        assignees: [copilotAssignee],
        agent_assignment: { target_repo: `${owner}/${name}`, base_branch: baseBranch, custom_instructions: instructions, model },
      } });
    },
    async unassignCopilot(issueNumber) {
      await rest.request('DELETE', `${base}/issues/${issueNumber}/assignees`, { body: { assignees: [copilotAssignee] } });
    },
    async copilotAssignable() {
      const data = payload(assignable, await rest.graphql(assignableQuery, { owner, name }));
      return data.repository.suggestedActors.nodes.some(({ login }) => login === copilotLogin);
    },
    async pull(pullNumber) {
      const data = await lookup(read(pullDetail, `${base}/pulls/${pullNumber}`));
      return data && {
        number: data.number, url: data.html_url, headSha: data.head.sha, headRef: data.head.ref,
        headRepoId: String(data.head.repo?.id ?? ''), baseRef: data.base.ref, state: data.state, merged: data.merged === true,
        draft: data.draft === true, authorLogin: data.user?.login ?? null,
        ...(data.base.sha !== undefined && { baseSha: data.base.sha }),
        ...(data.merge_commit_sha !== undefined && { mergeCommitSha: data.merge_commit_sha }),
        ...(data.title !== undefined && { title: data.title }),
        ...(data.mergeable !== undefined && { mergeable: data.mergeable }),
        ...(data.mergeable_state !== undefined && { mergeableState: data.mergeable_state }),
        ...(data.additions !== undefined && { additions: data.additions }),
        ...(data.deletions !== undefined && { deletions: data.deletions }),
        ...(data.changed_files !== undefined && { changedFiles: data.changed_files }),
      };
    },
    async pullFiles(pullNumber) {
      const { items, complete } = await list(pullFile, `${base}/pulls/${pullNumber}/files`, 30);
      return {
        files: items.map(changedFile),
        // GitHub stops listing a pull request's files at 3,000, so a listing that reaches it may be truncated.
        complete: complete && items.length < maxListedFiles,
      };
    },
    async closingIssueNumbers(pullNumber) {
      const data = payload(closing, await rest.graphql(closingQuery, { owner, name, number: pullNumber }));
      return data.repository.pullRequest.closingIssuesReferences.nodes
        .filter((node) => String(node.repository.databaseId) === repoId).map((node) => node.number);
    },
    async markReadyForReview(pullNumber) {
      const data = await read(readiness, `${base}/pulls/${pullNumber}`);
      if (data.draft === true) await rest.graphql(readyMutation, { pullRequestId: data.node_id });
    },
    async mergePull(pullNumber, { method, sha }) {
      const data = payload(mergeResponse, (await rest.request('PUT', `${base}/pulls/${pullNumber}/merge`, {
        body: { merge_method: method, sha },
      })).data);
      return { sha: data.sha };
    },
    async fileAt(path, ref) {
      const data = await lookup(read(contents, `${base}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, { ref }));
      if (!data || Array.isArray(data) || data.type !== 'file') return null;
      // GitHub inlines a file only up to 1 MB: a larger one comes with encoding "none" and no content.
      return data.encoding === 'base64' ? Buffer.from(data.content, 'base64').toString('utf8') : '';
    },
    async fileForScan(path, ref) {
      const data = await lookup(read(contents, `${base}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, { ref }));
      if (!data) return { status: 'missing' };
      if (Array.isArray(data) || data.type !== 'file' || data.encoding !== 'base64') return { status: 'unavailable' };
      return { status: 'text', text: Buffer.from(data.content, 'base64').toString('utf8') };
    },
    async branch(ref) {
      const data = await lookup(read(branchDetail, `${base}/branches/${encodeURIComponent(ref)}`));
      if (!data) return null;
      const { items: rules, complete } = await list(
        repositoryRule, `${base}/rules/branches/${encodeURIComponent(ref)}`, 5,
      );
      if (!complete) throw new ApiFailure('PROVIDER_ERROR');
      const checks = data.protection?.required_status_checks;
      const rulesetChecks = rules.flatMap((rule) => {
        if (rule.type !== 'required_status_checks') return [];
        return payload(requiredRulesetChecks, rule.parameters).required_status_checks
          .map(({ context, integration_id }) => ({ context, appId: integration_id ?? null }));
      });
      const requiredChecks = [
        ...(checks?.contexts?.map((context) => ({ context, appId: null })) ?? []),
        ...(checks?.checks?.map(({ context, app_id }) => ({ context, appId: app_id ?? null })) ?? []),
        ...rulesetChecks,
      ].filter((check, index, all) => index === all.findIndex((candidate) =>
        candidate.context === check.context && candidate.appId === check.appId));
      return { sha: data.commit.sha, requiredChecks };
    },
    async compare(baseSha, headSha) {
      const data = await lookup(read(comparison, `${base}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`));
      // A comparison GitHub can't make, or sends without its file list, says nothing about what changed.
      if (!data?.files) return { files: [], complete: false };
      // GitHub lists at most 300 of the files a comparison changes.
      return { files: data.files.map(changedFile), complete: data.files.length < maxComparedFiles };
    },
    async compareAncestry(baseSha, headSha) {
      const data = await lookup(read(comparison,
        `${base}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`));
      return data?.status ?? null;
    },
    async checkRuns(sha) {
      const { items } = await list(checkRun, `${base}/commits/${encodeURIComponent(sha)}/check-runs`, 3,
        { query: { filter: 'latest' }, key: 'check_runs' });
      return items.map((run) => ({
        name: run.name, status: run.status, conclusion: run.conclusion ?? null, url: publicHttpsUrl(run.html_url),
        appId: run.app?.id ?? null,
      }));
    },
    async statuses(sha) {
      // Only the per-context statuses count: the combined state reads "pending" on Actions-only repositories.
      const data = await read(combinedStatus, `${base}/commits/${encodeURIComponent(sha)}/status`, { per_page: 100 });
      return data.statuses.map((status) => ({ context: status.context, state: status.state, url: publicHttpsUrl(status.target_url) }));
    },
    async workflowRuns(sha) {
      const { items } = await list(workflowRun, `${base}/actions/runs`, 3, { query: { head_sha: sha }, key: 'workflow_runs' });
      return items.map((run) => ({
        id: String(run.id), status: run.status ?? '', conclusion: run.conclusion ?? null, event: run.event, headSha: run.head_sha,
        pullNumbers: (run.pull_requests ?? []).map(({ number }) => number), url: publicHttpsUrl(run.html_url),
      }));
    },
    async approveWorkflowRun(runId) {
      const { status } = await rest.request('POST', `${base}/actions/runs/${numeric(runId)}/approve`);
      if (status !== 201) throw new ApiFailure('PROVIDER_ERROR');
    },
    async installationPermissions() {
      const { items } = await list(installation, '/user/installations', 5, { key: 'installations' });
      for (const { id, permissions } of items) {
        const repositories = await list(identified, `/user/installations/${id}/repositories`, 10, { key: 'repositories' });
        if (repositories.items.some((entry) => String(entry.id) === repoId)) return permissions;
      }
      return null;
    },
  };
}
