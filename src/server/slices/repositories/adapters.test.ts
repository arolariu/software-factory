import { context, logs, metrics, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { expect, it, vi } from 'vitest';
import { startBackendTelemetry } from '../../core/telemetry/sdk.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRepositoryProvider } from './adapters.js';
import { classifyIssueView } from './provider.js';
import type { RepositoryAccess } from './types.js';

const date = '2026-11-27T01:00:00Z';
const github: RepositoryAccess = {
  id: 'c', repoId: 'r', generation: 1, grantId: 'g', provider: 'github', repositoryId: '17', scope: '16', subject: '42',
  target: { host: 'tenant.ghe.com', scope: 'org', project: null, name: 'repo' },
};
const ado: RepositoryAccess = {
  ...github, provider: 'azure_devops', scope: 'project-guid', repositoryId: 'repo-guid',
  target: { host: 'dev.azure.com', scope: 'organization', project: 'Project Name', name: 'Repo Name' },
};
const user = { id: 42, login: 'me' };
const other = { id: 43, displayName: 'Other' };
const ghIssue = {
  number: 99, title: 'Bug report', state: 'open', user, created_at: date, assignees: [user], updated_at: date,
  body: 'Details', labels: [],
};
const ghPull = {
  number: 18, title: 'PR', state: 'open', user, head: { ref: 'topic', sha: 'head-1' }, base: { ref: 'main' }, draft: true,
};
const workItem = { id: 221, rev: 9, fields: {
  'System.TeamProject': 'Project Name', 'System.Title': 'Task', 'System.WorkItemType': 'Bug',
  'System.State': 'Custom Complete', 'System.CreatedDate': date, 'System.CreatedBy': other, 'System.Description': '<p>Task</p>',
} };
const next = { headers: { link: '<https://example.invalid/ignored>; rel="next"' } };

function adapter(responses: Response[], connection = github) {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  return { fetcher, client: createRepositoryProvider(connection, 'local-fixture', fetcher) };
}

it('retains the GitHub quota reset deadline for passive queue backoff', async () => {
  const reset = Math.ceil(Date.now() / 1000) + 300;
  const { client } = adapter([new Response('', { status: 403, headers: {
    'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset),
  } })]);
  await expect(client.issues()).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: expect.closeTo(300, -1) });
});

it('uses exact GitHub tenant paths, ignores link destinations and excludes PRs from complete issue pages', async () => {
  const { fetcher, client } = adapter([
    Response.json([ghIssue, { ...ghIssue, pull_request: {} }], next),
    Response.json([{ ...ghIssue, number: 100, state: 'closed', user: null, assignees: [] }]),
  ]);
  expect((await client.issues()).map(({ key, state }) => [key, state])).toEqual([['99', 'open'], ['100', 'closed']]);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'https://api.tenant.ghe.com/repositories/17/issues?state=all&per_page=100&page=1',
    'https://api.tenant.ghe.com/repositories/17/issues?state=all&per_page=100&page=2',
  ]);
  expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe('error');
});

it.each(['open', 'closed'] as const)('changes GitHub issue state to %s only at the reviewed revision', async (state) => {
  const old = { ...ghIssue, state: state === 'open' ? 'closed' : 'open' };
  const saved = { ...ghIssue, state };
  const { client, fetcher } = adapter([old, old, saved, saved].map(value => Response.json(value)));
  await expect(client.updateWorkItem!('99', 'stale', { state })).rejects.toMatchObject({ code: 'ISSUE_CHANGED' });
  expect((await client.updateWorkItem!('99', date, { state })).state).toBe(state);
  expect(fetcher.mock.calls[2]?.[1]).toMatchObject({ method: 'PATCH', body: JSON.stringify({ state }) });
  expect(await client.findUpdatedWorkItem!('99', { state })).toMatchObject({ state });
});

