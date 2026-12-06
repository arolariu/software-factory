import { mount, tick, unmount } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { shellContext } from '../shell/context.js';
import IssuesPage from './IssuesPage.svelte';
import PullRequestsPage from './PullRequestsPage.svelte';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
  target.remove();
});

const connections = [
  {
    id: 'c1', repoId: 'r1', name: 'contoso/catalog-api', provider: 'github', host: 'github.com',
    repositoryUrl: 'https://github.com/contoso/catalog-api', accountLabel: 'alice', state: 'connected', access: 'checked',
  },
];

const sampleIssue = {
  key: '42', title: 'Add cursor pagination', url: 'https://github.com/contoso/catalog-api/issues/42',
  state: 'open', author: { id: 'u1', displayName: 'Alice' }, createdAt: '2026-12-02T10:00:00.000Z',
  assignees: [], revision: 'rev-1', taskId: null, linkedPr: null,
  launch: { available: false, reasonCode: 'RUN_ALREADY_ACTIVE' },
  run: { runId: 'run-42', relation: 'parent' },
};

const samplePull = {
  key: '84', title: 'Implement cursor pagination', url: 'https://github.com/contoso/catalog-api/pull/84',
  sourceBranch: 'copilot/issue-42', targetBranch: 'main', state: 'active', draft: true,
  author: { id: 'u1', displayName: 'Alice' }, origin: 'factory',
  checks: { headRevision: 'abc1234', availability: { available: true }, passed: 3, total: 4 },
  session: { kind: 'github_cloud', url: 'https://github.com/contoso/catalog-api/tasks/1' },
};

