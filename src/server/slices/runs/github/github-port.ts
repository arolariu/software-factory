import Type, { type Static, type TArray, type TSchema } from 'typebox';
import Value from 'typebox/value';
import { ApiFailure } from '../../../core/http/problems.js';
import { publicHttpsUrl } from '../../../core/provider/http.js';
import { sha256Hex } from '../../../core/security/digest.js';
import { numeric } from '../../repositories/module.js';
import { nonBlankString, repoRelativePathSchema } from '../instructions/primitives.js';
import { maxLiveFiles, previewBlob, previewPatch, reviewedFile } from '../pull-file.js';
import type {
  CopilotReviewFeedback, CopilotReviewRequestResult, FailureIdentity, GitHubPort, IssueRef, PullFile, PullInfo,
} from '../types.js';
import { lookup, payload, type GitHubRest, type Query } from '../../../core/provider/github-rest.js';

const copilotLogin = 'copilot-swe-agent';
const copilotAssignee = `${copilotLogin}[bot]`;
const maxRequesterComments = 20;
const maxReviewFindings = 20;
const maxReviewComments = 300;
const maxReviewText = 4_000;
const maxListedFiles = 3_000;
const maxComparedFiles = 300;
const maxFailedRuns = 10;
const maxAnnotations = 200;

const databaseId = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const text = Type.String({ minLength: 1 });
const nullableText = Type.Optional(Type.Union([Type.String(), Type.Null()]));
const labels = Type.Optional(Type.Union([
  Type.Array(Type.Union([Type.String(), Type.Object({ name: nullableText })])), Type.Null(),
]));
const labelNames = (items: (string | { name?: string | null })[] | null | undefined): string[] =>
  (items ?? []).flatMap((item) => {
    const name = typeof item === 'string' ? item : item.name;
    return typeof name === 'string' ? [name] : [];
  });