it('keeps the publication marker out of editable text and restores it on a body write', async () => {
  const marker = '\n\n<!-- software-factory:issue:24ef99e2-6fb0-4e11-b3c3-2b31e3380441 -->\n';
  const source = { ...ghIssue, body: `Details${marker}` };
  const { client, fetcher } = adapter([source, [], [], source, [], [], { ...source, body: `New${marker}` }].map(v => Response.json(v)));
  const edit = await client.editWorkItem!('99');
  expect(edit.available && edit.fields.find(field => field.name === 'description')?.value.content).toBe('Details');
  await client.updateWorkItem!('99', date, { body: 'New' });
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({ body: `New${marker}` });
});

it('rejects an oversized GitHub description before PATCH after restoring the marker', async () => {
  const body = 'Details\n\n<!-- software-factory:issue:24ef99e2-6fb0-4e11-b3c3-2b31e3380441 -->';
  const { client, fetcher } = adapter([Response.json({ ...ghIssue, body }), Response.json([]), Response.json([])]);
  await expect(client.updateWorkItem!('99', date, { body: 'x'.repeat(65_536) })).rejects.toMatchObject({
    code: 'INVALID_REQUEST', fields: [{ field: 'body', code: 'TOO_LONG' }],
  });
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
});

it('preserves the dispatch guard refusal when access changes before PATCH', async () => {
  const { client, fetcher } = adapter([Response.json(ghIssue)]);
  fetcher.mockRejectedValueOnce(new ApiFailure('ACCESS_UNVERIFIED'));
  await expect(client.updateWorkItem!('99', date, { state: 'closed' })).rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
});

it('normalizes GitHub close reasons on list and detail rows', async () => {
  const { client } = adapter([Response.json([
    { ...ghIssue, number: 1, state: 'closed', state_reason: 'completed' },
    { ...ghIssue, number: 2, state: 'closed', state_reason: 'not_planned' },
    { ...ghIssue, number: 3, state: 'closed', state_reason: 'reopened' },
    { ...ghIssue, number: 4, state: 'closed', state_reason: null },
    { ...ghIssue, number: 5, state: 'closed' },
  ])]);
  expect((await client.issues()).map(({ key, closeReason }) => [key, closeReason])).toEqual([
    ['1', 'completed'], ['2', 'not_planned'], ['3', 'reopened'], ['4', null], ['5', undefined],
  ]);
  const detail = adapter([
    Response.json({ ...ghIssue, state: 'closed', state_reason: 'not_planned' }),
    Response.json([]),
  ]);
  expect((await detail.client.issue('99', 5, null)).issue.closeReason).toBe('not_planned');
});

it.each([
  [{ state: 'open' }, 'open'],
  [{ state: 'open', closeReason: 'reopened' }, 'open'],
  [{ state: 'closed', closeReason: 'completed' }, 'closed'],
  [{ state: 'closed', closeReason: 'reopened' }, 'closed'],
  [{ state: 'closed', closeReason: null }, 'closed'],
  [{ state: 'closed' }, 'closed'],
  [{ state: 'closed', closeReason: 'not_planned' }, 'archived'],
] as const)('classifies issue view %#', (issue, expected) => {
  expect(classifyIssueView(issue)).toBe(expected);
});

it.each([
  [new Response('', { status: 401 }), 'ACCESS_DENIED'],
  [new Response('', { status: 403 }), 'ACCESS_DENIED'],
  [new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }), 'RATE_LIMITED'],
  [new Response('', { status: 403, headers: { 'retry-after': '1' } }), 'RATE_LIMITED'],
  [new Response('', { status: 429, headers: { 'retry-after': '1' } }), 'RATE_LIMITED'],
  [new Response('', { status: 404 }), 'ACCESS_DENIED'],
  [new Response('', { status: 502 }), 'PROVIDER_ERROR'],
  [new Response('invalid json'), 'PROVIDER_ERROR'],
  [Response.json({ bad: [] }), 'PROVIDER_ERROR'],
  [Response.json([null]), 'PROVIDER_ERROR'],
  [Response.json([{ ...ghIssue, state: 'unknown' }]), 'PROVIDER_ERROR'],
  [Response.json([{ ...ghIssue, state_reason: 'unknown' }]), 'PROVIDER_ERROR'],
  [Response.json([{ ...ghIssue, number: '{}' }]), 'PROVIDER_ERROR'],
])('fails a source rather than publishing a partial or malformed page (%#)', async (response, code) => {
  await expect(adapter([response]).client.issues()).rejects.toMatchObject({ code });
});