const runOptions = {
  copilotAccountId: 'copilot-1', start: { available: true },
  workModes: { github_managed: { available: true }, factory_managed: { available: false, reasonCode: 'MODE_DISABLED' } },
  models: {
    availability: { available: true },
    items: [
      { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['low'], workModes: ['github_managed'] },
      { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', family: 'anthropic', supportedEfforts: [], workModes: ['github_managed'] },
    ],
  },
  defaults: {
    workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' },
    reviewer: { model: 'claude-sonnet-4' },
  },
  limits: { maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2 },
};

it('aggregates issues across repositories, expands details in place, creates work items, filters, and triggers sync', async () => {
  const synced: string[] = [];
  const createdPayloads: unknown[] = [];
  let failCreate = true;
  const twoGitHub = [connections[0]!, { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web-portal' }];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: twoGitHub });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') {
      synced.push(url);
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    if (url.endsWith('/issues') && init?.method === 'POST') {
      if (failCreate) { failCreate = false; return new Response(null, { status: 403 }); }
      createdPayloads.push(JSON.parse(String(init.body)));
      return Response.json({
        issue: { ...sampleIssue, key: String(98 + createdPayloads.length), title: 'New feature request', run: null, launch: { available: true } },
      }, { status: 201 });
    }
    if (url.includes('/issues/42')) {
      return Response.json({
        issue: sampleIssue,
        description: { format: 'markdown', content: 'Cursor **spec** details.' },
        fields: [], related: [],
        comments: { items: [{ id: 'cm1', author: { id: 'u2', displayName: 'Bob' }, createdAt: '2026-12-02T12:00:00.000Z', body: { format: 'text', content: 'Looks good' } }], nextCursor: null },
      });
    }
    if (url.includes('/c1/issues?state=')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    }
    if (url.includes('/c2/issues?state=')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  await expect.element(page.getByText('contoso/catalog-api')).toBeVisible();

  // Expand row in place and collapse
  await page.getByRole('button', { name: 'Add cursor pagination' }).click();
  await expect.element(page.getByText('Looks good')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Open run' })).toHaveAttribute('href', '/runs/run-42');
  await page.getByRole('button', { name: 'Add cursor pagination' }).click();
  await expect.element(page.getByText('Looks good')).not.toBeInTheDocument();

  // Filter & Sync
  await page.getByRole('button', { name: /Has active run/ }).click();
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  await page.getByRole('button', { name: /Unassigned/ }).click();
  await page.getByPlaceholder('Filter by #number, title, author, or repository…').fill('cursor');
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await vi.waitFor(() => expect(synced).toEqual(['/api/connections/c1/sync', '/api/connections/c2/sync']));

  // Create work item flow: cancel, switch repo, error first, success with body/labels, then title-only
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Repository').selectOptions('c2');
  await page.getByLabelText('Title').fill('New feature request');
  await page.getByLabelText('Description (Markdown)').fill('Details here');
  await page.getByLabelText('Labels (optional, comma-separated)').fill('enhancement, ui');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByText(/Could not create the work item/)).toBeVisible();
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await vi.waitFor(() => expect(createdPayloads).toEqual([
    { title: 'New feature request', body: 'Details here', labels: ['enhancement', 'ui'] },
  ]));
  await expect.element(page.getByText(/Created work item #99/)).toBeVisible();
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Title').fill('Quick title only');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await vi.waitFor(() => expect(createdPayloads).toHaveLength(2));
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByRole('button', { name: 'Open', exact: true }).click();
});

it('handles unsynced repos, empty connections, errors, plain/html issue bodies, and PR edge filters', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [] });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('No repositories connected')).toBeVisible();
  await unmount(instance);

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('No repositories connected')).toBeVisible();
  await unmount(instance);

  // Unsynced + error states
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
    return new Response(null, { status: 503 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/have not synced yet|has not synced yet/)).toBeVisible();
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect.element(page.getByText('Sync could not be started. Try again.')).toBeVisible();
  await unmount(instance);

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/have not synced yet|has not synced yet/)).toBeVisible();
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect.element(page.getByText('Sync could not be started. Try again.')).toBeVisible();
  await unmount(instance);

  // PR filters (Factory, Mine, Draft, Closed, Search), Sync, empty checks, unknown check, error + Retry
  let failPrs = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (failPrs) { failPrs = false; return new Response(null, { status: 503 }); }
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return Response.json({ operationId: 'op-1' }, { status: 202 });
    if (url.includes('/checks?')) {
      return Response.json({
        headRevision: 'abc1234', availability: { available: true }, passed: 0, total: 0,
        items: { items: [], nextCursor: null },
      });
    }
    if (url.includes('/pull-requests?')) {
      return Response.json({
        freshness: 'stale', fetchedAt: '2026-12-03T10:00:00.000Z', nextCursor: null,
        items: [
          { ...samplePull, state: 'active', draft: false, origin: 'factory', author: null, session: null, checks: { headRevision: 'abc1234', availability: { available: true }, passed: 0, total: 0 } },
          { ...samplePull, key: '86', title: 'Merged PR', state: 'merged', draft: false, origin: 'mine', checks: null },
          { ...samplePull, key: '85', title: 'Closed PR', state: 'closed', draft: false, origin: 'other', checks: { headRevision: 'def', availability: { available: false, reasonCode: 'UNAVAILABLE' }, passed: null, total: null } },
        ],
      });
    }
    return new Response(null, { status: 503 });
  }));
  instance = mount(PullRequestsPage, { target, context: shellContext({ scope: 'r1', scopeName: 'contoso/catalog-api' }) });
  await expect.element(page.getByText('Pull requests are unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: /Factory/ }).click();
  await page.getByRole('button', { name: /Factory/ }).click();
  await page.getByRole('button', { name: /Mine/ }).click();
  await page.getByRole('button', { name: /Draft/ }).click();
  await expect.element(page.getByText('No active pull requests match')).toBeVisible();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByPlaceholder('Filter by #number, title, branch, or repository…').fill('Implement');
  await page.getByRole('button', { name: /Draft/ }).click();
  await page.getByRole('button', { name: /Mine/ }).click();
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  await expect.element(page.getByText('No individual check runs reported.')).toBeVisible();
  await page.getByPlaceholder('Filter by #number, title, branch, or repository…').fill('');
  await page.getByRole('button', { name: 'Merged PR' }).click();
  await page.getByRole('button', { name: 'Active', exact: true }).click();
  await unmount(instance);

  // Pull requests checks fetch failure + unchecked repo + partial multi-repo sync
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') {
      return Response.json({
        items: [
          connections[0]!,
          { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/second', access: 'checked' },
          { ...connections[0]!, id: 'c3', repoId: 'r3', name: 'contoso/unchecked', access: 'unchecked' },
        ],
      });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/c1/sync') && init?.method === 'POST') return Response.json({ operationId: 'op-1' }, { status: 202 });
    if (url.includes('/c2/sync') && init?.method === 'POST') return new Response(null, { status: 503 });
    if (url.includes('/checks?')) return new Response(null, { status: 503 });
    if (url.includes('/c1/pull-requests?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null });
    return new Response(null, { status: 503 });
  }));
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  await expect.element(page.getByText('Detailed check runs are unavailable for this head revision.')).toBeVisible();
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(page.getByText('Sync requested for 1 of 2 repositories.')).toBeVisible();
  await unmount(instance);

  // Issues error + Retry + plain/html/empty description + piece run + RunLaunch + scoped view + detail error
  let failIssues = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (failIssues) { failIssues = false; return new Response(null, { status: 503 }); }
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0]!, provider: 'azure_devops' }] });
    if (url.includes('/issues/50')) {
      return Response.json({
        issue: { ...sampleIssue, key: '50', title: 'Plain text issue', author: null, run: { runId: 'r-piece', relation: 'piece' }, linkedPr: null, assignees: [{ id: 'u1', displayName: 'Alice' }], launch: { available: false, reasonCode: 'NOT_GITHUB_COM' } },
        description: { format: 'text', content: 'Plain description body' },
        fields: [], related: [], comments: { items: [], nextCursor: null },
      });
    }
    if (url.includes('/issues/52')) {
      return Response.json({
        issue: { ...sampleIssue, key: '52', title: 'Html open issue', run: null, linkedPr: { key: '90', url: 'https://dev.azure.com/org/proj/_git/r/pullrequest/90' }, assignees: [], launch: { available: true } },
        description: { format: 'html', content: '<p>HTML body</p>' },
        fields: [], related: [], comments: { items: [{ id: 'cm2', author: null, createdAt: '2026-12-02T12:00:00.000Z', body: { format: 'text', content: 'Anon note' } }], nextCursor: null },
      });
    }
    if (url.includes('/run-options')) return Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 });
    if (url.includes('/issues/53')) {
      return Response.json({
        issue: { ...sampleIssue, key: '53', title: 'Empty body issue', run: undefined, linkedPr: null, assignees: [], launch: { available: false, reasonCode: 'NOT_GITHUB_COM' } },
        description: { format: 'text', content: '   ' },
        fields: [], related: [], comments: { items: [], nextCursor: null },
      });
    }
    if (url.includes('/issues/51')) return new Response(null, { status: 503 });
    if (url.includes('/issues?')) {
      return Response.json({
        freshness: 'stale', fetchedAt: '2026-12-03T10:00:00.000Z', nextCursor: null,
        items: [
          { ...sampleIssue, key: '50', title: 'Plain text issue', author: null, run: { runId: 'r-piece', relation: 'piece' }, linkedPr: null, assignees: [{ id: 'u1', displayName: 'Alice' }], launch: { available: false, reasonCode: 'NOT_GITHUB_COM' } },
          { ...sampleIssue, key: '52', title: 'Html open issue', run: null, linkedPr: { key: '90', url: 'https://dev.azure.com/org/proj/_git/r/pullrequest/90' }, assignees: [], launch: { available: true } },
          { ...sampleIssue, key: '53', title: 'Empty body issue', run: undefined, linkedPr: null, assignees: [], launch: { available: false, reasonCode: 'NOT_GITHUB_COM' } },
          { ...sampleIssue, key: '51', title: 'Broken detail issue', state: 'closed', run: undefined, linkedPr: null, launch: { available: false, reasonCode: 'ISSUE_CLOSED' } },
        ],
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({ scope: 'r1', scopeName: 'contoso/catalog-api' }) });
  await expect.element(page.getByText('Issues are unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByText('Plain text issue')).toBeVisible();
  await page.getByRole('button', { name: /Has active run/ }).click();
  await page.getByRole('button', { name: /Unassigned/ }).click();
  await expect.element(page.getByText('No open issues match')).toBeVisible();
  await page.getByRole('button', { name: /Has active run/ }).click();
  await page.getByRole('button', { name: /Unassigned/ }).click();
  await page.getByRole('button', { name: 'Plain text issue' }).click();
  await expect.element(page.getByText('Plain description body')).toBeVisible();
  await page.getByRole('button', { name: 'Html open issue' }).click();
  await expect.element(page.getByText('HTML body')).toBeVisible();
  await page.getByRole('button', { name: 'Empty body issue' }).click();
  await expect.element(page.getByText('No description provided.')).toBeVisible();
  await page.getByRole('button', { name: 'Broken detail issue' }).click();
  await expect.element(page.getByText('Issue details could not be loaded.')).toBeVisible();
});

it('creates a new GitHub work item inline and surfaces creation errors', async () => {
  let failCreate = true;
  const secondRepo = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/payments' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, secondRepo] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    if (url === '/api/connections/c2/issues' && init?.method === 'POST') {
      if (failCreate) {
        failCreate = false;
        return new Response(null, { status: 403 });
      }
      return Response.json({
        issue: { ...sampleIssue, key: '88', title: 'Add health metrics', labels: ['telemetry'] },
      }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: '✨ New work item' })).toBeVisible();
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Repository').selectOptions('c2');
  await page.getByLabelText('Title').fill('Add health metrics');
  await page.getByLabelText('Description (Markdown)').fill('Track p95 latency');
  await page.getByLabelText('Labels (optional, comma-separated)').fill('telemetry, ops');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not create the work item. Confirm the GitHub App has Issues: write permission on this repository.');

  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByText('✨ Created work item #88 in contoso/payments.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Add health metrics' })).toBeVisible();

  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: '✨ Create work item' })).not.toBeInTheDocument();
});

