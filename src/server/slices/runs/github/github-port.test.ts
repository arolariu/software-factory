import Compile from 'typebox/compile';
import { expect, it, vi, type Mock } from 'vitest';
import type { GitHubPort } from '../types.js';
import { createGitHubPort } from './github-port.js';
import { createGitHubRest } from '../../../core/provider/github-rest.js';
import { fileIdFor } from '../pull-file.js';

vi.mock('typebox/compile', { spy: true });

const api = 'https://api.github.com';
const repo = `${api}/repos/octo-org/widgets`;
const requester = { login: 'requester', id: 42 };
const issue = {
  number: 12, id: 9012, html_url: 'https://github.com/octo-org/widgets/issues/12', state: 'open', title: 'Fix pagination',
  body: 'Details', user: requester, assignees: [requester, { login: 'Copilot' }],
};
const pull = {
  number: 15, id: 7015, html_url: 'https://github.com/octo-org/widgets/pull/15', state: 'open', merged: false, draft: true,
  user: { login: 'Copilot' }, head: { sha: 'abc123', ref: 'copilot/fix-pagination', repo: { id: 81 } }, base: { ref: 'main' },
};
const marker = '<!-- software-factory run=run-1 subject=issue:p1 -->';
const linked = (path: string) => ({ headers: { link: `<${api}${path}>; rel="next"` } });

function github(...responses: Response[]) {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  const rest = createGitHubRest({ token: 'ghu_port', fetcher, sleep: async () => {} });
  return { fetcher, port: createGitHubPort({ rest, owner: 'octo-org', name: 'widgets', repoId: '81' }) };
}

function sent(fetcher: Mock<typeof fetch>) {
  return fetcher.mock.calls.map(([url, init]) => ({
    method: init?.method, url, ...(typeof init?.body === 'string' && { body: JSON.parse(init.body) as unknown }),
  }));
}

it('reads the viewer with API version 2022-11-28', async () => {
  const { fetcher, port } = github(Response.json({ ...requester, name: 'Requester' }));
  expect(await port.viewer()).toEqual({ login: 'requester', id: '42' });
  expect(sent(fetcher)).toEqual([{ method: 'GET', url: `${api}/user` }]);
  expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({ 'X-GitHub-Api-Version': '2022-11-28' });
});

it('reads the repository and whether the requester can push', async () => {
  const { fetcher, port } = github(
    Response.json({ id: 81, default_branch: 'main', permissions: { admin: false, push: true } }),
    Response.json({ id: 81, default_branch: 'trunk' }),
  );
  expect(await port.repository()).toEqual({ id: '81', defaultBranch: 'main', canPush: true });
  expect(await port.repository()).toEqual({ id: '81', defaultBranch: 'trunk', canPush: false });
  expect(sent(fetcher)).toEqual([{ method: 'GET', url: repo }, { method: 'GET', url: repo }]);
});

it('reads an issue with its assignees', async () => {
  const { fetcher, port } = github(Response.json(issue), Response.json({ ...issue, state: 'closed', body: null, assignees: null }));
  expect(await port.issue(12)).toEqual({
    number: 12, id: '9012', url: issue.html_url, state: 'open', title: 'Fix pagination', body: 'Details',
    assigneeLogins: ['requester', 'Copilot'], labels: [],
  });
  expect(await port.issue(12)).toMatchObject({ state: 'closed', body: '', assigneeLogins: [] });
  expect(sent(fetcher)).toEqual([{ method: 'GET', url: `${repo}/issues/12` }, { method: 'GET', url: `${repo}/issues/12` }]);
});