it('bounds pagination, and maps failed network requests without revealing upstream content', async () => {
  const { fetcher, client } = adapter([]);
  fetcher.mockImplementation(async () => Response.json([ghIssue], next));
  await expect(client.issues()).rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
  expect(fetcher).toHaveBeenCalledTimes(20);
  fetcher.mockRejectedValueOnce(new Error('private'));
  await expect(client.issues()).rejects.toThrow('PROVIDER_ERROR');
});

it('normalizes active, closed and merged pull requests and distinguishes authors', async () => {
  const { client, fetcher } = adapter([Response.json([
    ghPull,
    { ...ghPull, number: 19, state: 'closed', merged_at: date, user: other },
    { ...ghPull, number: 20, state: 'closed', user: null },
  ])], { ...github, target: { ...github.target, host: 'github.com' } });
  const pulls = await client.pullRequests();
  expect(pulls.map(({ state, origin }) => [state, origin])).toEqual([
    ['active', 'mine'], ['merged', 'other'], ['closed', 'unknown'],
  ]);
  expect(pulls[0]).not.toHaveProperty('checks');
  expect(fetcher.mock.calls[0]?.[0]).toContain('https://api.github.com/');
  await expect(adapter([new Response('', { status: 404 })]).client.pullRequests())
    .rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(adapter([Response.json([{ ...ghPull, state: 'invalid' }])]).client.pullRequests())
    .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('fetches exact GitHub issue detail and only the requested comments page', async () => {
  const { client, fetcher } = adapter([
    Response.json(ghIssue),
    Response.json([{ id: 1, user, created_at: date, body: 'Reply' }], next),
    Response.json([{ name: 'bug' }]),
    Response.json([user]),
  ]);
  const detail = await client.issue('99', 5, '2');
  expect(detail).toMatchObject({
    issue: { key: '99' }, description: { format: 'markdown', content: 'Details' },
    edit: { available: true, revision: date },
    comments: { nextCursor: '3', items: [{ id: '1', body: { format: 'markdown', content: 'Reply' } }] },
  });
  expect(detail.edit).toMatchObject({
    fields: [
      { name: 'title', value: 'Bug report' },
      { name: 'description', value: { format: 'markdown', content: 'Details' } },
      { name: 'labels', value: [], options: ['bug'] },
      { name: 'assignees', value: [{ id: '42', displayName: 'me' }], options: [{ id: '42', displayName: 'me' }] },
    ],
  });
  expect(fetcher.mock.calls[1]?.[0]).toContain('/issues/99/comments?per_page=5&page=2');
  await expect(client.issue('not-id', 5, null)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(adapter([new Response('', { status: 404 })]).client.issue('99', 5, null))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(adapter([Response.json({ ...ghIssue, pull_request: {} })]).client.issue('99', 5, null))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
  const plain = adapter([
    Response.json({ ...ghIssue, body: null }), Response.json([]), Response.json([]), Response.json([]),
  ]);
  expect((await plain.client.issue('99', 5, null)).description.content).toBe('');
});

it('declares GitHub issue edit capabilities and patches only normalized changed fields', async () => {
  const current = { ...ghIssue, labels: [{ name: 'bug' }, { name: 'frontend' }] };
  const updated = {
    ...current, title: 'Report @\u200balice', body: 'Keep &lt;!--text', labels: [{ name: 'frontend' }],
    assignees: [user], updated_at: '2026-12-03T00:00:00Z',
  };
  const { client, fetcher } = adapter([
    Response.json(current),
    Response.json([{ name: 'bug' }, { name: 'frontend' }]),
    Response.json([user, { id: 44, login: 'bob' }]),
    Response.json(updated),
  ]);
  const result = await client.updateWorkItem!('99', date, {
    title: 'Report @alice', body: 'Keep <!--text', labels: ['frontend'], assignees: ['42'],
  });
  expect(result).toMatchObject({ key: '99', title: updated.title, revision: updated.updated_at });
  const patch = fetcher.mock.calls[3]?.[1];
  expect(patch).toMatchObject({ method: 'PATCH', redirect: 'error' });
  expect(JSON.parse(String(patch?.body))).toEqual({
    title: 'Report @\u200balice', body: 'Keep &lt;!--text', labels: ['frontend'], assignees: ['me'],
  });
});

it('rejects stale GitHub revisions and unknown labels before PATCH', async () => {
  const current = { ...ghIssue, labels: [{ name: 'bug' }] };
  await expect(adapter([Response.json(current)]).client.updateWorkItem!('99', 'old-revision', { title: 'New' }))
    .rejects.toMatchObject({ code: 'ISSUE_CHANGED' });
  const { client, fetcher } = adapter([
    Response.json(current), Response.json([{ name: 'bug' }]), Response.json([user]),
  ]);
  await expect(client.updateWorkItem!('99', date, { labels: ['invented'] })).rejects.toMatchObject({
    code: 'INVALID_REQUEST',
  });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('canonicalizes GitHub issue text before no-op comparison and provider write', async () => {
  const { client } = adapter([]);
  expect(client.normalizeWorkItemChanges!({
    title: 'Report @alice', body: 'Keep <!--text',
  })).toEqual({
    title: 'Report @\u200balice', body: 'Keep &lt;!--text',
  });
});

it('updates Azure DevOps through a native revision-tested JSON patch and escapes outbound description HTML', async () => {
  const { client, fetcher } = adapter([
    Response.json({
      ...workItem,
      fields: Object.fromEntries(Object.entries({
        ...workItem.fields, 'System.State': 'Started',
      }).filter(([name]) => name !== 'System.Description')),
    }),
    Response.json({ value: [{ name: 'Started', category: 'InProgress' }] }),
    Response.json({
      ...workItem, rev: 10,
      fields: { ...workItem.fields, 'System.State': 'Started', 'System.Title': 'New @\u200balice',
        'System.Description': '&lt;b&gt;Details&lt;/b&gt; @\u200balice' },
    }),
  ], ado);
  const result = await client.updateWorkItem!('221', '9', {
    title: 'New @alice', body: '<b>Details</b> @alice',
  });
  expect(result).toMatchObject({ key: '221', title: 'New @\u200balice', revision: '10' });
  const request = fetcher.mock.calls[2]?.[1];
  expect(request?.method).toBe('PATCH');
  expect(JSON.parse(String(request?.body))).toEqual([
    { op: 'test', path: '/rev', value: 9 },
    { op: 'replace', path: '/fields/System.Title', value: 'New @\u200balice' },
    {
      op: 'add', path: '/fields/System.Description',
      value: '&lt;b&gt;Details&lt;/b&gt; @\u200balice',
    },
  ]);
});

it('canonicalizes Azure DevOps issue text once before no-op comparison and provider write', async () => {
  const { client } = adapter([], ado);
  expect(client.normalizeWorkItemChanges!({
    title: 'New @alice', body: '<b>Details</b> @alice', labels: ['bug'], assignees: ['42'],
  })).toEqual({
    title: 'New @\u200balice', body: '&lt;b&gt;Details&lt;/b&gt; @\u200balice',
    labels: ['bug'], assignees: ['42'],
  });
});

it('uses project WIQL and state categories instead of localized Azure Boards state names', async () => {
  const { client, fetcher } = adapter([
    Response.json({ workItems: [{ id: 221 }, { id: 222 }, { id: 999 }] }),
    Response.json({ value: [
      workItem,
      { ...workItem, id: 222, fields: { ...workItem.fields, 'System.State': 'Removed' } },
      { ...workItem, id: 999, fields: { ...workItem.fields, 'System.State': 'Started', 'System.AssignedTo': other } },
    ] }),
    Response.json({ value: [
      { name: 'Custom Complete', category: 'Completed' }, { name: 'Removed', category: 'Removed' },
      { name: 'Started', category: 'InProgress' },
    ] }),
  ], ado);
  expect((await client.issues()).map(({ state, closeReason }) => [state, closeReason])).toEqual([
    ['closed', 'completed'], ['closed', 'not_planned'], ['open', undefined],
  ]);
  expect(fetcher.mock.calls).toHaveLength(3);
  expect(fetcher.mock.calls[0]?.[0]).toContain('/organization/project-guid/_apis/wit/wiql');
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' });
  expect(fetcher.mock.calls[1]?.[0]).toContain('ids=221,222,999');
});

it.each([
  [[{ id: 221 }, { id: 221 }], [], 'PROVIDER_ERROR'],
  [[{ id: 221 }], [{ ...workItem, id: 50 }], 'PROVIDER_ERROR'],
  [[{ id: 221 }], [], 'ACCESS_UNVERIFIED'],
  [[{ id: 221 }], [{ ...workItem, fields: { ...workItem.fields, 'System.TeamProject': 'Private elsewhere' } }], 'NOT_FOUND'],
] as const)('rejects inconsistent project-scope Azure Boards pages (%#)', async (workItems, value, code) => {
  await expect(adapter([Response.json({ workItems }), Response.json({ value })], ado).client.issues())
    .rejects.toMatchObject({ code });
});

it('normalizes Azure pull requests, work item detail and the next opaque comment token', async () => {
  const { client, fetcher } = adapter([
    Response.json({ value: [{ pullRequestId: 12, title: 'PR', status: 'completed', sourceRefName: 'refs/heads/work', targetRefName: 'refs/heads/main', createdBy: other }] }),
    Response.json(workItem),
    Response.json({ value: [{ name: 'Custom Complete', category: 'Completed' }] }),
    Response.json({ comments: [
      { id: 1, createdBy: other, createdDate: date, text: '<p>Comment</p>', format: 'html' },
      { id: 2, createdBy: other, createdDate: date, text: '**Comment**', format: 'markdown' },
      { id: 3, createdBy: other, createdDate: date, text: 'Legacy comment' },
    ], continuationToken: 'continue' }),
  ], ado);
  expect((await client.pullRequests())[0]).toMatchObject({ state: 'merged', origin: 'other' });
  const detail = await client.issue('221', 10, 'opaque+cursor');
  expect(detail.issue.closeReason).toBe('completed');
  expect(detail.description).toEqual({ format: 'html', content: '<p>Task</p>' });
  expect(detail.edit).toEqual({
    available: false, reasonCode: 'CAPABILITY_UNAVAILABLE',
  });
  expect(detail.comments.nextCursor).toBe('continue');
  expect(detail.comments.items.map(({ body }) => body.format)).toEqual(['html', 'markdown', 'text']);
  expect(fetcher.mock.calls[3]?.[0]).toContain('continuationToken=opaque%2Bcursor');
});

it('maps every Azure pull request status and tolerates a missing merge commit', async () => {
  const base = { title: 'PR', sourceRefName: 'refs/heads/work', targetRefName: 'refs/heads/main', createdBy: other };
  const { client } = adapter([Response.json({ value: [
    { ...base, pullRequestId: 1, status: 'active', isDraft: true, lastMergeSourceCommit: { commitId: 'c1' } },
    { ...base, pullRequestId: 2, status: 'abandoned', createdBy: null },
    { ...base, pullRequestId: 3, status: 'completed' },
  ] })], ado);
  const pulls = await client.pullRequests();
  expect(pulls.map(({ state, draft, origin }) => [state, draft, origin])).toEqual([
    ['active', true, 'other'], ['closed', false, 'unknown'], ['merged', false, 'other'],
  ]);
  expect(pulls.every((pull) => !('checks' in pull))).toBe(true);
  await expect(adapter([Response.json({ value: [{ ...base, pullRequestId: 4, status: 'all' }] })], ado).client.pullRequests())
    .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('handles empty Azure Boards results, unknown state names and first comment pages', async () => {
  expect(await adapter([Response.json({ workItems: [] })], ado).client.issues()).toEqual([]);
  await expect(adapter([
    Response.json(workItem), Response.json({ value: [{ name: 'Other', category: 'Proposed' }] }),
  ], ado).client.issue('221', 10, null)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  const { client, fetcher } = adapter([
    Response.json(workItem),
    Response.json({ value: [{ name: 'Custom Complete', category: 'Completed' }] }),
    Response.json({ comments: [] }),
  ], ado);
  expect((await client.issue('221', 10, null)).comments).toEqual({ items: [], nextCursor: null });
  expect(fetcher.mock.calls[2]?.[0]).not.toContain('continuationToken');
});

it('paginates full 100-item Azure Boards pages and handles a null target project', async () => {
  const pageIds = Array.from({ length: 100 }, (_, index) => ({ id: index + 1 }));
  const items = pageIds.map(({ id }) => ({
    ...workItem, id, fields: { ...workItem.fields, 'System.TeamProject': null },
  }));
  const { client, fetcher } = adapter([
    Response.json({ workItems: pageIds }),
    Response.json({ value: items }),
    Response.json({ value: [{ name: 'Custom Complete', category: 'Completed' }] }),
    Response.json({ workItems: [] }),
  ], { ...ado, target: { ...ado.target, project: null } });

  const issues = await client.issues();
  expect(issues).toHaveLength(100);
  expect(issues[0]?.url).toBe('https://dev.azure.com/organization//_workitems/edit/1');
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it('updates and verifies GitHub work items across valid, invalid, closed, and mismatched responses', async () => {
  // Open GitHub issue update with title, body, labels, and assignees + verification match/mismatch.
  const updatedGh = {
    ...ghIssue, title: 'New title', body: 'New body',
    labels: [{ name: 'bug' }], assignees: [{ id: 42, login: 'me' }], updated_at: '2026-11-28T01:00:00Z',
  };
  const { client, fetcher } = adapter([
    // updateWorkItem reads editWorkItem (issue + labels + assignees), then PATCHes
    Response.json(ghIssue),
    Response.json([{ name: 'bug' }]),
    Response.json([user]),
    Response.json(updatedGh),
    // findUpdatedWorkItem matching
    Response.json(updatedGh),
    // findUpdatedWorkItem mismatching (closed, title, body, labels, assignees)
    Response.json({ ...updatedGh, state: 'closed' }),
    Response.json({ ...updatedGh, title: 'Other' }),
    Response.json({ ...updatedGh, body: 'Other' }),
    Response.json({ ...updatedGh, labels: [] }),
    Response.json({ ...updatedGh, assignees: [] }),
  ]);
  const saved = await client.updateWorkItem!('99', date, {
    title: 'New title', body: 'New body', labels: ['bug'], assignees: ['42'],
  });
  expect(saved.title).toBe('New title');
  expect(fetcher.mock.calls[3]?.[1]?.method).toBe('PATCH');
  expect(await client.findUpdatedWorkItem!('99', { title: 'New title', body: 'New body', labels: ['bug'], assignees: ['42'] })).not.toBeNull();
  for (let i = 0; i < 5; i++) {
    expect(await client.findUpdatedWorkItem!('99', { title: 'New title', body: 'New body', labels: ['bug'], assignees: ['42'] })).toBeNull();
  }

  // Closed GitHub issue rejects updateWorkItem with ISSUE_CHANGED.
  await expect(adapter([Response.json({ ...ghIssue, state: 'closed' })]).client.updateWorkItem!('99', date, { title: 'X' }))
    .rejects.toMatchObject({ code: 'ISSUE_CHANGED' });

  // Unknown assignee rejects with INVALID_REQUEST, and provider mismatch rejects with PROVIDER_ERROR.
  await expect(adapter([
    Response.json(ghIssue), Response.json([]), Response.json([user]),
  ]).client.updateWorkItem!('99', date, { assignees: ['999'] })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

  await expect(adapter([
    Response.json(ghIssue), Response.json([]), Response.json([user]), Response.json({ ...ghIssue, title: 'Stale' }),
  ]).client.updateWorkItem!('99', date, { title: 'Expected' })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

  // Body-only update (without title/labels/assignees), paginated comments cursor, and 100-item label/assignee pagination.
  const bodyOnly = adapter([
    Response.json(ghIssue), Response.json([]), Response.json([]),
    Response.json({ ...ghIssue, body: 'Only body' }),
    Response.json({ ...ghIssue, body: 'Only body' }),
  ]);
  expect((await bodyOnly.client.updateWorkItem!('99', date, { body: 'Only body' })).title).toBe('Bug report');
  expect(await bodyOnly.client.findUpdatedWorkItem!('99', { body: 'Only body' })).not.toBeNull();

  const hundredLabels = Array.from({ length: 100 }, (_, i) => ({ name: `l-${i}` }));
  const hundredUsers = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, login: `u-${i}` }));
  const pagedClient = createRepositoryProvider(github, 'local-fixture', vi.fn<typeof fetch>(async (url) => {
    const href = String(url);
    if (href.includes('/comments')) return Response.json([], next);
    if (href.includes('/labels') && href.includes('page=1')) return Response.json(hundredLabels, next);
    if (href.includes('/labels')) return Response.json([{ name: 'l-100' }]);
    if (href.includes('/assignees') && href.includes('page=1')) return Response.json(hundredUsers, next);
    if (href.includes('/assignees')) return Response.json([{ id: 101, login: 'u-100' }]);
    return Response.json(ghIssue);
  }));
  const fullDetail = await pagedClient.issue('99', 5, '2');
  expect(fullDetail.comments.nextCursor).toBe('3');

  // Direct editWorkItem on GitHub and Azure DevOps + unknown label rejection.
  expect(await adapter([Response.json(ghIssue), Response.json([]), Response.json([])]).client.editWorkItem!('99'))
    .toMatchObject({ available: true });
  await expect(adapter([Response.json(ghIssue), Response.json([]), Response.json([])]).client.updateWorkItem!('99', date, { labels: ['nope'] }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const adoOpen = { ...workItem, fields: { ...workItem.fields, 'System.State': 'Started' } };
  expect(await adapter([
    Response.json(adoOpen), Response.json({ value: [{ name: 'Started', category: 'InProgress' }] }),
  ], ado).client.editWorkItem!('221')).toMatchObject({ available: true });
  await expect(adapter([
    Response.json(adoOpen), Response.json({ value: [{ name: 'Started', category: 'InProgress' }] }),
    new Response(null, { status: 409 }),
  ], ado).client.updateWorkItem!('221', '9', { title: 'Conflict' })).rejects.toMatchObject({ code: 'ISSUE_CHANGED' });
  await expect(adapter([
    Response.json(adoOpen), Response.json({ value: [{ name: 'Started', category: 'InProgress' }] }),
    new Response(null, { status: 412 }),
  ], ado).client.updateWorkItem!('221', '9', { title: 'Precondition' })).rejects.toMatchObject({ code: 'ISSUE_CHANGED' });
  await expect(adapter([Response.json([{ ...ghIssue, title: '' }])]).client.issues())
    .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('updates and verifies Azure Boards work items across revision drift, unsupported fields, and mismatches', async () => {
  const openItem = { ...workItem, fields: { ...workItem.fields, 'System.State': 'Started' } };
  const updatedItem = { ...openItem, rev: 10, fields: { ...openItem.fields, 'System.Title': 'Renamed', 'System.Description': 'Updated' } };
  const states = [{ name: 'Started', category: 'InProgress' }, { name: 'Custom Complete', category: 'Completed' }];

  const { client, fetcher } = adapter([
    Response.json(openItem), Response.json({ value: states }), Response.json(updatedItem),
    Response.json(updatedItem),
    Response.json({ ...updatedItem, fields: { ...updatedItem.fields, 'System.Title': 'Other' } }),
    Response.json({ ...updatedItem, fields: { ...updatedItem.fields, 'System.Description': 'Other' } }),
  ], ado);

  const saved = await client.updateWorkItem!('221', '9', { title: 'Renamed', body: 'Updated' });
  expect(saved.title).toBe('Renamed');
  expect(fetcher.mock.calls[2]?.[1]?.method).toBe('PATCH');
  expect(await client.findUpdatedWorkItem!('221', { title: 'Renamed', body: 'Updated' })).not.toBeNull();
  expect(await client.findUpdatedWorkItem!('221', { title: 'Renamed', body: 'Updated' })).toBeNull();
  expect(await client.findUpdatedWorkItem!('221', { title: 'Renamed', body: 'Updated' })).toBeNull();

  // Stale revision throws ISSUE_CHANGED; labels/assignees throw CAPABILITY_UNAVAILABLE; mismatched PATCH response throws PROVIDER_ERROR.
  await expect(adapter([Response.json(openItem), Response.json({ value: states })], ado)
    .client.updateWorkItem!('221', '8', { title: 'Renamed' })).rejects.toMatchObject({ code: 'ISSUE_CHANGED' });
  await expect(adapter([Response.json(openItem), Response.json({ value: states })], ado)
    .client.updateWorkItem!('221', '9', { labels: ['x'] })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  await expect(adapter([Response.json(openItem), Response.json({ value: states }), Response.json(openItem)], ado)
    .client.updateWorkItem!('221', '9', { title: 'Renamed' })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('spans cover body download and JSON decoding for GitHub and Azure DevOps and mark malformed HTTP-200 JSON as ERROR', async () => {
  const spanExporter = new InMemorySpanExporter();
  const telemetry = startBackendTelemetry({ NODE_ENV: 'test', OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
    instrumentations: [],
  });

  function delayedResponse(body: string, delayMs: number): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(encoder.encode(body));
          controller.close();
        }, delayMs);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  try {
    const ghBadClient = createRepositoryProvider(
      github,
      'local-fixture',
      vi.fn<typeof fetch>(async () => delayedResponse('{"truncated":', 30)),
    );
    await expect(ghBadClient.issues()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    const adoBadClient = createRepositoryProvider(
      ado,
      'local-fixture',
      vi.fn<typeof fetch>(async () => delayedResponse('{"workItems":[', 30)),
    );
    await expect(adoBadClient.issues()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    const ghOkClient = createRepositoryProvider(
      github,
      'local-fixture',
      vi.fn<typeof fetch>(async () => delayedResponse(JSON.stringify([ghIssue]), 30)),
    );
    expect(await ghOkClient.issues()).toHaveLength(1);

    const exported = spanExporter.getFinishedSpans();
    const ghFailedSpan = exported.find(
      (s) => s.name === 'provider.github.request' && s.status.code === SpanStatusCode.ERROR,
    );
    expect(ghFailedSpan).toBeDefined();
    expect(ghFailedSpan?.attributes).toMatchObject({
      'provider.name': 'github',
      'provider.operation': 'issues.get',
      'http.response.status_code': 200,
      'operation.outcome': 'failure',
    });
    const ghFailedMs = ghFailedSpan!.duration[0] * 1_000 + ghFailedSpan!.duration[1] / 1_000_000;
    expect(ghFailedMs).toBeGreaterThanOrEqual(20);

    const adoFailedSpan = exported.find(
      (s) => s.name === 'provider.azure.request' && s.status.code === SpanStatusCode.ERROR,
    );
    expect(adoFailedSpan).toBeDefined();
    expect(adoFailedSpan?.attributes).toMatchObject({
      'provider.name': 'azure_devops',
      'provider.operation': 'wit.wiql',
      'http.response.status_code': 200,
      'operation.outcome': 'failure',
    });
    const adoFailedMs = adoFailedSpan!.duration[0] * 1_000 + adoFailedSpan!.duration[1] / 1_000_000;
    expect(adoFailedMs).toBeGreaterThanOrEqual(20);

    const ghOkSpan = exported.find(
      (s) => s.name === 'provider.github.request' && s.attributes['operation.outcome'] === 'success',
    );
    expect(ghOkSpan).toBeDefined();
    expect(ghOkSpan?.status.code).not.toBe(SpanStatusCode.ERROR);
    const ghOkMs = ghOkSpan!.duration[0] * 1_000 + ghOkSpan!.duration[1] / 1_000_000;
    expect(ghOkMs).toBeGreaterThanOrEqual(20);
  } finally {
    await telemetry.shutdown();
    trace.disable();
    logs.disable();
    metrics.disable();
    propagation.disable();
    context.disable();
  }
});