const openOrClosed = Type.Enum(['open', 'closed']);
const account = Type.Object({ login: text });
const identified = Type.Object({ id: databaseId });
const identifiedItems = Type.Array(identified);
const issueFields = { number: databaseId, id: databaseId, html_url: text };
const issueRef = Type.Object(issueFields);
const listedIssues = Type.Array(Type.Object({ ...issueFields, body: nullableText, pull_request: Type.Optional(Type.Unknown()) }));
const issueDetail = Type.Object({
  ...issueFields, state: openOrClosed, title: Type.String(), body: nullableText,
  assignees: Type.Optional(Type.Union([Type.Array(account), Type.Null()])), labels, pull_request: Type.Optional(Type.Unknown()),
});
const issueComments = Type.Array(Type.Object({
  id: databaseId, body: nullableText, user: Type.Optional(Type.Union([account, Type.Null()])),
}));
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
const repositoryRules = Type.Array(Type.Object({
  type: Type.String(),
  parameters: Type.Optional(Type.Unknown()),
}));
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
  title: Type.Optional(Type.String()), body: nullableText, labels, mergeable: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  merge_commit_sha: nullableText,
  mergeable_state: nullableText, additions: nullableCount, deletions: nullableCount, changed_files: nullableCount,
  user: Type.Optional(Type.Union([account, Type.Null()])), base: Type.Object({ ref: text, sha: Type.Optional(text) }),
  head: Type.Object({ sha: text, ref: text, repo: Type.Optional(Type.Union([identified, Type.Null()])) }),
});
const pullDetails = Type.Array(pullDetail);
const mergeResponse = Type.Object({ sha: text, merged: Type.Optional(Type.Boolean()) });
const pullFile = Type.Object({ filename: text, previous_filename: Type.Optional(Type.String()) });
const listedFiles = Type.Array(pullFile);
const previewFiles = Type.Array(Type.Object({
  ...pullFile.properties, sha: Type.String({ pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' }),
  status: text, patch: Type.Optional(Type.String()),
}), { maxItems: maxLiveFiles });
const inlineBlob = Type.Object({
  type: Type.Literal('file'), path: text, sha: text, size: nonNegative, encoding: text, content: Type.String(),
  submodule_git_url: Type.Optional(Type.Null()), target: Type.Optional(Type.Null()),
});
const readiness = Type.Object({ node_id: text, draft: Type.Optional(Type.Boolean()) });
// A file comes with its content inlined; a directory lists its entries, and a symlink or submodule describes itself.
const contents = Type.Union([
  Type.Object({ type: Type.Literal('file'), encoding: Type.String(), content: Type.String() }),
  Type.Object({ type: Type.Enum(['symlink', 'submodule']) }), Type.Array(Type.Unknown()),
]);
const comparison = Type.Object({
  status: Type.Optional(Type.Enum(['ahead', 'behind', 'diverged', 'identical'])),
  files: Type.Optional(listedFiles),
});
const listedChecks = Type.Array(Type.Object({
  id: Type.Optional(databaseId), head_sha: Type.Optional(text), output: Type.Optional(Type.Unknown()),
  name: Type.String(), status: text, conclusion: nullableText, html_url: nullableText,
  app: Type.Optional(Type.Union([Type.Object({ id: databaseId }), Type.Null()])),
}));
const checkOutput = Type.Object({ annotations_count: Type.Integer({ minimum: 1, maximum: maxAnnotations }) });
const column = Type.Optional(Type.Union([databaseId, Type.Null()]));
const diagnosticText = Type.Optional(Type.Union([Type.String({ maxLength: 4_096 }), Type.Null()]));
const annotations = Type.Array(Type.Object({
  annotation_level: Type.Literal('failure'), path: repoRelativePathSchema, start_line: databaseId, end_line: databaseId,
  start_column: column, end_column: column, message: nonBlankString(4_096), title: diagnosticText, raw_details: diagnosticText,
}), { maxItems: maxAnnotations });
const sourceRules = new Map<string, NonNullable<FailureIdentity['sourceRule']>>([
  ['Trailing spaces not allowed.', 'trailing_whitespace'],
  ['Newline required at end of file but not found.', 'missing_final_newline'],
]);
const statuses = Type.Array(Type.Object({
  id: Type.Optional(databaseId), context: Type.String(), state: Type.Enum(['error', 'failure', 'pending', 'success']),
  target_url: nullableText,
}));
const listedWorkflows = Type.Array(Type.Object({
  id: databaseId, status: nullableText, conclusion: nullableText, event: Type.String(), head_sha: text, html_url: nullableText,
  pull_requests: Type.Optional(Type.Union([Type.Array(Type.Object({ number: databaseId })), Type.Null()])),
}));
const reviewRequest = Type.Object({
  node_id: text,
  state: Type.Literal('PENDING'),
});
const pullReviews = Type.Array(Type.Object({
  id: databaseId,
  node_id: text,
  state: Type.Enum(['PENDING', 'APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED']),
  is_copilot_code_review: Type.Optional(Type.Boolean()),
  commit_id: Type.Union([text, Type.Null()]),
  body: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  submitted_at: Type.Optional(Type.Union([text, Type.Null()])),
  user: Type.Optional(Type.Union([account, Type.Null()])),
}));
const reviewComments = Type.Array(Type.Object({
  id: databaseId,
  pull_request_review_id: Type.Union([databaseId, Type.Null()]),
  path: text,
  line: nullableCount,
  original_line: nullableCount,
  commit_id: text,
  body: Type.String(),
  is_copilot_code_review: Type.Optional(Type.Boolean()),
  copilot_code_review_severity: Type.Optional(Type.Union([
    Type.Enum(['low', 'medium', 'high']), Type.Null(),
  ])),
}));
const pullIssueComments = Type.Array(Type.Object({
  id: databaseId,
  body: Type.Union([Type.String(), Type.Null()]),
  user: Type.Optional(Type.Union([account, Type.Null()])),
  created_at: text,
}));
const pageInfo = Type.Object({ hasNextPage: Type.Boolean() });
const reviewThreadState = Type.Object({
  repository: Type.Object({
    pullRequest: Type.Object({
      reviewThreads: Type.Object({
        nodes: Type.Array(Type.Object({
          isResolved: Type.Boolean(),
          isOutdated: Type.Boolean(),
          comments: Type.Object({
            nodes: Type.Array(Type.Object({ databaseId: Type.Union([databaseId, Type.Null()]) })),
            pageInfo,
          }),
        })),
        pageInfo,
      }),
    }),
  }),
});
const installations = Type.Array(Type.Object({ id: databaseId, permissions: Type.Record(Type.String(), Type.String()) }));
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
const reviewThreadsQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          isResolved
          isOutdated
          comments(first: 100) {
            nodes { databaseId }
            pageInfo { hasNextPage }
          }
        }
        pageInfo { hasNextPage }
      }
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
function validAnnotation(item: Static<typeof annotations>[number]): boolean {
  const { path, start_line, end_line, start_column, end_column } = item;
  if (path !== path.trim() || path.split('/').some((part) => !part || /^\.git(?:hub)?$/i.test(part))) return false;
  if (/^(?:error|failed|failure)\.?$|\bexit code \d+\.?$/i.test(item.message.trim())) return false;
  if (start_line > end_line) return false;
  if (start_column == null) return end_column == null;
  return end_column != null && start_line === end_line && end_column >= start_column;
}
const toPullInfo = (data: Static<typeof pullDetail>): PullInfo => ({
  number: data.number, url: data.html_url, headSha: data.head.sha, headRef: data.head.ref,
  headRepoId: String(data.head.repo?.id ?? ''), baseRef: data.base.ref, state: data.state, merged: data.merged === true,
  draft: data.draft === true, authorLogin: data.user?.login ?? null, body: data.body ?? '', labels: labelNames(data.labels),
  ...(data.base.sha !== undefined && { baseSha: data.base.sha }),
  ...(data.merge_commit_sha !== undefined && { mergeCommitSha: data.merge_commit_sha }),
  ...(data.title !== undefined && { title: data.title }),
  ...(data.mergeable !== undefined && { mergeable: data.mergeable }),
  ...(data.mergeable_state !== undefined && { mergeableState: data.mergeable_state }),
  ...(data.additions !== undefined && { additions: data.additions }),
  ...(data.deletions !== undefined && { deletions: data.deletions }),
  ...(data.changed_files !== undefined && { changedFiles: data.changed_files }),
});