it('creates and starts a run with defaults while disabling every create action', async () => {
  let issueRequests = 0;
  const starts: unknown[] = [];
  let releaseIssue: (() => void) | undefined;
  const issueGate = new Promise<void>((resolve) => { releaseIssue = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      issueRequests++;
      await issueGate;
      return Response.json({
        issue: { ...sampleIssue, key: '90', title: 'Create and start', run: null, launch: { available: true } },
      }, { status: 201 });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return Response.json({ runId: 'run-90', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await expect.element(page.getByRole('button', { name: 'Create work item', exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Create work item and start agentic run', exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Create work item and start custom agentic run', exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await page.getByLabelText('Title').fill('Create and start');
  const button = page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).element() as HTMLButtonElement;
  button.click();
  button.click();
  await vi.waitFor(() => expect(issueRequests).toBe(1));
  await vi.waitFor(() => expect([...target.querySelectorAll<HTMLButtonElement>('form button')].every((control) => control.disabled))
    .toBe(true));
  releaseIssue?.();
  await vi.waitFor(() => expect(starts).toHaveLength(1));
  expect(starts[0]).toEqual({
    startRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/), workItemKey: '90',
    copilotAccountId: 'copilot-1', workMode: 'github_managed', planner: { model: 'gpt-5' },
  });
  await expect.element(page.getByText(/created work item #90.*started a run/i)).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-90');
});

it('validates custom starts, preserves input on cancel, and starts with chosen options', async () => {
  const starts: unknown[] = [];
  let issueRequests = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      issueRequests++;
      return Response.json({
        issue: { ...sampleIssue, key: '91', title: 'Custom start', run: null, launch: { available: true } },
      }, { status: 201 });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return Response.json({ runId: 'run-91', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
  const custom = page.getByRole('button', { name: 'Create work item and start custom agentic run', exact: true });
  (custom.element() as HTMLButtonElement).click();
  expect(issueRequests).toBe(0);
  await page.getByLabelText('Title').fill('Custom start');
  await custom.click();
  const dialog = page.getByRole('dialog', { name: 'Custom agentic run' });
  await expect.element(dialog.getByLabelText('Model')).toHaveValue('gpt-5');
  await dialog.getByLabelText('Custom instructions (optional)').fill('Do not rewrite the API.');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Custom start');
  expect(issueRequests).toBe(0);

  await custom.click();
  await expect.element(dialog.getByLabelText('Model')).toHaveValue('gpt-5');
  await dialog.getByLabelText('Model').selectOptions('claude-sonnet-4');
  await dialog.getByLabelText('Custom instructions (optional)').fill('Do not rewrite the API.');
  await dialog.getByRole('button', { name: 'Create work item and start run' }).click();
  await vi.waitFor(() => expect(starts).toHaveLength(1));
  expect(issueRequests).toBe(1);
  expect(starts[0]).toMatchObject({
    startRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/), workItemKey: '91',
    copilotAccountId: 'copilot-1', workMode: 'github_managed', planner: { model: 'claude-sonnet-4' },
    customInstructions: 'Do not rewrite the API.',
  });
});

it('does not start after creation failure and retries only the run start after it fails', async () => {
  let createAttempts = 0;
  let startAttempts = 0;
  const startBodies: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      createAttempts++;
      if (createAttempts === 1) return new Response(null, { status: 403 });
      return Response.json({
        issue: { ...sampleIssue, key: '92', title: 'Retry start', run: null, launch: { available: true } },
      }, { status: 201 });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      startAttempts++;
      startBodies.push(JSON.parse(String(init.body)));
      return startAttempts === 1
        ? new Response(null, { status: 503 })
        : Response.json({ runId: 'run-92', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Title').fill('Retry start');
  const start = page.getByRole('button', { name: 'Create work item and start agentic run', exact: true });
  await start.click();
  await expect.element(page.getByRole('alert')).toHaveTextContent(
    'Could not create the work item. Confirm the GitHub App has Issues: write permission on this repository.',
  );
  expect(startAttempts).toBe(0);
  await expect.element(page.getByLabelText('Title')).toHaveValue('Retry start');

  await start.click();
  await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain(
    'Work item #92 was created, but its run could not be started. The work item will not be created again.',
  ));
  expect(createAttempts).toBe(2);
  expect(startAttempts).toBe(1);
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await vi.waitFor(() => expect(startAttempts).toBe(2));
  expect(createAttempts).toBe(2);
  expect(startBodies[1]).toEqual(startBodies[0]);
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-92');
});

it('keeps an unconfirmed start receipt retryable without changing its request', async () => {
  const starts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') return Response.json({
      issue: { ...sampleIssue, key: '93', title: 'Retry receipt', run: null, launch: { available: true } },
    }, { status: 201 });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return starts.length === 1
        ? Response.json({ runId: 'not/a/run', state: 'planning' }, { status: 202 })
        : Response.json({ runId: 'run-93', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Title').fill('Retry receipt');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Retry starting run' }).element()).not.toBeNull());
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await vi.waitFor(() => expect(starts).toHaveLength(2));
  expect(starts[1]).toEqual(starts[0]);
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-93');
});

it('generates and enhances work items with AI, supports Preview and Undo, and handles AI errors', async () => {
  const draftCalls: unknown[] = [];
  let draftError: Response | null = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    if (url === '/api/connections/c1/issues/draft' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      draftCalls.push(body);
      if (draftError) {
        const res = draftError;
        draftError = null;
        return res;
      }
      return Response.json(
        (body as { mode?: string }).mode === 'generate'
          ? {
            title: 'Add webhook retry backoff with dead-letter visibility',
            body: '## Summary\n\nRetry failed webhooks with exponential backoff.\n\n## Acceptance criteria\n- [ ] Retries back off cleanly',
            labels: ['enhancement', 'backend'],
          }
          : {
            title: 'Add configurable webhook retry backoff and dead-letter queue',
            body: '## Summary\n\nEnhanced specification for webhook retries.',
            labels: ['enhancement', 'reliability'],
          },
      );
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();

  // Empty preview state
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.element(page.getByText(/Nothing to preview yet/)).toBeVisible();
  await page.getByRole('button', { name: 'Write', exact: true }).click();

  // Generate mode error uses the Generate verb and preserves the prompt
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Add webhook retry backoff');
  draftError = new Response(null, { status: 500 });
  await page.getByRole('button', { name: '✨ Generate with AI' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not generate a work item with AI. Your draft was left unchanged.');

  // Generate from an idea prompt
  await page.getByRole('button', { name: '✨ Generate with AI' }).click();
  await expect.element(page.getByText('✨ Generated a structured title, description, and labels — review before creating.')).toBeVisible();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add webhook retry backoff with dead-letter visibility');
  await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue('enhancement, backend');
  expect(draftCalls[1]).toMatchObject({ mode: 'generate', prompt: 'Add webhook retry backoff' });

  // Preview renders the structured Markdown
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Summary' })).toBeVisible();
  await page.getByRole('button', { name: 'Write', exact: true }).click();

  // Enhance existing draft + Undo restores prior draft
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
  await expect.element(page.getByText('✨ Enhanced your draft with clear structure and acceptance criteria — review before creating.')).toBeVisible();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add configurable webhook retry backoff and dead-letter queue');
  expect(draftCalls[2]).toMatchObject({ mode: 'enhance', title: 'Add webhook retry backoff with dead-letter visibility' });
  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add webhook retry backoff with dead-letter visibility');

  // Error states preserve the current draft cleanly (including INVALID_REQUEST limits)
  draftError = Response.json({ code: 'COPILOT_REAUTH_REQUIRED' }, { status: 409 });
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Connect or re-authorize a Copilot account in Settings to use AI drafting. You can still write and create the work item manually.');

  draftError = Response.json({ code: 'RATE_LIMITED' }, { status: 429 });
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Too many AI draft requests are running right now. Try again in a few seconds.');

  draftError = Response.json({ code: 'INVALID_REQUEST' }, { status: 400 });
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('AI drafting accepts up to 20,000 description characters and 10 labels (50 characters each). Trim your draft to use AI, or create the work item manually.');

  draftError = new Response(null, { status: 500 });
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not enhance the work item with AI. Your draft was left unchanged.');
});

it('shows staged optimistic placeholders until a generated draft replaces them together', async () => {
  let resolveDraft!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { resolveDraft = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') return pending;
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Add retries');
  const status = target.querySelector('[role="status"][aria-live="polite"]');
  expect(status).not.toBeNull();
  expect(status?.textContent).toBe('');
  await cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    (page.getByRole('button', { name: '✨ Generate with AI' }).element() as HTMLButtonElement).click();
    await tick();
    for (const id of ['draft-loading-title', 'draft-loading-description', 'draft-loading-labels']) {
      expect(target.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
    }
    const progress = target.querySelector('progress');
    expect(progress).not.toBeNull();
    expect(progress?.getAttribute('aria-label')).toBe('Estimated AI draft progress');
    expect(progress?.value).toBe(20);
    expect(target.querySelector('[role="status"][aria-live="polite"]')).toBe(status);
    expect(status?.textContent).toBe('Estimated progress: Extracting repository context…');
    expect(getComputedStyle(target.querySelector('[data-testid="draft-loading-title"]')!).animationName).not.toBe('none');
    await cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
    for (const id of ['draft-loading-title', 'draft-loading-description', 'draft-loading-labels']) {
      expect(getComputedStyle(target.querySelector(`[data-testid="${id}"]`)!).animationName).toBe('none');
    }
    expect(target.querySelector('button[type="submit"]:not([disabled])')).toBeNull();

    await vi.advanceTimersByTimeAsync(1_999);
    await tick();
    expect(progress?.value).toBe(20);
    await vi.advanceTimersByTimeAsync(1);
    await tick();
    expect(progress?.value).toBe(55);
    expect(status?.textContent).toBe('Estimated progress: Ranking relevant guidance…');
    await vi.advanceTimersByTimeAsync(2_999);
    await tick();
    expect(progress?.value).toBe(55);
    await vi.advanceTimersByTimeAsync(1);
    await tick();
    expect(progress?.value).toBe(85);
    expect(status?.textContent).toBe('Estimated progress: Building your draft…');
    resolveDraft(Response.json({ title: 'Retry deliveries', body: '## Requirements\n\nRetry safely.', labels: ['backend', 'reliability'] }));
  } finally {
    vi.useRealTimers();
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  }
  await expect.element(page.getByLabelText('Title')).toHaveValue('Retry deliveries');
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('## Requirements\n\nRetry safely.');
  await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue('backend, reliability');
  for (const id of ['draft-loading-title', 'draft-loading-description', 'draft-loading-labels']) {
    expect(target.querySelector(`[data-testid="${id}"]`)).toBeNull();
  }
  expect(target.querySelector('progress')).toBeNull();
  expect(target.querySelector('[role="status"][aria-live="polite"]')).toBe(status);
  expect(status?.textContent).toBe('');
  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('');
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('');
  await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue('');
});

it('clears loading when the scoped connection changes and ignores its late response', async () => {
  let updateScope = () => {};
  const subscribe = createSubscriber((update) => { updateScope = update; });
  let scope: string | null = 'r1';
  const context = shellContext({});
  const shell = [...context.values()][0] as object;
  Object.defineProperty(shell, 'scope', { get() { subscribe(); return scope; } });
  let resolveDraft!: (response: Response) => void;
  let draftSignal: AbortSignal | undefined;
  const pending = new Promise<Response>((resolve) => { resolveDraft = resolve; });
  const twoGitHub = [connections[0]!, { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web-portal' }];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: twoGitHub });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      draftSignal = init.signal ?? undefined;
      return pending;
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context });
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Title').fill('Keep this draft');
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
  await vi.waitFor(() => expect(draftSignal).toBeDefined());
  await expect.element(page.getByTestId('draft-loading-title')).toBeVisible();
  scope = 'r2';
  updateScope();
  await vi.waitFor(() => expect(draftSignal?.aborted).toBe(true));
  await expect.element(page.getByLabelText('Title')).toHaveValue('Keep this draft');
  expect(target.querySelector('[data-testid="draft-loading-title"]')).toBeNull();
  expect(target.querySelector('progress')).toBeNull();
  let staleRead = false;
  const staleResponse = Response.json({ title: 'Stale response', body: 'Stale body', labels: ['stale'] });
  const staleJson = staleResponse.json.bind(staleResponse);
  staleResponse.json = async () => { const result: unknown = await staleJson(); staleRead = true; return result; };
  resolveDraft(staleResponse);
  await vi.waitFor(() => expect(staleRead).toBe(true));
  await expect.element(page.getByLabelText('Title')).toHaveValue('Keep this draft');
});

it('cancels a pending draft on close and ignores its stale response and timers after re-entry', async () => {
  const pending: Array<(response: Response) => void> = [];
  const signals: AbortSignal[] = [];
  const startedResolvers: Array<() => void> = [];
  const started = [0, 1].map(() => new Promise<void>((resolve) => { startedResolvers.push(resolve); }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      signals.push(init.signal!);
      return new Promise<Response>((resolve) => { pending.push(resolve); startedResolvers[pending.length - 1]!(); });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Add retries');
  const realTimeout = window.setTimeout.bind(window);
  const waitFor = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
      await new Promise<void>((resolve) => realTimeout(resolve, 10));
      await tick();
    }
    expect(condition()).toBe(true);
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    (page.getByRole('button', { name: '✨ Generate with AI' }).element() as HTMLButtonElement).click();
    await started[0];
    await vi.advanceTimersByTimeAsync(1_000);
    (page.getByRole('button', { name: 'Close', exact: true }).element() as HTMLButtonElement).click();
    await tick();
    expect(signals[0]?.aborted).toBe(true);
    expect(target.querySelector('progress')).toBeNull();
    (page.getByRole('button', { name: '✨ New work item' }).element() as HTMLButtonElement).click();
    await tick();
    (page.getByRole('button', { name: '✨ Generate with AI' }).element() as HTMLButtonElement).click();
    await started[1];
    let staleRead = false;
    const staleResponse = Response.json({ title: 'Stale title', body: 'Stale body', labels: ['stale'] });
    const staleJson = staleResponse.json.bind(staleResponse);
    staleResponse.json = async () => { const result: unknown = await staleJson(); staleRead = true; return result; };
    pending[0]!(staleResponse);
    await waitFor(() => staleRead);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(20);
    expect((page.getByLabelText('Title').element() as HTMLInputElement).value).toBe('');
    await vi.advanceTimersByTimeAsync(1_000);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(20);
    await vi.advanceTimersByTimeAsync(1_000);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(55);
    await vi.advanceTimersByTimeAsync(2_000);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(55);
    await vi.advanceTimersByTimeAsync(1_000);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(85);
    pending[1]!(Response.json({ title: 'Fresh title', body: 'Fresh body', labels: ['fresh'] }));
    await waitFor(() => !target.querySelector('progress'));
  } finally {
    vi.useRealTimers();
  }
  await expect.element(page.getByLabelText('Title')).toHaveValue('Fresh title');
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('Fresh body');
  await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue('fresh');
});

it('rejects malformed successful draft responses without partially replacing the draft', async () => {
  let resolveDraft!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      return new Promise<Response>((resolve) => { resolveDraft = resolve; });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Title').fill('Original title');
  await page.getByLabelText('Description (Markdown)').fill('Original description');
  await page.getByLabelText('Labels (optional, comma-separated)').fill('original');
  for (const malformed of [
    { title: 'Partial title', body: null, labels: ['changed'] },
    { title: 'Partial title', body: 'Partial description', labels: [42] },
  ]) {
    resolveDraft = undefined!;
    await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
    await vi.waitFor(() => expect(resolveDraft).toBeDefined());
    await expect.element(page.getByTestId('draft-loading-description')).toBeVisible();
    resolveDraft(Response.json(malformed));
    await expect.element(page.getByRole('alert')).toHaveTextContent('Could not enhance the work item with AI. Your draft was left unchanged.');
    await expect.element(page.getByLabelText('Title')).toHaveValue('Original title');
    await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('Original description');
    await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue('original');
    expect(target.querySelector('progress')).toBeNull();
    expect(target.querySelector('[data-testid="draft-loading-title"]')).toBeNull();
  }
});

it('prevents activating obscured Preview links while drafting and restores them on failure', async () => {
  let resolveDraft!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      return new Promise<Response>((resolve) => { resolveDraft = resolve; });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Title').fill('Original');
  await page.getByLabelText('Description (Markdown)').fill('[Reference](https://example.com/)');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const link = page.getByRole('link', { name: 'Reference' }).element() as HTMLAnchorElement;
  let activations = 0;
  link.addEventListener('click', (event) => { event.preventDefault(); activations++; });
  const clickLinkPosition = async () => {
    link.scrollIntoView();
    const rect = link.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    await cdp().send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp().send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
  await vi.waitFor(() => expect(resolveDraft).toBeDefined());
  expect(link.closest('.composer-preview')?.hasAttribute('inert')).toBe(true);
  await clickLinkPosition();
  link.focus();
  expect(document.activeElement).not.toBe(link);
  (page.getByRole('button', { name: 'Preview', exact: true }).element() as HTMLButtonElement).focus();
  await userEvent.tab();
  await userEvent.keyboard('{Enter}');
  expect(activations).toBe(0);

  resolveDraft(new Response(null, { status: 500 }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not enhance the work item with AI. Your draft was left unchanged.');
  expect(link.closest('.composer-preview')?.hasAttribute('inert')).toBe(false);
  link.focus();
  expect(document.activeElement).toBe(link);
  await clickLinkPosition();
  expect(activations).toBe(1);
  await page.getByRole('button', { name: 'Write', exact: true }).click();
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('[Reference](https://example.com/)');
});

it('preserves an enhanced draft and undo on failure, and resets loading stages on retry and unmount', async () => {
  const pending: Array<(response: Response) => void> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      return new Promise<Response>((resolve) => { pending.push(resolve); });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Title').fill('Original');
  await page.getByLabelText('Description (Markdown)').fill('Original description');
  await page.getByLabelText('Labels (optional, comma-separated)').fill('original');
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  pending[0]!(Response.json({ title: 'Enhanced', body: 'Enhanced description', labels: ['enhanced'] }));
  await expect.element(page.getByLabelText('Title')).toHaveValue('Enhanced');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const status = target.querySelector('[role="status"][aria-live="polite"]');
  expect(status?.textContent).toBe('');
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  expect(target.querySelector('[role="status"][aria-live="polite"]')).toBe(status);
  expect(status?.textContent).toBe('Estimated progress: Extracting repository context…');
  await expect.element(page.getByTestId('draft-loading-description')).toBeVisible();
  expect(target.querySelector('[data-testid="draft-loading-title"]')).not.toBeNull();
  expect(target.querySelector('[data-testid="draft-loading-labels"]')).not.toBeNull();
  pending[1]!(new Response(null, { status: 500 }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not enhance the work item with AI. Your draft was left unchanged.');
  expect(status?.textContent).toBe('');
  expect(target.querySelector('[data-testid="draft-loading-description"]')).toBeNull();
  await expect.element(page.getByText('Enhanced description')).toBeVisible();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Enhanced');
  await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue('enhanced');
  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Original');
  await expect.element(page.getByText('Original description')).toBeVisible();
  await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue('original');

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    (page.getByRole('button', { name: '✨ Enhance with AI' }).element() as HTMLButtonElement).click();
    await tick();
    expect(target.querySelector('progress')?.value).toBe(20);
    expect(target.querySelector('[role="status"][aria-live="polite"]')).toBe(status);
    expect(status?.textContent).toBe('Estimated progress: Extracting repository context…');
    expect(target.textContent).toContain('Extracting repository context…');
    await vi.advanceTimersByTimeAsync(2_000);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(55);
    await unmount(instance!);
    instance = undefined;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
  } finally {
    vi.useRealTimers();
  }
});

it('aggregates pull requests across repositories, filters, and expands individual checks in place', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/checks?')) {
      return Response.json({
        headRevision: 'abc1234', availability: { available: true }, passed: 3, total: 4,
        items: {
          items: [
            { id: 'ck1', name: 'unit-tests', state: 'passed', url: 'https://github.com/contoso/catalog-api/runs/1' },
            { id: 'ck2', name: 'contract-tests', state: 'failed', url: null },
            { id: 'ck3', name: 'lint-check', state: 'unknown', url: null },
          ],
          nextCursor: null,
        },
      });
    }
    if (url.includes('/pull-requests?state=')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  await expect.element(page.getByText('3/4 passed')).toBeVisible();

  await page.getByRole('button', { name: /Failing checks/ }).click();
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();

  // Expand checks in place
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  await expect.element(page.getByText('unit-tests')).toBeVisible();
  await expect.element(page.getByText('contract-tests')).toBeVisible();
});

it('shows signed-out panels cleanly for both Issues and Pull requests', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  await unmount(instance);

  // Follows nextCursor pagination, surfaces unavailable repositories, and polls sync operations to completion
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/outage-repo' };
  let opChecks = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') return Response.json({ operationId: 'op-sync-1' }, { status: 202 });
    if (url === '/api/connections/c2/sync' && init?.method === 'POST') return new Response(null, { status: 503 });
    if (url === '/api/operations/op-sync-1') {
      opChecks += 1;
      return Response.json({ id: 'op-sync-1', kind: 'sync', state: opChecks >= 2 ? 'partial' : 'running', problemCode: null });
    }
    if (url.includes('/c1/issues?state=open&cursor=p2')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: [{ ...sampleIssue, key: '99', title: 'Page two issue' }], nextCursor: null,
      });
    }
    if (url.includes('/c1/issues?state=open')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: [sampleIssue], nextCursor: 'p2',
      });
    }
    if (url.includes('/c2/issues?')) {
      return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Page two issue')).toBeVisible();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/outage-repo.');
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await vi.waitFor(() => expect(opChecks).toBeGreaterThanOrEqual(2));
  await unmount(instance);

  // PullRequestsPage surfaces rejected snapshot reads and truncated partial results with Load more
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    return new Response(null, { status: 502 });
  }));
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load pull requests for contoso/catalog-api.');
  await unmount(instance);

  const pageOf = (url: string) => {
    const match = /cursor=(?:pr-)?cur-(\d+)/.exec(url);
    return match ? Number(match[1]) : 1;
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    const n = pageOf(url);
    return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...sampleIssue, key: String(200 + n), title: `Paged issue ${n}` }],
      nextCursor: n >= 11 ? null : `cur-${n + 1}`,
    });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Paged issue 11')).toBeVisible();
  await unmount(instance);

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    const n = pageOf(url);
    return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...samplePull, key: String(300 + n), title: `Paged PR ${n}` }],
      nextCursor: n >= 11 ? null : `pr-cur-${n + 1}`,
    });
  }));
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Paged PR 11')).toBeVisible();
  await unmount(instance);

  // Load more recovers from SNAPSHOT_CHANGED by reloading from page 1 and resetting the cursor
  let snapshotChangedOnce = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url.includes('cursor=cur-11') && snapshotChangedOnce) {
      snapshotChangedOnce = false;
      return Response.json({ code: 'SNAPSHOT_CHANGED', message: 'Snapshot changed.' }, { status: 409 });
    }
    const n = pageOf(url);
    if (!snapshotChangedOnce) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:05:00.000Z',
        items: [{ ...sampleIssue, key: '900', title: 'Fresh snapshot issue' }],
        nextCursor: null,
      });
    }
    return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...sampleIssue, key: String(200 + n), title: `Paged issue ${n}` }],
      nextCursor: `cur-${n + 1}`,
    });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Fresh snapshot issue')).toBeVisible();
  await expect.element(page.getByText(/Showing partial results/)).not.toBeInTheDocument();
  await unmount(instance);

  // Unsynced work page auto-polls every 4s without overlapping a slow in-flight poll
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    let syncedNow = false;
    let slowResolve: (() => void) | undefined;
    let pollCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
      if (!syncedNow) return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
      pollCalls += 1;
      if (pollCalls === 1) {
        await new Promise<void>((resolve) => { slowResolve = resolve; });
      }
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    }));
    instance = mount(IssuesPage, { target, context: shellContext({}) });
    await expect.element(page.getByText(/has not synced yet\./)).toBeVisible();
    syncedNow = true;
    await vi.advanceTimersByTimeAsync(4_500);
    await vi.waitFor(() => expect(slowResolve).toBeDefined());
    // While the first poll is still in flight, another tick must not overlap or discard it.
    await vi.advanceTimersByTimeAsync(4_500);
    expect(pollCalls).toBe(1);
    slowResolve!();
    await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
    // Once synced, another interval tick does not re-poll
    await vi.advanceTimersByTimeAsync(4_500);
    await unmount(instance);
    instance = undefined;

    // PullRequestsPage auto-polls unsynced repos too
    syncedNow = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
      if (!syncedNow) return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null });
    }));
    instance = mount(PullRequestsPage, { target, context: shellContext({}) });
    await expect.element(page.getByText(/has not synced yet\./)).toBeVisible();
    syncedNow = true;
    await vi.advanceTimersByTimeAsync(4_500);
    await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  } finally {
    vi.useRealTimers();
    await unmount(instance!);
    instance = undefined;
  }

  // Snapshot 401 propagates to signed-out panel rather than showing an empty list
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    return new Response(null, { status: 401 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  await unmount(instance);

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to track pull requests and checks')).toBeVisible();
});