it('returns null for a missing issue and for a pull request number', async () => {
  const { port } = github(
    new Response('', { status: 404 }), new Response('', { status: 410 }),
    new Response(null, { status: 301, headers: { location: `${api}/repositories/99/issues/3` } }),
    Response.json({ ...issue, pull_request: { url: `${repo}/pulls/12` } }), new Response('', { status: 403 }),
  );
  for (const gone of ['404', '410', 'transferred (301)', 'pull request']) expect(await port.issue(12), gone).toBeNull();
  await expect(port.issue(12)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});

it("passes only the requester's comments, oldest first, at most 20", async () => {
  const mine = Array.from({ length: 25 }, (_, index) => ({ id: index + 1, body: `Mine ${index + 1}`, user: requester }));
  const { fetcher, port } = github(
    Response.json([
      { id: 100, body: 'Theirs', user: { login: 'someone' } }, { id: 101, body: 'Ghost', user: null },
      { id: 102, body: null, user: requester }, ...mine.slice(0, 10),
    ], linked('/repositories/81/issues/12/comments?per_page=100&page=2')),
    Response.json(mine.slice(10)),
  );
  expect(await port.requesterComments(12, 'requester')).toEqual(Array.from({ length: 20 }, (_, index) => `Mine ${index + 1}`));
  expect(sent(fetcher)).toEqual([
    { method: 'GET', url: `${repo}/issues/12/comments?per_page=100` },
    { method: 'GET', url: `${api}/repositories/81/issues/12/comments?per_page=100&page=2` },
  ]);
});

it('creates an issue', async () => {
  const { fetcher, port } = github(Response.json(issue, { status: 201 }));
  expect(await port.createIssue({ title: 'Piece one', body: `Scope\n\n${marker}` }))
    .toEqual({ number: 12, id: '9012', url: issue.html_url });
  expect(sent(fetcher)).toEqual([{ method: 'POST', url: `${repo}/issues`, body: { title: 'Piece one', body: `Scope\n\n${marker}` } }]);
});

it("finds an issue marker among the requester's recent issues", async () => {
  const found = { ...issue, number: 28, id: 9028, html_url: 'https://github.com/octo-org/widgets/issues/28', body: `Scope\n\n${marker}` };
  const { fetcher, port } = github(
    Response.json([
      { ...issue, number: 30, id: 9030, body: `Pull request ${marker}`, pull_request: { url: `${repo}/pulls/30` } },
      { ...issue, number: 29, id: 9029, body: null },
      found,
      { ...issue, number: 27, id: 9027, body: marker },
    ]),
    Response.json([{ ...issue, body: 'No marker' }]),
  );
  const since = Date.parse('2026-11-28T10:00:00.000Z');
  expect(await port.findIssueByMarker(marker, since, 'requester')).toEqual({ number: 28, id: '9028', url: found.html_url });
  expect(await port.findIssueByMarker(marker, since, 'requester')).toBeNull();
  expect(sent(fetcher)[0]).toEqual({
    method: 'GET',
    url: `${repo}/issues?creator=requester&state=all&since=2026-11-28T10%3A00%3A00.000Z&sort=created&direction=desc&per_page=100`,
  });
});

it('reports a marker search cut off before the end of the listing as a provider error', async () => {
  const { fetcher, port } = github();
  fetcher.mockImplementation(async () => Response.json([{ ...issue, body: 'No marker' }], linked('/repositories/81/issues?page=next')));
  await expect(port.findIssueByMarker(marker, 0, 'requester')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('finds a marker in a listing it could not read to the end', async () => {
  const found = { ...issue, number: 28, id: 9028, html_url: 'https://github.com/octo-org/widgets/issues/28', body: marker };
  const { port } = github(
    Response.json([{ ...issue, body: 'No marker' }], linked('/repositories/81/issues?page=2')),
    Response.json([found], linked('/repositories/81/issues?page=3')),
    Response.json([{ ...issue, body: 'No marker' }], linked('/repositories/81/issues?page=4')),
  );
  expect(await port.findIssueByMarker(marker, 0, 'requester')).toEqual({ number: 28, id: '9028', url: found.html_url });
});

it('reports no issue once a complete search finds no marker', async () => {
  const { fetcher, port } = github(
    Response.json([{ ...issue, body: 'No marker' }], linked('/repositories/81/issues?page=2')),
    Response.json([{ ...issue, number: 13, id: 9013, body: null }]),
  );
  expect(await port.findIssueByMarker(marker, 0, 'requester')).toBeNull();
  expect(sent(fetcher)[1]).toEqual({ method: 'GET', url: `${api}/repositories/81/issues?page=2` });
});

it('links a sub-issue by its database ID', async () => {
  const { fetcher, port } = github(Response.json(issue, { status: 201 }));
  await port.addSubIssue(12, '9030');
  expect(sent(fetcher)).toEqual([{ method: 'POST', url: `${repo}/issues/12/sub_issues`, body: { sub_issue_id: 9030 } }]);
  await expect(port.addSubIssue(12, 'I_kwDO9030')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(fetcher).toHaveBeenCalledOnce();
});

it('reuses the ID list validator across requests without caching response data', async () => {
  const { port } = github(Response.json([{ id: 7 }]), Response.json([{ id: 8 }]), Response.json([{ id: 'bad' }]));
  expect(await port.subIssueIds(12)).toEqual(['7']);
  const compiled = vi.mocked(Compile).mock.calls.length;
  expect(await port.blockedByIds(31)).toEqual(['8']);
  await expect(port.subIssueIds(12)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(Compile).toHaveBeenCalledTimes(compiled);
});

it('lists sub-issue IDs', async () => {
  const { fetcher, port } = github(
    Response.json([{ ...issue, id: 9030 }], linked('/repositories/81/issues/12/sub_issues?per_page=100&page=2')),
    Response.json([{ ...issue, id: 9031 }]),
  );
  expect(await port.subIssueIds(12)).toEqual(['9030', '9031']);
  expect(sent(fetcher)[0]).toEqual({ method: 'GET', url: `${repo}/issues/12/sub_issues?per_page=100` });
});

it('adds a blocked-by dependency by the blocker database ID', async () => {
  const { fetcher, port } = github(Response.json(issue, { status: 201 }));
  await port.addBlockedBy(31, '9030');
  expect(sent(fetcher)).toEqual([{ method: 'POST', url: `${repo}/issues/31/dependencies/blocked_by`, body: { issue_id: 9030 } }]);
  await expect(port.addBlockedBy(31, '0')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(fetcher).toHaveBeenCalledOnce();
});

it('lists blocked-by IDs', async () => {
  const { fetcher, port } = github(Response.json([{ ...issue, id: 9030 }, { ...issue, id: 9032 }]));
  expect(await port.blockedByIds(31)).toEqual(['9030', '9032']);
  expect(sent(fetcher)).toEqual([{ method: 'GET', url: `${repo}/issues/31/dependencies/blocked_by?per_page=100` }]);
});

it('creates a comment on an issue or pull request', async () => {
  const { fetcher, port } = github(Response.json({ id: 555, body: 'Hello', user: requester }, { status: 201 }));
  expect(await port.createComment(15, `Hello\n\n${marker}`)).toEqual({ id: '555' });
  expect(sent(fetcher)).toEqual([{ method: 'POST', url: `${repo}/issues/15/comments`, body: { body: `Hello\n\n${marker}` } }]);
});

it('finds a comment by its marker', async () => {
  const { fetcher, port } = github(
    Response.json([{ id: 1, body: null, user: null }, { id: 2, body: `Plan\n\n${marker}`, user: requester }, { id: 3, body: marker, user: requester }]),
    Response.json([{ id: 4, body: 'Unrelated', user: requester }]),
  );
  expect(await port.findCommentByMarker(15, marker)).toEqual({ id: '2' });
  expect(await port.findCommentByMarker(15, marker)).toBeNull();
  expect(sent(fetcher)[0]).toEqual({ method: 'GET', url: `${repo}/issues/15/comments?per_page=100` });
});

it('looks for a comment marker only among the comments updated since the given time', async () => {
  const { fetcher, port } = github(Response.json([{ id: 5, body: `Findings\n\n${marker}`, user: requester }]));
  expect(await port.findCommentByMarker(15, marker, Date.parse('2026-11-28T10:00:00.000Z'))).toEqual({ id: '5' });
  expect(sent(fetcher)).toEqual([
    { method: 'GET', url: `${repo}/issues/15/comments?since=2026-11-28T10%3A00%3A00.000Z&per_page=100` },
  ]);
});

it('reports a comment marker search cut off before the end of the listing as a provider error', async () => {
  const { fetcher, port } = github();
  fetcher.mockImplementation(async () =>
    Response.json([{ id: 6, body: 'Unrelated', user: requester }], linked('/repositories/81/issues/15/comments?page=next')));
  await expect(port.findCommentByMarker(15, marker, 0)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(fetcher).toHaveBeenCalledTimes(10);
});

it('finds a comment marker in a listing it could not read to the end', async () => {
  const { fetcher, port } = github();
  let page = 0;
  fetcher.mockImplementation(async () => {
    page += 1;
    return Response.json([{ id: page, body: page === 2 ? marker : 'Unrelated', user: requester }],
      linked('/repositories/81/issues/15/comments?page=next'));
  });
  expect(await port.findCommentByMarker(15, marker, 0)).toEqual({ id: '2' });
  expect(fetcher).toHaveBeenCalledTimes(10);
});

it('reports no comment once a complete search finds no marker', async () => {
  const { fetcher, port } = github(
    Response.json([{ id: 6, body: 'Unrelated', user: requester }], linked('/repositories/81/issues/15/comments?page=2')),
    Response.json([{ id: 8, body: null, user: null }]),
  );
  expect(await port.findCommentByMarker(15, marker, 0)).toBeNull();
  expect(sent(fetcher)[1]).toEqual({ method: 'GET', url: `${api}/repositories/81/issues/15/comments?page=2` });
});

it('assigns copilot-swe-agent[bot] with the agent assignment', async () => {
  const { fetcher, port } = github(Response.json(issue, { status: 201 }));
  await port.assignCopilot(30, { baseBranch: 'main', instructions: 'Implement piece one.', model: 'gpt-5.3-codex' });
  expect(sent(fetcher)).toEqual([{
    method: 'POST', url: `${repo}/issues/30/assignees`,
    body: {
      assignees: ['copilot-swe-agent[bot]'],
      agent_assignment: {
        target_repo: 'octo-org/widgets', base_branch: 'main', custom_instructions: 'Implement piece one.', model: 'gpt-5.3-codex',
      },
    },
  }]);
});

it('unassigns Copilot', async () => {
  const { fetcher, port } = github(Response.json(issue));
  await port.unassignCopilot(30);
  expect(sent(fetcher)).toEqual([{ method: 'DELETE', url: `${repo}/issues/30/assignees`, body: { assignees: ['copilot-swe-agent[bot]'] } }]);
});

it('reports whether Copilot can be assigned in the repository', async () => {
  const actors = (logins: string[]) => Response.json({ data: { repository: { suggestedActors: { nodes: logins.map((login) => ({ login })) } } } });
  const { fetcher, port } = github(actors(['requester', 'copilot-swe-agent']), actors(['requester', 'copilot']));
  expect(await port.copilotAssignable()).toBe(true);
  expect(await port.copilotAssignable()).toBe(false);
  expect(sent(fetcher)[0]).toEqual({
    method: 'POST', url: `${api}/graphql`,
    body: {
      query: expect.stringContaining('suggestedActors(capabilities: [CAN_BE_ASSIGNED], first: 100) { nodes { login } }'),
      variables: { owner: 'octo-org', name: 'widgets' },
    },
  });
});

it('requests native Copilot code review with the 2026 API and normalizes request outcomes', async () => {
  const { fetcher, port } = github(
    Response.json({ node_id: 'RR_new', state: 'PENDING' }, { status: 201 }),
    new Response(null, { status: 409 }),
    Response.json({ failure_reason: 'NO_QUOTA' }, { status: 422 }),
    Response.json({ failure_reason: 'ACTOR_FLAGGED' }, { status: 403 }),
    Response.json({ failure_reason: 'RATE_LIMITED' }, { status: 429, headers: { 'retry-after': '7' } }),
    Response.json({ message: 'You have exceeded a secondary rate limit.' }, {
      status: 403, headers: { 'retry-after': '11' },
    }),
    Response.json({ message: 'Unavailable' }, { status: 503 }),
    Response.json({ node_id: 42, state: 'COMPLETE' }, { status: 201 }),
  );
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({ status: 'pending', providerRef: 'RR_new' });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({
    status: 'already_pending', providerRef: 'pending',
  });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({ status: 'skipped', reason: 'NO_QUOTA' });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({ status: 'skipped', reason: 'ACTOR_FLAGGED' });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({
    status: 'retry', reason: 'RATE_LIMITED', retryAfter: 7,
  });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({
    status: 'retry', reason: 'RATE_LIMITED', retryAfter: 11,
  });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({
    status: 'retry', reason: 'PROVIDER_ERROR', retryAfter: 60,
  });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({ status: 'skipped', reason: 'MALFORMED' });
  expect(sent(fetcher)[0]).toEqual({
    method: 'POST', url: `${repo}/pulls/15/copilot-code-review`,
  });
  expect(fetcher.mock.calls[0]?.[1]?.body).toBeUndefined();
  expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({ 'X-GitHub-Api-Version': '2026-03-10' });
});

it('propagates an indeterminate Copilot review POST failure for effect reconciliation', async () => {
  const { port, fetcher } = github();
  fetcher.mockRejectedValueOnce(new TypeError('The connection closed.'));
  await expect(port.requestCopilotReview({ pullNumber: 15 })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('observes only a completed Copilot review and its findings on the captured head', async () => {
  const { fetcher, port } = github(
    Response.json([
      { id: 71, node_id: 'RR_old', state: 'COMMENTED', is_copilot_code_review: true, commit_id: 'old-head' },
      {
        id: 72, node_id: 'RR_current', state: 'CHANGES_REQUESTED', is_copilot_code_review: true, commit_id: 'abc123',
        body: 'Review summary: decode before reading.', submitted_at: '2026-12-05T10:00:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]' },
      },
      { id: 73, node_id: 'RR_human', state: 'COMMENTED', is_copilot_code_review: false, commit_id: 'abc123' },
      {
        id: 74, node_id: 'RR_later', state: 'COMMENTED', is_copilot_code_review: true, commit_id: 'abc123',
        submitted_at: '2026-12-05T10:10:00Z', user: { login: 'copilot-pull-request-reviewer[bot]' },
      },
    ]),
    Response.json([
      {
        id: 81, pull_request_review_id: 72, path: 'src/page.ts', line: 12, original_line: 9, commit_id: 'abc123',
        body: 'Decode exactly once.', is_copilot_code_review: true, copilot_code_review_severity: 'high',
      },
      {
        id: 82, pull_request_review_id: 72, path: 'src/old.ts', line: null, original_line: 5, commit_id: 'old-head',
        body: 'Old finding.', is_copilot_code_review: true, copilot_code_review_severity: 'low',
      },
      {
        id: 83, pull_request_review_id: 73, path: 'src/human.ts', line: 4, original_line: 4, commit_id: 'abc123',
        body: 'Human finding.', is_copilot_code_review: false, copilot_code_review_severity: null,
      },
      {
        id: 84, pull_request_review_id: 72, path: 'src/resolved.ts', line: 7, original_line: 7, commit_id: 'abc123',
        body: 'Resolved finding.', is_copilot_code_review: true, copilot_code_review_severity: 'high',
      },
      {
        id: 85, pull_request_review_id: 72, path: 'src/outdated.ts', line: null, original_line: 3, commit_id: 'abc123',
        body: 'Outdated finding.', is_copilot_code_review: true, copilot_code_review_severity: 'low',
      },
    ]),
    Response.json({ data: { repository: { pullRequest: { reviewThreads: {
      nodes: [
        { isResolved: false, isOutdated: false, comments: {
          nodes: [{ databaseId: 81 }], pageInfo: { hasNextPage: false },
        } },
        { isResolved: true, isOutdated: false, comments: {
          nodes: [{ databaseId: 84 }], pageInfo: { hasNextPage: false },
        } },
        { isResolved: false, isOutdated: true, comments: {
          nodes: [{ databaseId: 85 }], pageInfo: { hasNextPage: false },
        } },
      ],
      pageInfo: { hasNextPage: false },
    } } } } }),
    Response.json([
      {
        id: 91, body: 'Fix the pull-level concern.', user: { login: 'copilot-pull-request-reviewer[bot]' },
        created_at: '2026-12-05T10:01:00Z',
      },
      {
        id: 92, body: 'Earlier Copilot comment.', user: { login: 'github-copilot[bot]' },
        created_at: '2026-12-05T09:59:00Z',
      },
      {
        id: 93, body: 'Human comment.', user: { login: 'octocat' },
        created_at: '2026-12-05T10:02:00Z',
      },
      {
        id: 94, body: 'Later review comment.', user: { login: 'copilot-pull-request-reviewer[bot]' },
        created_at: '2026-12-05T10:11:00Z',
      },
      {
        id: 95, body: 'Cloud-agent comment.', user: { login: 'copilot-swe-agent[bot]' },
        created_at: '2026-12-05T10:03:00Z',
      },
      {
        id: 96, body: '  \n', user: { login: 'copilot-pull-request-reviewer[bot]' },
        created_at: '2026-12-05T10:04:00Z',
      },
    ]),
  );
  await expect(port.observeCopilotReview({ pullNumber: 15, headSha: 'abc123', providerRef: 'RR_current' }))
    .resolves.toEqual({
      status: 'completed', headSha: 'abc123', providerRef: 'RR_current',
      findings: [{
        severity: 'high', path: 'src/page.ts', line: 12, summary: 'Decode exactly once.',
        suggestion: 'Address the Copilot code review finding.',
      }],
      feedback: [
        { source: 'review_body', body: 'Review summary: decode before reading.' },
        { source: 'inline_comment', path: 'src/page.ts', line: 12, body: 'Decode exactly once.' },
        { source: 'pull_comment', body: 'Fix the pull-level concern.' },
      ],
    });
  expect(sent(fetcher).map(({ method, url }) => [method, url])).toEqual([
    ['GET', `${repo}/pulls/15/reviews?per_page=100`],
    ['GET', `${repo}/pulls/15/comments?per_page=100`],
    ['POST', `${api}/graphql`],
    ['GET', `${repo}/issues/15/comments?per_page=100`],
  ]);
  expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({ 'X-GitHub-Api-Version': '2026-03-10' });
  expect(fetcher.mock.calls[2]?.[1]?.body).toEqual(expect.stringContaining('reviewThreads(first: 100)'));
});

it.each(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'] as const)(
  'treats Copilot review state %s as completed', async (state) => {
    const review = {
      id: 71, node_id: 'RR_done', state, is_copilot_code_review: true, commit_id: 'abc',
      submitted_at: '2026-12-05T10:00:00Z',
      user: { login: 'copilot-pull-request-reviewer[bot]' },
      ...(state === 'APPROVED' ? { body: 'Approved with a follow-up note.' } : {}),
    };
    const { port } = github(Response.json([review]), Response.json([]), Response.json([]));
    await expect(port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
      .resolves.toEqual({
        status: 'completed', headSha: 'abc', providerRef: 'RR_done', findings: [],
        feedback: state === 'APPROVED'
          ? [{ source: 'review_body', body: 'Approved with a follow-up note.' }]
          : [],
      });
  },
);

it('skips a dismissed Copilot review and rejects an unknown state', async () => {
  const dismissed = { id: 71, node_id: 'RR_dismissed', state: 'DISMISSED', is_copilot_code_review: true, commit_id: 'abc' };
  const unknown = { id: 72, node_id: 'RR_unknown', state: 'SUPERSEDED', is_copilot_code_review: true, commit_id: 'abc' };
  const { port } = github(Response.json([dismissed]), Response.json([unknown]));
  await expect(port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_dismissed' }))
    .resolves.toEqual({ status: 'skipped', reason: 'UNAVAILABLE' });
  await expect(port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_unknown' }))
    .resolves.toEqual({ status: 'skipped', reason: 'MALFORMED' });
});

it('normalizes pending, absent, stale-head and malformed Copilot review observations', async () => {
  const pending = { id: 71, node_id: 'RR_pending', state: 'PENDING', is_copilot_code_review: true, commit_id: null };
  const wrongHead = { id: 72, node_id: 'RR_done', state: 'COMMENTED', is_copilot_code_review: true, commit_id: 'old' };
  const { port } = github(
    Response.json([pending]), Response.json([]), Response.json([wrongHead]), Response.json([{ id: 'not-a-number' }]),
  );
  await expect(port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_pending' }))
    .resolves.toEqual({ status: 'pending', headSha: 'abc', providerRef: 'RR_pending' });
  await expect(port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_missing' }))
    .resolves.toEqual({ status: 'absent', headSha: 'abc', providerRef: 'RR_missing' });
  await expect(port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual({ status: 'absent', headSha: 'abc', providerRef: null });
  await expect(port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_pending' }))
    .resolves.toEqual({ status: 'skipped', reason: 'MALFORMED' });
});

it('normalizes review-data rate limits and incomplete or malformed comment pages', async () => {
  const completed = {
    id: 71, node_id: 'RR_done', state: 'CHANGES_REQUESTED', is_copilot_code_review: true, commit_id: 'abc',
    submitted_at: '2026-12-05T10:00:00Z',
    user: { login: 'copilot-pull-request-reviewer[bot]' },
  };
  const listed = (header = false) =>
    Response.json([{ id: 1, body: 'More', user: null, created_at: '2026-12-05T10:01:00Z' }], header
      ? linked('/repositories/81/issues/15/comments?page=next') : undefined);

  const rateLimited = github(
    Response.json([completed]), Response.json([]),
    new Response(null, { status: 429, headers: { 'retry-after': '9' } }),
  );
  await expect(rateLimited.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual({ status: 'retry', reason: 'RATE_LIMITED', retryAfter: 9 });

  const incomplete = github(
    Response.json([completed]), Response.json([]), listed(true), listed(true), listed(true),
  );
  await expect(incomplete.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual({ status: 'skipped', reason: 'PROVIDER_ERROR' });
  expect(incomplete.fetcher).toHaveBeenCalledTimes(5);

  const malformed = github(
    Response.json([completed]), Response.json([]), Response.json([{ id: 'not-a-number', body: 'Bad' }]),
  );
  await expect(malformed.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual({ status: 'skipped', reason: 'MALFORMED' });

  const failed = github(Response.json([completed]), Response.json([]), new Response(null, { status: 500 }));
  await expect(failed.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual({ status: 'skipped', reason: 'PROVIDER_ERROR' });

  const laterWithoutTime = github(Response.json([
    completed,
    {
      id: 72, node_id: 'RR_later', state: 'COMMENTED', is_copilot_code_review: true, commit_id: 'abc',
      user: { login: 'copilot-pull-request-reviewer[bot]' },
    },
  ]));
  await expect(laterWithoutTime.port.observeCopilotReview({
    pullNumber: 15, headSha: 'abc', providerRef: 'RR_done',
  })).resolves.toEqual({ status: 'skipped', reason: 'MALFORMED' });
});

it('identifies incomplete native feedback rather than skipping excessive pull or inline comments', async () => {
  const review = {
    id: 71, node_id: 'RR_done', state: 'COMMENTED', is_copilot_code_review: true, commit_id: 'abc',
    body: 'Review summary', submitted_at: '2026-12-05T10:00:00Z',
    user: { login: 'copilot-pull-request-reviewer[bot]' },
  };
  const comments = Array.from({ length: 21 }, (_, id) => ({
    id: id + 1, body: `Finding ${id}`, user: { login: 'copilot-pull-request-reviewer[bot]' },
    created_at: '2026-12-05T10:01:00Z',
  }));
  const { port } = github(Response.json([review]), Response.json([]), Response.json(comments));
  const incomplete = { status: 'incomplete', reason: 'REVIEW_FEEDBACK_TOO_LARGE', headSha: 'abc', providerRef: 'RR_done' };
  await expect(port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual(incomplete);
  const inline = Array.from({ length: 21 }, (_, id) => ({
    id: id + 1, pull_request_review_id: 71, path: 'src/page.ts', line: 1, original_line: 1, commit_id: 'abc',
    body: `Finding ${id}`, is_copilot_code_review: true, copilot_code_review_severity: 'high',
  }));
  const threads = { data: { repository: { pullRequest: { reviewThreads: {
    nodes: [], pageInfo: { hasNextPage: false },
  } } } } };
  const tooManyInline = github(Response.json([review]), Response.json(inline), Response.json(threads));
  await expect(tooManyInline.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual(incomplete);
  const cappedInline = github(Response.json([review]), Response.json(inline, linked('/more')),
    Response.json([], linked('/more')), Response.json([], linked('/more')));
  await expect(cappedInline.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual(incomplete);
  const cappedPull = github(Response.json([{ ...review, body: null }]), Response.json([]), Response.json(comments, linked('/more')),
    Response.json([], linked('/more')), Response.json([], linked('/more')));
  await expect(cappedPull.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual(incomplete);
});

it('reads a pull request and returns null when it is missing', async () => {
  const { fetcher, port } = github(
    Response.json({ ...pull, base: { ...pull.base, sha: 'base-1' }, merge_commit_sha: 'merge-test-1' }),
    Response.json({ ...pull, state: 'closed', merged: true, draft: false, user: null, head: { ...pull.head, repo: null } }),
    new Response('', { status: 404 }),
  );
  expect(await port.pull(15)).toEqual({
    number: 15, url: pull.html_url, headSha: 'abc123', headRef: 'copilot/fix-pagination', headRepoId: '81', baseRef: 'main',
    state: 'open', merged: false, draft: true, authorLogin: 'Copilot', body: '', labels: [],
    baseSha: 'base-1', mergeCommitSha: 'merge-test-1',
  });
  expect(await port.pull(15)).toMatchObject({ state: 'closed', merged: true, draft: false, authorLogin: null, headRepoId: '' });
  expect(await port.pull(15)).toBeNull();
  expect(sent(fetcher)[0]).toEqual({ method: 'GET', url: `${repo}/pulls/15` });
});

it('reads fresh issue labels and pull descriptions and labels without changing their spelling', async () => {
  const { fetcher, port } = github(
    Response.json({ ...issue, labels: [{ name: 'Frontend' }, { name: ' UX ' }, 'accessibility', { name: null }, {}] }),
    Response.json({ ...issue, labels: [] }),
    Response.json({ ...issue, labels: null }),
    Response.json({ ...pull, body: '## Before and after\n\nEvidence', labels: [{ name: 'ui' }, { name: 'Backend' }] }),
    Response.json({ ...pull, body: 'Updated evidence', labels: [{ name: 'accessibility' }] }),
    Response.json({ ...pull, body: null, labels: null }),
  );
  expect((await port.issue(12))?.labels).toEqual(['Frontend', ' UX ', 'accessibility']);
  expect((await port.issue(12))?.labels).toEqual([]);
  expect((await port.issue(12))?.labels).toEqual([]);
  expect(await port.pull(15)).toMatchObject({ body: '## Before and after\n\nEvidence', labels: ['ui', 'Backend'] });
  expect(await port.pull(15)).toMatchObject({ body: 'Updated evidence', labels: ['accessibility'] });
  expect(await port.pull(15)).toMatchObject({ body: '', labels: [] });
  expect(sent(fetcher)).toEqual([
    ...Array.from({ length: 3 }, () => ({ method: 'GET', url: `${repo}/issues/12` })),
    ...Array.from({ length: 3 }, () => ({ method: 'GET', url: `${repo}/pulls/15` })),
  ]);
});

const reviewed = {
  number: 15, headRef: 'work', baseRef: 'main', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), headRepoId: '81',
  state: 'open', url: pull.html_url, draft: true, merged: false, authorLogin: null,
} as const;
const file = { filename: 'a b/new', previous_filename: 'old', status: 'renamed', sha: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' };
const fileId = fileIdFor(reviewed, { path: file.filename, previousPath: 'old' });
const source = { type: 'file', encoding: 'base64', content: '', sha: file.sha, size: 0, path: file.filename };

it('resolves a rename at the exact head, preserving an empty file and the provider patch', async () => {
  const { port, fetcher } = github(Response.json([{ ...file, patch: '@@' }]), Response.json(source));
  expect(await port.previewPullFile(reviewed, fileId)).toEqual({
    fileId, headSha: reviewed.headSha, source: { state: 'text', text: '' }, diff: { state: 'text', text: '@@' },
  });
  expect(sent(fetcher)[1]).toEqual({ method: 'GET', url: `${repo}/contents/a%20b/new?ref=${reviewed.headSha}` });
});

it('does not read source outside the first file page, on deletion or through a traversal', async () => {
  const { port, fetcher } = github(Response.json([]), Response.json([{ ...file, status: 'removed' }]),
    Response.json([{ ...file, filename: '../outside' }]), new Response(null, { status: 500 }));
  await expect(port.previewPullFile(reviewed, fileId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect((await port.previewPullFile(reviewed, fileId)).source.state).toBe('removed');
  const bad = fileIdFor(reviewed, { path: '../outside', previousPath: 'old' });
  await expect(port.previewPullFile(reviewed, bad)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(fetcher).toHaveBeenCalledTimes(3);
  await expect(port.previewPullFile(reviewed, fileId)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it.each([
  [{ type: 'symlink' }, 'unavailable'], [{ type: 'submodule' }, 'unavailable'],
  [{ ...source, encoding: 'none', size: 2 ** 20 }, 'too_large'],
  [{ ...source, content: '!' }, 'unavailable'], [{ ...source, sha: 'd'.repeat(40) }, 'unavailable'],
  [{ ...source, path: 'elsewhere' }, 'unavailable'],
] as const)('does not present ambiguous contents as empty text (%#)', async (contents, state) => {
  const { port } = github(Response.json([file]), Response.json(contents));
  expect(await port.previewPullFile(reviewed, fileId)).toMatchObject({ source: { state }, diff: { state: 'unavailable' } });
});

it('lists pull request files with their previous paths', async () => {
  const { fetcher, port } = github(Response.json([
    { filename: 'src/new-name.ts', previous_filename: '.github/workflows/ci.yml', status: 'renamed' },
    { filename: 'README.md', status: 'modified' },
  ]));
  expect(await port.pullFiles(15)).toEqual({
    files: [{ path: 'src/new-name.ts', previousPath: '.github/workflows/ci.yml' }, { path: 'README.md', previousPath: null }],
    complete: true,
  });
  expect(sent(fetcher)).toEqual([{ method: 'GET', url: `${repo}/pulls/15/files?per_page=100` }]);
});

it('reports an incomplete file list at 3,000 files', async () => {
  const { fetcher, port } = github();
  for (let page = 1; page <= 30; page += 1) {
    const files = Array.from({ length: 100 }, (_, index) => ({ filename: `src/file-${page}-${index}.ts` }));
    fetcher.mockResolvedValueOnce(Response.json(files, page < 30 ? linked(`/repositories/81/pulls/15/files?per_page=100&page=${page + 1}`) : {}));
  }
  const listing = await port.pullFiles(15);
  expect(listing.files).toHaveLength(3_000);
  expect(listing.complete).toBe(false);
});

it('keeps only closing issues in this repository', async () => {
  const { fetcher, port } = github(Response.json({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [
    { number: 30, repository: { databaseId: 81 } }, { number: 4, repository: { databaseId: 99 } }, { number: 31, repository: { databaseId: 81 } },
  ] } } } } }));
  expect(await port.closingIssueNumbers(15)).toEqual([30, 31]);
  expect(sent(fetcher)).toEqual([{
    method: 'POST', url: `${api}/graphql`,
    body: {
      query: expect.stringContaining('closingIssuesReferences(first: 50) { nodes { number repository { databaseId } } }'),
      variables: { owner: 'octo-org', name: 'widgets', number: 15 },
    },
  }]);
});

it('marks a draft pull request ready for review', async () => {
  const { fetcher, port } = github(
    Response.json({ node_id: 'PR_x', draft: true }),
    Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } }),
    Response.json({ node_id: 'PR_x', draft: false }),
  );
  await port.markReadyForReview(12);
  await port.markReadyForReview(12);
  expect(sent(fetcher)).toEqual([
    { method: 'GET', url: `${repo}/pulls/12` },
    {
      method: 'POST', url: `${api}/graphql`,
      body: {
        query: expect.stringContaining('markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId })'),
        variables: { pullRequestId: 'PR_x' },
      },
    },
    { method: 'GET', url: `${repo}/pulls/12` },
  ]);
});

it('reads a file at a commit', async () => {
  const text = '# Plan — pagination\n\n```json\n{ "summary": "Encode the cursor, then document large imports." }\n```\n';
  // GitHub wraps the base64 content at 60 characters.
  const content = Buffer.from(text).toString('base64').replace(/.{60}/g, '$&\n');
  const { fetcher, port } = github(
    Response.json({ type: 'file', encoding: 'base64', content, name: 'plan.md' }),
    new Response('', { status: 404 }),
    Response.json([{ type: 'file', name: 'plan.md' }]),
    Response.json({ type: 'symlink', target: '../../outside.md' }),
    Response.json({ type: 'file', encoding: 'none', content: '' }),
  );
  expect(await port.fileAt('docs/plans/issue-4/plan.md', 'abc')).toBe(text);
  expect(await port.fileAt('docs/plans/issue-4/adr.md', 'abc')).toBeNull();
  expect(await port.fileAt('docs/plans/issue-4', 'abc')).toBeNull();
  expect(await port.fileAt('docs/plans/issue-4/link.md', 'abc')).toBeNull();
  expect(await port.fileAt('docs/big data/plan #1.md', 'def')).toBe('');
  expect(sent(fetcher).map(({ url }) => url)).toEqual([
    `${repo}/contents/docs/plans/issue-4/plan.md?ref=abc`, `${repo}/contents/docs/plans/issue-4/adr.md?ref=abc`,
    `${repo}/contents/docs/plans/issue-4?ref=abc`, `${repo}/contents/docs/plans/issue-4/link.md?ref=abc`,
    `${repo}/contents/docs/big%20data/plan%20%231.md?ref=def`,
  ]);
});

it('reads branch heads and scan-safe file content', async () => {
  const text = '<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n';
  const { fetcher, port } = github(
    Response.json({
      commit: { sha: 'base-1' }, protected: true,
      protection: { required_status_checks: {
        contexts: ['legacy'], checks: [{ context: 'required', app_id: null }],
      } },
    }),
    Response.json([]),
    Response.json({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') }),
    new Response('', { status: 404 }),
    Response.json({ type: 'file', encoding: 'none', content: '' }),
  );
  await expect(port.branch('main')).resolves.toEqual({
    sha: 'base-1', requiredChecks: [
      { context: 'legacy', appId: null },
      { context: 'required', appId: null },
    ],
  });
  await expect(port.fileForScan('src/a.ts', 'head-1')).resolves.toEqual({ status: 'text', text });
  await expect(port.fileForScan('src/deleted.ts', 'head-1')).resolves.toEqual({ status: 'missing' });
  await expect(port.fileForScan('src/big.ts', 'head-1')).resolves.toEqual({ status: 'unavailable' });
  expect(sent(fetcher).map(({ url }) => url)).toEqual([
    `${repo}/branches/main`, `${repo}/rules/branches/main?per_page=100`, `${repo}/contents/src/a.ts?ref=head-1`,
    `${repo}/contents/src/deleted.ts?ref=head-1`, `${repo}/contents/src/big.ts?ref=head-1`,
  ]);
});

it('includes required checks from active rulesets applying to a branch', async () => {
  const { fetcher, port } = github(
    Response.json({
      commit: { sha: 'base-1' }, protected: true,
      protection: { required_status_checks: {
        contexts: ['legacy'], checks: [{ context: 'classic-app-check', app_id: 12 }],
      } },
    }),
    Response.json([
      { type: 'required_linear_history' },
      { type: 'required_status_checks', parameters: {
        required_status_checks: [
          { context: 'ruleset-check', integration_id: 34 },
          { context: 'classic-app-check', integration_id: 12 },
        ],
      } },
    ]),
  );

  await expect(port.branch('main')).resolves.toEqual({
    sha: 'base-1',
    requiredChecks: [
      { context: 'legacy', appId: null },
      { context: 'classic-app-check', appId: 12 },
      { context: 'ruleset-check', appId: 34 },
    ],
  });
  expect(sent(fetcher).map(({ method, url }) => ({ method, url }))).toEqual([
    { method: 'GET', url: `${repo}/branches/main` },
    { method: 'GET', url: `${repo}/rules/branches/main?per_page=100` },
  ]);
});

it('lists the files changed between two commits', async () => {
  const { fetcher, port } = github(
    Response.json({ status: 'ahead', files: [
      { filename: 'docs/plans/issue-4/plan.md', status: 'modified' },
      { filename: 'src/cursor.ts', previous_filename: 'src/page.ts', status: 'renamed' },
    ] }),
    Response.json({ status: 'ahead', files: Array.from({ length: 300 }, (_, index) => ({ filename: `src/file-${index}.ts` })) }),
    new Response('', { status: 404 }),
  );
  expect(await port.compare('abc', 'def')).toEqual({
    files: [{ path: 'docs/plans/issue-4/plan.md', previousPath: null }, { path: 'src/cursor.ts', previousPath: 'src/page.ts' }],
    complete: true,
  });
  const listing = await port.compare('abc', 'def');
  expect(listing.files).toHaveLength(300);
  expect(listing.complete).toBe(false);
  expect(await port.compare('abc', 'gone')).toEqual({ files: [], complete: false });
  expect(sent(fetcher)).toEqual([
    { method: 'GET', url: `${repo}/compare/abc...def` }, { method: 'GET', url: `${repo}/compare/abc...def` },
    { method: 'GET', url: `${repo}/compare/abc...gone` },
  ]);
});

it('reports comparison ancestry separately from changed files', async () => {
  const { port } = github(
    Response.json({ status: 'ahead', files: [] }),
    Response.json({ status: 'diverged', files: [] }),
    new Response('', { status: 404 }),
  );
  await expect(port.compareAncestry('base', 'head')).resolves.toBe('ahead');
  await expect(port.compareAncestry('base', 'other')).resolves.toBe('diverged');
  await expect(port.compareAncestry('gone', 'head')).resolves.toBeNull();
});

it('checks whether a commit SHA exists on GitHub (200 -> true, 404/422 -> false, 500 -> throws)', async () => {
  const { fetcher, port } = github(
    Response.json({ sha: 'abc123' }),
    new Response('', { status: 404 }),
    new Response('', { status: 422 }),
    new Response('', { status: 500 }),
  );
  await expect(port.hasCommit('abc123')).resolves.toBe(true);
  await expect(port.hasCommit('missing')).resolves.toBe(false);
  await expect(port.hasCommit('invalid')).resolves.toBe(false);
  await expect(port.hasCommit('err500')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(sent(fetcher)).toEqual([
    { method: 'GET', url: `${repo}/git/commits/abc123` },
    { method: 'GET', url: `${repo}/git/commits/missing` },
    { method: 'GET', url: `${repo}/git/commits/invalid` },
    { method: 'GET', url: `${repo}/git/commits/err500` },
  ]);
});

it('reads a comparison without a file list as incomplete', async () => {
  const { fetcher, port } = github(Response.json({ status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, commits: [] }));
  expect(await port.compare('abc', 'def')).toEqual({ files: [], complete: false });
  expect(sent(fetcher)).toEqual([{ method: 'GET', url: `${repo}/compare/abc...def` }]);
});

it('lists the latest check runs for a commit', async () => {
  const { fetcher, port } = github(Response.json({ total_count: 2, check_runs: [
    { id: 1, name: 'build', status: 'completed', conclusion: 'success', html_url: 'https://github.com/octo-org/widgets/runs/1',
      app: { id: 55 } },
    { id: 2, name: 'lint', status: 'queued', conclusion: null, html_url: null, app: { id: 56 } },
  ] }));
  expect(await port.checkRuns('abc123')).toEqual([
    { id: 1, name: 'build', status: 'completed', conclusion: 'success', url: 'https://github.com/octo-org/widgets/runs/1', appId: 55 },
    { id: 2, name: 'lint', status: 'queued', conclusion: null, url: null, appId: 56 },
  ]);
  expect(sent(fetcher)).toEqual([{ method: 'GET', url: `${repo}/commits/abc123/check-runs?filter=latest&per_page=100` }]);
});

it('reads commit statuses and ignores the combined state', async () => {
  const { fetcher, port } = github(Response.json({ sha: 'abc123', state: 'pending', statuses: [
    { context: 'ci/external', state: 'success', target_url: 'https://ci.example/build/1' },
    { context: 'deploy', state: 'failure', target_url: 'javascript:alert(1)' },
    { context: 'audit', state: 'pending', target_url: null },
  ] }));
  expect(await port.statuses('abc123')).toEqual([
    { context: 'ci/external', state: 'success', url: 'https://ci.example/build/1' },
    { context: 'deploy', state: 'failure', url: null },
    { context: 'audit', state: 'pending', url: null },
  ]);
  expect(sent(fetcher)).toEqual([{ method: 'GET', url: `${repo}/commits/abc123/status?per_page=100` }]);
});

it('lists the workflow runs for a head SHA', async () => {
  const { fetcher, port } = github(Response.json({ total_count: 2, workflow_runs: [
    {
      id: 777, status: 'completed', conclusion: 'action_required', event: 'pull_request', head_sha: 'abc123',
      pull_requests: [{ number: 15 }], html_url: 'https://github.com/octo-org/widgets/actions/runs/777',
    },
    { id: 778, status: null, conclusion: null, event: 'dynamic', head_sha: 'abc123', pull_requests: null, html_url: null },
  ] }));
  expect(await port.workflowRuns('abc123')).toEqual([
    {
      id: '777', status: 'completed', conclusion: 'action_required', event: 'pull_request', headSha: 'abc123', pullNumbers: [15],
      url: 'https://github.com/octo-org/widgets/actions/runs/777',
    },
    { id: '778', status: '', conclusion: null, event: 'dynamic', headSha: 'abc123', pullNumbers: [], url: null },
  ]);
  expect(sent(fetcher)).toEqual([{ method: 'GET', url: `${repo}/actions/runs?head_sha=abc123&per_page=100` }]);
});

it('includes failures from later status pages and rejects missing or foreign-head check evidence', async () => {
  const status = { id: 11, context: 'external', state: 'failure', target_url: 'https://ci.example/11' };
  const { port } = github(
    Response.json({ sha: 'abc123', total_count: 2, statuses: [{ context: 'first', state: 'success' }] }, linked('/status?page=2')),
    Response.json({ sha: 'abc123', total_count: 2, statuses: [status] }),
    Response.json({ sha: 'abc123', total_count: 2, statuses: [status] }),
    Response.json({ total_count: 1, check_runs: [] }),
    Response.json({ total_count: 1, workflow_runs: [] }),
    Response.json({ check_runs: [{ name: 'unit', status: 'completed', conclusion: 'success', head_sha: 'other' }] }),
  );
  expect(await port.statuses('abc123')).toEqual([
    { context: 'first', state: 'success', url: null },
    { id: 11, context: 'external', state: 'failure', url: 'https://ci.example/11' },
  ]);
  await expect(port.statuses('abc123')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.checkRuns('abc123')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.workflowRuns('abc123')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.checkRuns('abc123')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('rejects combined status pages without the requested commit, including later pages', async () => {
  const status = { context: 'external', state: 'success' };
  const { port } = github(
    Response.json({ sha: 'other', total_count: 0, statuses: [] }),
    Response.json({ sha: 'abc123', total_count: 2, statuses: [status] }, linked('/status?page=2')),
    Response.json({ sha: 'other', total_count: 2, statuses: [{ ...status, context: 'lint' }] }),
    Response.json({ total_count: 1, statuses: [status] }),
  );
  await expect(port.statuses('abc123')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.statuses('abc123')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.statuses('abc123')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it.each([
  ['checkRuns', { check_runs: [] }],
  ['statuses', { sha: 'abc123', statuses: [] }],
  ['workflowRuns', { workflow_runs: [] }],
] as const)('does not call a capped %s listing complete', async (method, page) => {
  const { fetcher, port } = github();
  fetcher.mockImplementation(async () => Response.json(page, linked('/resource?page=next')));
  await expect(port[method]('abc123')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('does not count overlapping pages or another head’s workflows as a complete observation', async () => {
  const job = { id: 9, name: 'unit', status: 'completed', conclusion: 'success' };
  const status = { context: 'external', state: 'success' };
  const run = { id: 8, status: 'completed', conclusion: 'success', head_sha: 'abc', event: 'push' };
  const { port } = github(
    Response.json({ check_runs: [job], total_count: 2 }, linked('/jobs?page=2')),
    Response.json({ check_runs: [job], total_count: 2 }),
    Response.json({ sha: 'abc', statuses: [status, status], total_count: 2 }),
    Response.json({ workflow_runs: [run, run], total_count: 2 }),
    Response.json({ workflow_runs: [run], total_count: 1 }),
  );
  await expect(port.checkRuns('abc')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.statuses('abc')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.workflowRuns('abc')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.workflowRuns('def')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

const checkHead = 'a'.repeat(40);
const failedRun = {
  id: 801, head_sha: checkHead, app: { id: 55 }, name: 'unit', status: 'completed', conclusion: 'failure',
  output: { annotations_count: 1 },
};
const annotation = {
  path: 'tests/format.test.ts', start_line: 8, end_line: 8, start_column: 2, end_column: 14,
  annotation_level: 'failure', title: 'format assertion', message: 'Expected 4, received 2.', raw_details: null,
};

it('reads only failed checks and complete annotation pages, returning identities without annotation text', async () => {
  const { fetcher, port } = github(
    Response.json({ total_count: 3, check_runs: [
      { ...failedRun, id: 800, name: 'build', conclusion: 'success' },
      { ...failedRun, id: 799, name: 'docs', status: 'queued', conclusion: null },
    ] }, linked('/check-runs?page=2')),
    Response.json({ total_count: 3, check_runs: [{ ...failedRun, output: { annotations_count: 2 } }] }),
    Response.json([{ ...annotation, message: 'Trailing spaces not allowed.' }], linked('/annotations?page=2')),
    Response.json([{ ...annotation, message: 'Expected 5, received 2.', start_column: null, end_column: null }]),
  );
  const results = await port.failureEvidence!(checkHead);
  expect(results).toHaveLength(2);
  expect(results[0]).toEqual({
    name: 'unit', appId: 55, checkRunId: 801, path: annotation.path, sourceRule: 'trailing_whitespace',
    location: { startLine: 8, endLine: 8, startColumn: 2, endColumn: 14 },
    diagnosticDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(results[1]?.sourceRule).toBeUndefined();
  expect(results[0]!.diagnosticDigest).not.toBe(results[1]!.diagnosticDigest);
  expect(JSON.stringify(results).includes('Expected')).toBe(false);
  expect(sent(fetcher)).toEqual([
    { method: 'GET', url: `${repo}/commits/${checkHead}/check-runs?filter=latest&per_page=100` },
    { method: 'GET', url: `${api}/check-runs?page=2` },
    { method: 'GET', url: `${repo}/check-runs/801/annotations?per_page=100` },
    { method: 'GET', url: `${api}/annotations?page=2` },
  ]);
});

it.each([
  { app: null }, { id: undefined }, { head_sha: undefined }, { conclusion: 'timed_out' },
  { output: {} }, { output: { annotations_count: 0 } }, { output: { annotations_count: 201 } },
])('does not use a failed run without bounded, identified annotations (%#)', async (patch) => {
  const { fetcher, port } = github(Response.json({ check_runs: [{ ...failedRun, ...patch }] }));
  expect(await port.failureEvidence!(checkHead)).toEqual([]);
  expect(fetcher).toHaveBeenCalledOnce();
});

it.each([
  { annotation_level: 'warning' }, { path: '../other' }, { path: 'missing//name' }, { path: '.github/workflows/ci.yml' },
  { message: 'Process completed with exit code 1.' }, { message: 'Command failed with exit code 1' }, { message: 'failure' },
  { message: ' ' }, { message: 'x'.repeat(65_537) }, { start_line: 0 }, { end_line: 7 }, { end_column: 1 },
  { start_column: null }, { end_line: 9 },
])('does not treat malformed, generic or non-failure annotations as proof (%#)', async (patch) => {
  const { port } = github(Response.json({ check_runs: [failedRun] }), Response.json([{ ...annotation, ...patch }]));
  expect(await port.failureEvidence!(checkHead)).toEqual([]);
});

it('refuses duplicate latest jobs, missing annotations and partial diagnostics without looking up raw logs', async () => {
  const another = { ...failedRun, id: 802 };
  const { fetcher, port } = github(
    Response.json({ check_runs: [failedRun, another] }),
    Response.json({ check_runs: [failedRun] }), Response.json([]),
    Response.json({ check_runs: [failedRun] }), Response.json([annotation], linked('/more')),
    Response.json([], linked('/more')),
    Response.json({ check_runs: [failedRun] }), new Response(null, { status: 403 }),
  );
  for (let n = 0; n < 4; n++) expect(await port.failureEvidence!(checkHead)).toEqual([]);
  expect(fetcher).toHaveBeenCalledTimes(8);
  expect(sent(fetcher).every(({ method, url }) => method === 'GET' && !String(url).includes('logs'))).toBe(true);
});

it('does not fan out on many failing jobs, exceed the diagnostic budget, or ignore grant renewal and backoff', async () => {
  const many = Array.from({ length: 11 }, (_, i) => ({ ...failedRun, id: i + 1, name: `job-${i}` }));
  const { fetcher, port } = github(
    Response.json({ check_runs: many }),
    Response.json({ check_runs: [failedRun, { ...many[0], output: { annotations_count: 200 } }] }),
    Response.json([annotation]),
    Response.json({ check_runs: [failedRun] }), new Response(null, { status: 401 }),
    Response.json({ check_runs: [failedRun] }), new Response(null, { status: 429 }),
  );
  expect(await port.failureEvidence!(checkHead)).toEqual([]);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(await port.failureEvidence!(checkHead)).toEqual([]);
  expect(fetcher).toHaveBeenCalledTimes(3);
  await expect(port.failureEvidence!(checkHead)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  await expect(port.failureEvidence!(checkHead)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
});

it('identifies an overlong native review without skipping it or clipping its evidence', async () => {
  const review = {
    id: 72, node_id: 'RR_large', is_copilot_code_review: true, state: 'COMMENTED', commit_id: checkHead,
    user: { login: 'reviewer' }, submitted_at: '2026-12-05T10:00:00Z', body: 'x'.repeat(4_001),
  };
  const { port } = github(Response.json([review]), new Response(null, { status: 500 }));
  const incomplete = { status: 'incomplete', reason: 'REVIEW_FEEDBACK_TOO_LARGE', headSha: checkHead, providerRef: 'RR_large' };
  expect(await port.observeCopilotReview({ pullNumber: 15, headSha: checkHead, providerRef: 'pending' }))
    .toEqual(incomplete);
  const capped = github(
    Response.json([review], linked('/more')), Response.json([], linked('/more')), Response.json([], linked('/more')),
  );
  expect(await capped.port.observeCopilotReview({ pullNumber: 15, headSha: checkHead, providerRef: 'RR_large' }))
    .toEqual(incomplete);
});

it('approves a held workflow run and expects 201', async () => {
  const { fetcher, port } = github(Response.json({}, { status: 201 }), new Response(null, { status: 204 }));
  await port.approveWorkflowRun('777');
  await expect(port.approveWorkflowRun('777')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.approveWorkflowRun('../777')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(sent(fetcher)).toEqual([
    { method: 'POST', url: `${repo}/actions/runs/777/approve` }, { method: 'POST', url: `${repo}/actions/runs/777/approve` },
  ]);
});

it('returns the permissions of the installation that includes the repository', async () => {
  const { fetcher, port } = github(
    Response.json({ total_count: 2, installations: [
      { id: 1, account: { login: 'someone' }, permissions: { issues: 'read' } },
      { id: 2, account: { login: 'octo-org' }, permissions: { issues: 'write', pull_requests: 'write', actions: 'write' } },
    ] }),
    Response.json({ total_count: 1, repositories: [{ id: 5 }] }),
    Response.json({ total_count: 2, repositories: [{ id: 80 }, { id: 81 }] }),
  );
  expect(await port.installationPermissions()).toEqual({ issues: 'write', pull_requests: 'write', actions: 'write' });
  expect(sent(fetcher)).toEqual([
    { method: 'GET', url: `${api}/user/installations?per_page=100` },
    { method: 'GET', url: `${api}/user/installations/1/repositories?per_page=100` },
    { method: 'GET', url: `${api}/user/installations/2/repositories?per_page=100` },
  ]);
});

it('returns null permissions when no installation includes the repository', async () => {
  const { fetcher, port } = github(
    Response.json({ installations: [{ id: 1, permissions: { issues: 'write' } }] }),
    Response.json({ repositories: [{ id: 80 }] }),
    Response.json({ installations: [] }),
  );
  expect(await port.installationPermissions()).toBeNull();
  expect(await port.installationPermissions()).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(3);
});

const caps: [string, number, unknown, (port: GitHubPort) => Promise<unknown>][] = [
  ['requesterComments', 5, [], (port) => port.requesterComments(12, 'requester')],
  ['subIssueIds', 3, [], (port) => port.subIssueIds(12)],
  ['blockedByIds', 2, [], (port) => port.blockedByIds(12)],
  ['pullFiles', 30, [], (port) => port.pullFiles(15)],
  ['installationPermissions', 5, { installations: [] }, (port) => port.installationPermissions()],
];

it.each(caps)('reads at most the capped pages for %s (%i)', async (_method, pages, page, call) => {
  const { fetcher, port } = github();
  fetcher.mockImplementation(async () => Response.json(page, linked('/resource?per_page=100&page=next')));
  await call(port);
  expect(fetcher).toHaveBeenCalledTimes(pages);
});

it('reads at most 10 pages of repositories for each installation', async () => {
  const { fetcher, port } = github(Response.json({ installations: [{ id: 1, permissions: {} }] }));
  fetcher.mockImplementation(async () => Response.json({ repositories: [{ id: 80 }] }, linked('/resource?per_page=100&page=next')));
  expect(await port.installationPermissions()).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(11);
});

it('rejects malformed provider payloads as PROVIDER_ERROR', async () => {
  const { port } = github(
    Response.json({ login: 'requester', id: '42' }),
    Response.json({ sha: 'abc123', state: 'pending', statuses: [{ context: 'ci', state: 'unknown', target_url: null }] }),
    Response.json({ installations: [{ id: 1, permissions: { issues: 1 } }] }),
    Response.json({ data: { repository: null } }),
  );
  await expect(port.viewer()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.statuses('abc123')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.installationPermissions()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.copilotAssignable()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('parses live PR metadata and merges a pull request via PUT with sha and merge_method', async () => {
  const { fetcher, port } = github(
    Response.json({
      ...pull, title: 'Add plan and ADR for issue #32', mergeable: true, mergeable_state: 'clean',
      additions: 83, deletions: 0, changed_files: 2,
    }),
    Response.json({ merged: true, sha: 'merged-sha-1' }),
    new Response(JSON.stringify({ message: 'Head branch was modified' }), { status: 409 }),
    new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 }),
  );
  expect(await port.pull(15)).toMatchObject({
    number: 15, title: 'Add plan and ADR for issue #32', mergeable: true, mergeableState: 'clean',
    additions: 83, deletions: 0, changedFiles: 2,
  });
  expect(await port.mergePull(15, { method: 'squash', sha: 'abc123' })).toEqual({ sha: 'merged-sha-1' });
  await expect(port.mergePull(15, { method: 'merge', sha: 'old' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(port.mergePull(15, { method: 'rebase', sha: 'abc123' })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(sent(fetcher)[1]).toEqual({
    method: 'PUT', url: `${repo}/pulls/15/merge`, body: { merge_method: 'squash', sha: 'abc123' },
  });
});

it('normalizes 422 and 403 Copilot code review request failures', async () => {
  const { port } = github(
    Response.json({ failure_reason: 'ACTOR_FLAGGED' }, { status: 422 }),
    Response.json({ failure_reason: 'NOT_ELIGIBLE' }, { status: 422 }),
    Response.json({ failure_reason: 'OTHER_REASON' }, { status: 422 }),
    Response.json({ failure_reason: 123 }, { status: 422 }),
    Response.json({ message: 'Unprocessable' }, { status: 422 }),
    Response.json({ message: 'Forbidden' }, { status: 403 }),
    new Response('null', { status: 403, headers: { 'content-type': 'application/json' } }),
  );
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({ status: 'skipped', reason: 'ACTOR_FLAGGED' });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({ status: 'skipped', reason: 'NOT_ELIGIBLE' });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({ status: 'skipped', reason: 'UNAVAILABLE' });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({ status: 'skipped', reason: 'UNAVAILABLE' });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({ status: 'skipped', reason: 'UNAVAILABLE' });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({ status: 'skipped', reason: 'ACCESS_DENIED' });
  await expect(port.requestCopilotReview({ pullNumber: 15 })).resolves.toEqual({ status: 'skipped', reason: 'ACCESS_DENIED' });
});

it('handles Copilot review observation errors, pagination caps, pending/null refs, and filtered comments', async () => {
  // Provider error on reviews -> skipped; non-provider error -> rethrows.
  const reviewProviderErr = github();
  reviewProviderErr.fetcher.mockImplementation(async () => new Response('', { status: 500 }));
  await expect(reviewProviderErr.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_1' }))
    .resolves.toEqual({ status: 'skipped', reason: 'PROVIDER_ERROR' });
  const reviewAccessErr = github(new Response('', { status: 403 }));
  await expect(reviewAccessErr.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_1' }))
    .rejects.toMatchObject({ code: 'ACCESS_DENIED' });

  // Truncated reviews listing (>3 pages) -> skipped PROVIDER_ERROR.
  const cappedReviews = github();
  cappedReviews.fetcher.mockImplementation(async () =>
    Response.json([], linked('/repositories/81/pulls/15/reviews?per_page=100&page=next')));
  await expect(cappedReviews.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_1' }))
    .resolves.toEqual({ status: 'skipped', reason: 'PROVIDER_ERROR' });

  // Pending ref with no matching review stays pending; matching by headSha when providerRef is pending or null.
  const matching = github(
    Response.json([]),
    Response.json([
      { id: 70, node_id: 'RR_pend', state: 'PENDING', is_copilot_code_review: true, commit_id: 'abc' },
    ]),
    Response.json([
      {
        id: 71, node_id: 'RR_null_ref', state: 'COMMENTED', is_copilot_code_review: true, commit_id: 'abc',
        submitted_at: '2026-12-05T10:00:00Z', user: { login: 'copilot-pull-request-reviewer[bot]' },
      },
    ]),
    Response.json([
      {
        id: 81, pull_request_review_id: 71, path: 'src/a.ts', line: null, original_line: 14, commit_id: 'abc',
        body: '   ', is_copilot_code_review: true, copilot_code_review_severity: null,
      },
      {
        id: 82, pull_request_review_id: 71, path: 'src/b.ts', line: null, original_line: null, commit_id: 'abc',
        body: 'Check null handling.', is_copilot_code_review: true,
      },
    ]),
    Response.json({ data: { repository: { pullRequest: { reviewThreads: {
      nodes: [], pageInfo: { hasNextPage: false },
    } } } } }),
    Response.json([]),
  );
  await expect(matching.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'pending' }))
    .resolves.toEqual({ status: 'pending', headSha: 'abc', providerRef: 'pending' });
  await expect(matching.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'pending' }))
    .resolves.toEqual({ status: 'pending', headSha: 'abc', providerRef: 'RR_pend' });
  await expect(matching.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: null }))
    .resolves.toEqual({
      status: 'completed', headSha: 'abc', providerRef: 'RR_null_ref',
      findings: [
        {
          severity: 'medium', path: 'src/b.ts',
          summary: 'Check null handling.', suggestion: 'Address the Copilot code review finding.',
        },
      ],
      feedback: [{ source: 'inline_comment', body: 'Check null handling.', path: 'src/b.ts' }],
    });

  // Comments endpoint: provider error, non-provider error, malformed payload, and truncated pagination.
  const doneReview = [{
    id: 72, node_id: 'RR_done', state: 'COMMENTED', is_copilot_code_review: true, commit_id: 'abc',
    submitted_at: '2026-12-05T10:00:00Z', user: { login: 'copilot-pull-request-reviewer[bot]' },
  }];
  const commentProviderErr = github(Response.json(doneReview));
  commentProviderErr.fetcher.mockImplementation(async () => new Response('', { status: 500 }));
  await expect(commentProviderErr.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual({ status: 'skipped', reason: 'PROVIDER_ERROR' });
  const commentErrors = github(
    Response.json(doneReview), new Response('', { status: 403 }),
    Response.json(doneReview), Response.json([{ id: 'bad' }]),
    Response.json(doneReview),
    Response.json([], linked('/repositories/81/pulls/15/comments?per_page=100&page=2')),
    Response.json([], linked('/repositories/81/pulls/15/comments?per_page=100&page=3')),
    Response.json([], linked('/repositories/81/pulls/15/comments?per_page=100&page=4')),
  );
  await expect(commentErrors.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(commentErrors.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual({ status: 'skipped', reason: 'MALFORMED' });
  await expect(commentErrors.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_done' }))
    .resolves.toEqual({ status: 'skipped', reason: 'PROVIDER_ERROR' });
});

it('handles missing branches, truncated rulesets, optional app IDs, and check runs without an app', async () => {
  const { port } = github(
    new Response('', { status: 404 }),
    Response.json({ commit: { sha: 'base-1' }, protection: null }),
    Response.json([], linked('/repositories/81/rules/branches/main?page=2')),
    Response.json([], linked('/repositories/81/rules/branches/main?page=3')),
    Response.json([], linked('/repositories/81/rules/branches/main?page=4')),
    Response.json([], linked('/repositories/81/rules/branches/main?page=5')),
    Response.json([], linked('/repositories/81/rules/branches/main?page=6')),
    Response.json({
      commit: { sha: 'base-2' },
      protection: { required_status_checks: { checks: [{ context: 'classic-no-app' }] } },
    }),
    Response.json([
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'rule-no-app' }] } },
    ]),
    Response.json({ commit: { sha: 'base-3' }, protection: null }),
    Response.json([]),
    Response.json({ check_runs: [{ name: 'ext', status: 'completed', conclusion: 'success', html_url: null, app: null }] }),
  );
  await expect(port.branch('missing')).resolves.toBeNull();
  await expect(port.branch('main')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.branch('main')).resolves.toEqual({
    sha: 'base-2',
    requiredChecks: [{ context: 'classic-no-app', appId: null }, { context: 'rule-no-app', appId: null }],
  });
  await expect(port.branch('plain')).resolves.toEqual({ sha: 'base-3', requiredChecks: [] });
  await expect(port.checkRuns('abc123')).resolves.toEqual([
    { name: 'ext', status: 'completed', conclusion: 'success', url: null, appId: null },
  ]);
});

it('handles malformed review timestamps, paginated threads, and null thread comment IDs in Copilot review observations', async () => {
  const user = { login: 'copilot-pull-request-reviewer[bot]' };
  const baseReview = {
    id: 71, node_id: 'RR_1', state: 'COMMENTED', is_copilot_code_review: true, commit_id: 'abc',
    submitted_at: '2026-12-05T10:00:00Z', user,
  };
  const inlineComment = {
    id: 81, pull_request_review_id: 71, path: 'src/a.ts', line: 10, original_line: 10, commit_id: 'abc',
    body: 'Handle edge case.', is_copilot_code_review: true, copilot_code_review_severity: 'high',
  };

  // 1. Missing submitted_at / user -> MALFORMED
  const missingMeta = github(
    Response.json([{ ...baseReview, submitted_at: null }]),
    Response.json([{ ...baseReview, submitted_at: 'not-a-date' }]),
    Response.json([
      baseReview,
      { ...baseReview, id: 72, node_id: 'RR_2', submitted_at: 'not-a-date' },
    ]),
  );
  await expect(missingMeta.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_1' }))
    .resolves.toEqual({ status: 'skipped', reason: 'MALFORMED' });
  await expect(missingMeta.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_1' }))
    .resolves.toEqual({ status: 'skipped', reason: 'MALFORMED' });
  await expect(missingMeta.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_1' }))
    .resolves.toEqual({ status: 'skipped', reason: 'MALFORMED' });

  // 2. A truncated thread listing cannot clear feedback already correlated with this review.
  const paginatedThreads = github(
    Response.json([baseReview]),
    Response.json([inlineComment]),
    Response.json({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: { nodes: [], pageInfo: { hasNextPage: true } },
          },
        },
      },
    }),
  );
  await expect(paginatedThreads.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_1' }))
    .resolves.toEqual({ status: 'incomplete', reason: 'REVIEW_FEEDBACK_TOO_LARGE', headSha: 'abc', providerRef: 'RR_1' });

  // 3. Multiple subsequent Copilot reviews + resolved thread comment with null databaseId -> completed
  const multiReviews = github(
    Response.json([
      baseReview,
      { ...baseReview, id: 72, node_id: 'RR_2', submitted_at: '2026-12-05T11:00:00Z' },
      { ...baseReview, id: 73, node_id: 'RR_3', submitted_at: '2026-12-05T12:00:00Z' },
    ]),
    Response.json([inlineComment]),
    Response.json({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [{
                isResolved: true, isOutdated: false,
                comments: { nodes: [{ databaseId: null }], pageInfo: { hasNextPage: false } },
              }],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      },
    }),
    Response.json([]),
  );
  await expect(multiReviews.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_1' }))
    .resolves.toMatchObject({
      status: 'completed', headSha: 'abc', providerRef: 'RR_1',
      findings: [{ severity: 'high', path: 'src/a.ts', line: 10, summary: 'Handle edge case.' }],
    });

  // 4. Malformed created_at on Copilot pull issue comment -> MALFORMED
  const badCommentDate = github(
    Response.json([baseReview]),
    Response.json([]),
    Response.json([{ id: 91, body: 'Summary comment.', user, created_at: 'not-a-date' }]),
  );
  await expect(badCommentDate.port.observeCopilotReview({ pullNumber: 15, headSha: 'abc', providerRef: 'RR_1' }))
    .resolves.toEqual({ status: 'skipped', reason: 'MALFORMED' });
});

it('creates a pull request via POST /pulls and parses the PullInfo response', async () => {
  const { fetcher, port } = github(
    Response.json({
      ...pull, number: 44, html_url: 'https://github.com/octo-org/widgets/pull/44',
      title: 'Fix pagination', body: 'Implements cursor paging', draft: true,
      head: { sha: 'deadbeef', ref: 'factory/issue-42-abcd1234', repo: { id: 81 } },
      base: { ref: 'main', sha: 'base0001' },
      user: requester,
    }, { status: 201 }),
    Response.json({ number: 'bad' }, { status: 201 }),
    new Response(JSON.stringify({ message: 'Validation Failed' }), { status: 422 }),
  );
  await expect(port.createPull({
    title: 'Fix pagination', body: 'Implements cursor paging',
    head: 'factory/issue-42-abcd1234', base: 'main', draft: true,
  })).resolves.toMatchObject({
    number: 44, url: 'https://github.com/octo-org/widgets/pull/44',
    title: 'Fix pagination', body: 'Implements cursor paging', draft: true,
    headSha: 'deadbeef', headRef: 'factory/issue-42-abcd1234', headRepoId: '81',
    baseRef: 'main', baseSha: 'base0001', authorLogin: 'requester', state: 'open', merged: false,
  });
  expect(sent(fetcher)[0]).toEqual({
    method: 'POST', url: `${repo}/pulls`,
    body: { title: 'Fix pagination', body: 'Implements cursor paging', head: 'factory/issue-42-abcd1234', base: 'main', draft: true },
  });
  await expect(port.createPull({
    title: 'Bad', body: '', head: 'feat/x', base: 'main', draft: false,
  })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.createPull({
    title: 'Dup', body: '', head: 'feat/x', base: 'main', draft: false,
  })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
});

it('updates a pull request body via PATCH /pulls/{pullNumber}', async () => {
  const { fetcher, port } = github(
    Response.json({ ...pull, number: 44, body: 'Updated summary\n\n<!-- marker -->' }),
    Response.json({ invalid: true }),
    new Response('', { status: 404 }),
  );
  await expect(port.updatePull(44, { body: 'Updated summary\n\n<!-- marker -->' })).resolves.toMatchObject({
    number: 44, body: 'Updated summary\n\n<!-- marker -->', headSha: 'abc123', baseRef: 'main',
  });
  expect(sent(fetcher)[0]).toEqual({
    method: 'PATCH', url: `${repo}/pulls/44`, body: { body: 'Updated summary\n\n<!-- marker -->' },
  });
  await expect(port.updatePull(44, { body: 'x' })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(port.updatePull(999, { body: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('finds an open pull request by head and base branch using owner:head filter', async () => {
  const wrongBase = {
    ...pull, number: 43, head: { sha: 'aaa', ref: 'factory/issue-42-abcd1234', repo: { id: 81 } }, base: { ref: 'develop' },
  };
  const matching = {
    ...pull, number: 44, html_url: 'https://github.com/octo-org/widgets/pull/44',
    head: { sha: 'bbb', ref: 'factory/issue-42-abcd1234', repo: { id: 81 } }, base: { ref: 'main' },
  };
  const { fetcher, port } = github(
    Response.json([wrongBase, matching]),
    Response.json([wrongBase]),
    Response.json([]),
    Response.json({ not: 'an array' }),
  );
  await expect(port.findPullByHead({ head: 'factory/issue-42-abcd1234', base: 'main' })).resolves.toMatchObject({
    number: 44, headRef: 'factory/issue-42-abcd1234', baseRef: 'main', headSha: 'bbb',
  });
  expect(sent(fetcher)[0]).toEqual({
    method: 'GET',
    url: `${repo}/pulls?head=octo-org%3Afactory%2Fissue-42-abcd1234&base=main&state=open&per_page=10`,
  });
  await expect(port.findPullByHead({ head: 'factory/issue-42-abcd1234', base: 'main' })).resolves.toBeNull();
  await expect(port.findPullByHead({ head: 'factory/issue-42-abcd1234', base: 'main' })).resolves.toBeNull();
  await expect(port.findPullByHead({ head: 'factory/issue-42-abcd1234', base: 'main' })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