/** Creates a repository-scoped `GitHubPort` backed by `rest`. */
export function createGitHubPort({ rest, owner, name, repoId }: {
  rest: GitHubRest; owner: string; name: string; repoId: string;
}): GitHubPort {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

  async function read<T extends TSchema>(schema: T, path: string, query: Query = {}) {
    return payload(schema, (await rest.request('GET', path, { query })).data);
  }

  async function list<T extends TArray>(schema: T, path: string, maxPages: number, options: { query?: Query; key?: string } = {}) {
    const { items, complete } = await rest.paginate(path, { ...options, maxPages });
    return { items: payload(schema, items), complete };
  }

  async function checkList<T extends TArray>(
    schema: T, path: string, key: string, options: { query?: Query; expectedSha?: string } = {},
  ) {
    const { items, complete } = await rest.paginate(path, { ...options, key, maxPages: 3, verifyTotal: true });
    if (!complete || items.length > 300) throw new ApiFailure('PROVIDER_ERROR');
    return payload(schema, items);
  }

  async function latestChecks(sha: string) {
    const runs = await checkList(listedChecks, `${base}/commits/${encodeURIComponent(sha)}/check-runs`, 'check_runs',
      { query: { filter: 'latest' } });
    const ids = runs.flatMap(({ id }) => id === undefined ? [] : [id]);
    if (new Set(ids).size !== ids.length || runs.some((run) => run.head_sha !== undefined && run.head_sha !== sha)) {
      throw new ApiFailure('PROVIDER_ERROR');
    }
    return runs;
  }

  // Checks:read on the repository grant. Never use annotations_url, blob_href or a job log supplied by the check.
  async function readAnnotations(sha: string): Promise<FailureIdentity[]> {
    const runs = await latestChecks(sha);
    const failures = runs.filter((run) => run.status === 'completed' && run.conclusion === 'failure');
    if (failures.length > maxFailedRuns) return [];
    const evidence: FailureIdentity[] = [];
    let remaining = maxAnnotations;
    for (const { id, head_sha, name, app, output } of failures) {
      if (!id || head_sha !== sha || !app || !name.trim() || !Value.Check(checkOutput, output) ||
          runs.filter((other) => other.name === name).length !== 1) continue;
      remaining -= output.annotations_count;
      if (remaining < 0) return [];
      const { items, complete } = await rest.paginate(`${base}/check-runs/${id}/annotations`, { maxPages: 2 });
      // A missing, warning-only, generic, malformed or partial diagnostic cannot identify the cause of this job.
      if (!complete || items.length !== output.annotations_count ||
          !Value.Check(annotations, items) || !items.every(validAnnotation)) continue;
      for (const item of items) {
        const sourceRule = sourceRules.get(item.message.trim());
        evidence.push({
          checkRunId: id, appId: app.id, name, path: item.path,
          ...(sourceRule && { sourceRule }),
          location: {
            startLine: item.start_line, endLine: item.end_line,
            startColumn: item.start_column ?? null, endColumn: item.end_column ?? null,
          },
          diagnosticDigest: sha256Hex(JSON.stringify([item.title, item.message, item.raw_details])),
        });
      }
    }
    return evidence;
  }

  async function post<T extends TSchema>(schema: T, path: string, body: unknown) {
    return payload(schema, (await rest.request('POST', path, { body })).data);
  }

  async function patch<T extends TSchema>(schema: T, path: string, body: unknown) {
    return payload(schema, (await rest.request('PATCH', path, { body })).data);
  }

  const failureReason = (data: unknown): string | null => {
    if (typeof data !== 'object' || data === null || !('failure_reason' in data)) return null;
    return typeof data.failure_reason === 'string' ? data.failure_reason : null;
  };
  const reviewProblem = (data: unknown): CopilotReviewRequestResult => {
    const reason = failureReason(data);
    if (reason === 'ACTOR_FLAGGED') return { status: 'skipped', reason };
    if (reason?.includes('QUOTA')) return { status: 'skipped', reason: 'NO_QUOTA' };
    if (reason?.includes('ELIGIB')) return { status: 'skipped', reason: 'NOT_ELIGIBLE' };
    return { status: 'skipped', reason: 'UNAVAILABLE' };
  };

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
        assigneeLogins: (data.assignees ?? []).map(({ login }) => login), labels: labelNames(data.labels),
      };
    },
    async requesterComments(issueNumber, login) {
      const { items } = await list(issueComments, `${base}/issues/${issueNumber}/comments`, 5);
      return items.flatMap(({ user, body }) => user?.login === login && body ? [body] : []).slice(0, maxRequesterComments);
    },
    async createIssue({ title, body }) {
      return refOf(await post(issueRef, `${base}/issues`, { title, body }));
    },
    // A search cut off before the end of the listing proves nothing by missing the marker: only a complete search reports the
    // issue absent, and an incomplete one leaves the outcome unknown.
    async findIssueByMarker(marker, createdSince, creatorLogin) {
      const { items, complete } = await list(listedIssues, `${base}/issues`, 3, { query: {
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
      return (await list(identifiedItems, `${base}/issues/${parentNumber}/sub_issues`, 3)).items.map(({ id }) => String(id));
    },
    async addBlockedBy(issueNumber, blockerId) {
      await rest.request('POST', `${base}/issues/${issueNumber}/dependencies/blocked_by`, { body: { issue_id: numeric(blockerId) } });
    },
    async blockedByIds(issueNumber) {
      return (await list(identifiedItems, `${base}/issues/${issueNumber}/dependencies/blocked_by`, 2)).items.map(({ id }) => String(id));
    },
    async createComment(issueNumber, body) {
      return { id: String((await post(identified, `${base}/issues/${issueNumber}/comments`, { body })).id) };
    },
    // Looks only among the comments updated since `since`, when given. As with issues, a search cut off before the end of the
    // listing proves nothing by missing the marker.
    async findCommentByMarker(issueNumber, marker, since) {
      const query: Query = since === undefined ? {} : { since: new Date(since).toISOString() };
      const { items, complete } = await list(issueComments, `${base}/issues/${issueNumber}/comments`, 10, { query });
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
    async requestCopilotReview({ pullNumber }) {
      try {
        const response = await rest.request<unknown>('POST', `${base}/pulls/${pullNumber}/copilot-code-review`, {
          apiVersion: '2026-03-10', acceptedStatuses: [201, 403, 409, 422, 429, 503],
        });
        if (response.status === 409) return { status: 'already_pending', providerRef: 'pending' };
        if (response.status === 429) {
          return { status: 'retry', reason: 'RATE_LIMITED', ...(response.retryAfter !== undefined && { retryAfter: response.retryAfter }) };
        }
        if (response.status === 503) {
          return { status: 'retry', reason: 'PROVIDER_ERROR', ...(response.retryAfter !== undefined && { retryAfter: response.retryAfter }) };
        }
        if (response.status === 422) return reviewProblem(response.data);
        if (response.status === 403) {
          return failureReason(response.data) === 'ACTOR_FLAGGED'
            ? { status: 'skipped', reason: 'ACTOR_FLAGGED' }
            : { status: 'skipped', reason: 'ACCESS_DENIED' };
        }
        if (response.status !== 201 || !Value.Check(reviewRequest, response.data)) {
          return { status: 'skipped', reason: 'MALFORMED' };
        }
        return { status: 'pending', providerRef: response.data.node_id };
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') {
          return {
            status: 'retry', reason: 'RATE_LIMITED',
            ...(error.retryAfter !== undefined && { retryAfter: error.retryAfter }),
          };
        }
        throw error;
      }
    },
    async observeCopilotReview({ pullNumber, headSha, providerRef }) {
      try {
        const reviewPage = await rest.paginate(`${base}/pulls/${pullNumber}/reviews`, {
          apiVersion: '2026-03-10', maxPages: 3,
        });
        if (!Value.Check(pullReviews, reviewPage.items)) return { status: 'skipped', reason: 'MALFORMED' };
        const reviews = reviewPage.items;
        const matching = reviews.filter((review) => review.is_copilot_code_review === true &&
          (review.node_id === providerRef || ((providerRef === 'pending' || providerRef === null) &&
            (review.commit_id === null || review.commit_id === headSha))))
          .findLast((review) => review.state === 'PENDING') ?? reviews.findLast((review) =>
            review.is_copilot_code_review === true &&
            (review.node_id === providerRef || ((providerRef === 'pending' || providerRef === null) && review.commit_id === headSha)));
        // A partial listing cannot identify the latest review, but can still contain the exact recorded one.
        if (!reviewPage.complete && (!matching || matching.node_id !== providerRef ||
            matching.commit_id !== headSha || !matching.body?.trim())) return { status: 'skipped', reason: 'PROVIDER_ERROR' };
        if (!matching) {
          return { status: providerRef === 'pending' ? 'pending' : 'absent', headSha, providerRef };
        }
        if (matching.state === 'PENDING') {
          return { status: 'pending', headSha, providerRef: matching.node_id };
        }
        if (matching.state === 'DISMISSED') return { status: 'skipped', reason: 'UNAVAILABLE' };
        if (matching.commit_id !== headSha) return { status: 'absent', headSha, providerRef: null };
        const oversized = {
          status: 'incomplete', reason: 'REVIEW_FEEDBACK_TOO_LARGE', headSha, providerRef: matching.node_id,
        } as const;
        const reviewBody = matching.body?.trim();
        if (!reviewPage.complete || (reviewBody && Array.from(reviewBody).length > maxReviewText)) return oversized;
        if (!matching.submitted_at || !matching.user) return { status: 'skipped', reason: 'MALFORMED' };
        const submittedAt = Date.parse(matching.submitted_at);
        if (!Number.isFinite(submittedAt)) return { status: 'skipped', reason: 'MALFORMED' };
        let nextReviewAt = Number.POSITIVE_INFINITY;
        const matchingIndex = reviews.indexOf(matching);
        for (const review of reviews.slice(matchingIndex + 1)) {
          if (review.is_copilot_code_review !== true || review.state === 'PENDING') continue;
          if (!review.submitted_at) return { status: 'skipped', reason: 'MALFORMED' };
          const reviewAt = Date.parse(review.submitted_at);
          if (!Number.isFinite(reviewAt)) return { status: 'skipped', reason: 'MALFORMED' };
          if (reviewAt > submittedAt && reviewAt < nextReviewAt) nextReviewAt = reviewAt;
        }

        const commentPage = await rest.paginate(`${base}/pulls/${pullNumber}/comments`, {
          apiVersion: '2026-03-10', maxPages: 3,
        });
        if (!Value.Check(reviewComments, commentPage.items)) return { status: 'skipped', reason: 'MALFORMED' };
        const inline = commentPage.items.slice(0, maxReviewComments).filter((comment) =>
          comment.is_copilot_code_review === true && comment.pull_request_review_id === matching.id &&
          comment.commit_id === headSha && comment.body.trim().length > 0 &&
          !(comment.line === null && typeof comment.original_line === 'number'));
        if (!commentPage.complete || commentPage.items.length > maxReviewComments) {
          return reviewBody || inline.length ? oversized : { status: 'skipped', reason: 'PROVIDER_ERROR' };
        }
        const hiddenThreads = new Set<number>();
        if (inline.length > 0) {
          const threads = payload(reviewThreadState, await rest.graphql(reviewThreadsQuery, {
            owner, name, number: pullNumber,
          })).repository.pullRequest.reviewThreads;
          if (threads.pageInfo.hasNextPage || threads.nodes.some((thread) => thread.comments.pageInfo.hasNextPage)) return oversized;
          for (const thread of threads.nodes) {
            if (!thread.isResolved && !thread.isOutdated) continue;
            for (const comment of thread.comments.nodes) {
              if (comment.databaseId !== null) hiddenThreads.add(comment.databaseId);
            }
          }
        }
        const activeInline = inline.filter((comment) => !hiddenThreads.has(comment.id));
        if (activeInline.length > maxReviewFindings ||
            activeInline.some(({ body }) => Array.from(body.trim()).length > maxReviewText)) return oversized;
        const findings = activeInline.map((comment) => ({
          severity: comment.copilot_code_review_severity ?? 'medium',
          path: comment.path,
          ...(typeof comment.line === 'number' ? { line: comment.line } : {}),
          summary: comment.body.trim(),
          suggestion: 'Address the Copilot code review finding.',
        }));
        const feedback: CopilotReviewFeedback[] = [
          ...(reviewBody ? [{ source: 'review_body' as const, body: reviewBody }] : []),
          ...activeInline.map((comment) => ({
            source: 'inline_comment' as const, body: comment.body.trim(), path: comment.path,
            ...(typeof comment.line === 'number' ? { line: comment.line } : {}),
          })),
        ];

        const pullComments = await rest.paginate(`${base}/issues/${pullNumber}/comments`, {
          apiVersion: '2026-03-10', maxPages: 3,
        });
        if (!Value.Check(pullIssueComments, pullComments.items)) {
          return { status: 'skipped', reason: 'MALFORMED' };
        }
        for (const comment of pullComments.items.slice(0, maxReviewComments)) {
          if (!comment.body || !comment.user ||
            comment.user.login.toLowerCase() !== matching.user.login.toLowerCase()) continue;
          const createdAt = Date.parse(comment.created_at);
          if (!Number.isFinite(createdAt)) return { status: 'skipped', reason: 'MALFORMED' };
          if (createdAt < submittedAt || createdAt >= nextReviewAt) continue;
          const body = comment.body.trim();
          if (!body) continue;
          if (feedback.length >= maxReviewFindings + 1 || Array.from(body).length > maxReviewText) return oversized;
          feedback.push({ source: 'pull_comment', body });
        }
        if (!pullComments.complete || pullComments.items.length > maxReviewComments) {
          return feedback.length ? oversized : { status: 'skipped', reason: 'PROVIDER_ERROR' };
        }
        return { status: 'completed', headSha, providerRef: matching.node_id, findings, feedback };
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') {
          return {
            status: 'retry', reason: 'RATE_LIMITED',
            ...(error.retryAfter !== undefined && { retryAfter: error.retryAfter }),
          };
        }
        if (error instanceof ApiFailure &&
          (error.code === 'PROVIDER_ERROR' || error.code === 'NOT_FOUND' || error.code === 'INVALID_REQUEST')) {
          return { status: 'skipped', reason: 'PROVIDER_ERROR' };
        }
        throw error;
      }
    },
    async pull(pullNumber) {
      const data = await lookup(read(pullDetail, `${base}/pulls/${pullNumber}`));
      return data && toPullInfo(data);
    },
    async createPull({ title, body, head, base: baseBranch, draft }) {
      return toPullInfo(await post(pullDetail, `${base}/pulls`, { title, body, head, base: baseBranch, draft }));
    },
    async updatePull(pullNumber, { body }) {
      return toPullInfo(await patch(pullDetail, `${base}/pulls/${pullNumber}`, { body }));
    },
    async findPullByHead({ head, base: baseBranch }) {
      const items = await read(pullDetails, `${base}/pulls`, {
        head: `${owner}:${head}`, base: baseBranch, state: 'open', per_page: 10,
      });
      const found = items.find((item) => item.head.ref === head && item.base.ref === baseBranch);
      return found ? toPullInfo(found) : null;
    },
    async pullFiles(pullNumber) {
      const { items, complete } = await list(listedFiles, `${base}/pulls/${pullNumber}/files`, 30);
      return {
        files: items.map(changedFile),
        // GitHub stops listing a pull request's files at 3,000, so a listing that reaches it may be truncated.
        complete: complete && items.length < maxListedFiles,
      };
    },
    async previewPullFile(pull, fileId) {
      if (pull.headRepoId !== repoId || !pull.baseSha) throw new ApiFailure('NOT_FOUND');
      const listing = await read(previewFiles, `${base}/pulls/${pull.number}/files`, { per_page: maxLiveFiles, page: 1 });
      const file = reviewedFile(pull, listing.map((item) => ({ ...changedFile(item), item })), fileId);
      const { headSha } = pull;
      const diff = previewPatch(file.item.patch);
      if (file.item.status === 'removed') return { fileId, headSha, source: { state: 'removed' }, diff };
      const path = file.path.split('/').map(encodeURIComponent).join('/');
      const data = await lookup(read(Type.Unknown(), `${base}/contents/${path}`, { ref: headSha }));
      if (!Value.Check(inlineBlob, data) || data.sha !== file.item.sha || data.path !== file.path) {
        return { fileId, headSha, source: { state: 'unavailable' }, diff };
      }
      return { fileId, headSha, source: previewBlob(data.sha, data.size, data.encoding, data.content), diff };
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
        repositoryRules, `${base}/rules/branches/${encodeURIComponent(ref)}`, 5,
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
    async hasCommit(sha) {
      const response = await rest.request('GET', `${base}/git/commits/${encodeURIComponent(sha)}`, {
        acceptedStatuses: [200, 404, 422],
      });
      if (response.status === 200) return true;
      if (response.status === 404 || response.status === 422) return false;
      throw new ApiFailure('PROVIDER_ERROR');
    },
    async checkRuns(sha) {
      return (await latestChecks(sha)).map((run) => ({
        ...(run.id !== undefined && { id: run.id }),
        name: run.name, status: run.status, conclusion: run.conclusion ?? null, url: publicHttpsUrl(run.html_url),
        appId: run.app?.id ?? null,
      }));
    },
    async failureEvidence(sha) {
      try {
        return await readAnnotations(sha);
      } catch (error) {
        if (error instanceof ApiFailure && ['ACCESS_DENIED', 'NOT_FOUND', 'PROVIDER_ERROR', 'INVALID_REQUEST'].includes(error.code)) {
          return [];
        }
        throw error;
      }
    },
    async statuses(sha) {
      // Only the per-context statuses count: the combined state reads "pending" on Actions-only repositories.
      const items = await checkList(statuses, `${base}/commits/${encodeURIComponent(sha)}/status`, 'statuses', { expectedSha: sha });
      if (new Set(items.map(({ context }) => context)).size !== items.length) throw new ApiFailure('PROVIDER_ERROR');
      return items.map(({ id, context, state, target_url }) => ({
        ...(id !== undefined && { id }), context, state, url: publicHttpsUrl(target_url),
      }));
    },
    async workflowRuns(sha) {
      const items = await checkList(listedWorkflows, `${base}/actions/runs`, 'workflow_runs', { query: { head_sha: sha } });
      if (new Set(items.map(({ id }) => id)).size !== items.length || items.some((run) => run.head_sha !== sha)) {
        throw new ApiFailure('PROVIDER_ERROR');
      }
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
      const { items } = await list(installations, '/user/installations', 5, { key: 'installations' });
      for (const { id, permissions } of items) {
        const repositories = await list(identifiedItems, `/user/installations/${id}/repositories`, 10, { key: 'repositories' });
        if (repositories.items.some((entry) => String(entry.id) === repoId)) return permissions;
      }
      return null;
    },
  };
}
