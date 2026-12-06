import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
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

it('shows automatic Sync progress and re-reads until the repository becomes current', { timeout: 15_000 }, async () => {
  let snapshotReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) {
      snapshotReads += 1;
      if (snapshotReads === 1) {
        return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
      }
      if (snapshotReads === 2) {
        return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      }
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null,
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/catalog-api.');
  await vi.waitFor(() => expect(snapshotReads).toBeGreaterThan(1), { timeout: 6_000 });
  await expect.element(page.getByText('Syncing contoso/catalog-api in the background…')).toBeVisible();
  await vi.waitFor(() => expect(snapshotReads).toBeGreaterThan(2), { timeout: 6_000 });
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
});

it('keeps aggregate freshness at syncing while another repository has cached rows', async () => {
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' };
  const reportFreshness = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    if (url.includes('/c1/issues?')) return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null,
    });
    if (url.includes('/c2/issues?')) return Response.json({
      freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null,
    });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({ reportFreshness }) });
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  await vi.waitFor(() => expect(reportFreshness).toHaveBeenLastCalledWith({ kind: 'syncing' }));
});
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
  let holdDraftResponse = false;
  let resolveDraftResponse: ((response: Response) => void) | undefined;
  let draftRequestSignal: AbortSignal | undefined;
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
      if (holdDraftResponse) {
        draftRequestSignal = init?.signal as AbortSignal;
        return await new Promise<Response>((resolve) => { resolveDraftResponse = resolve; });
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
  await expect.element(page.getByRole('alert')).toHaveTextContent(
    'AI could not generate a work item because of an unexpected error. Try again; if it repeats, check the server logs. Your draft was left unchanged.',
  );

  // Generate from an idea prompt
  await page.getByRole('button', { name: '✨ Generate with AI' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('✨ Generated a structured title, description, and labels — review before creating.');
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add webhook retry backoff with dead-letter visibility');
  await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue('enhancement, backend');
  expect(draftCalls[1]).toMatchObject({ mode: 'generate', prompt: 'Add webhook retry backoff' });

  // Preview renders the structured Markdown
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Summary' })).toBeVisible();
  await page.getByRole('button', { name: 'Write', exact: true }).click();

  // Enhance existing draft + Undo restores prior draft
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('✨ Enhanced your draft with clear structure and acceptance criteria — review before creating.');
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add configurable webhook retry backoff and dead-letter queue');
  expect(draftCalls[2]).toMatchObject({ mode: 'enhance', title: 'Add webhook retry backoff with dead-letter visibility' });

  const beforeFailure = {
    idea: (page.getByLabelText(/Idea or enhancement prompt/).element() as HTMLTextAreaElement).value,
    title: (page.getByLabelText('Title').element() as HTMLInputElement).value,
    body: (page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement).value,
    labels: (page.getByLabelText('Labels (optional, comma-separated)').element() as HTMLInputElement).value,
  };
  const failures = [
    { code: 'DRAFT_INVALID_RESPONSE', status: 502, guidance: 'valid response' },
    { code: 'DRAFT_TIMEOUT', status: 504, guidance: 'too long' },
    { code: 'DRAFT_NETWORK', status: 502, guidance: 'connection to AI failed' },
    { code: 'DRAFT_AUTH', status: 409, guidance: 'Copilot access is unavailable' },
    { code: 'DRAFT_RATE_LIMIT', status: 429, guidance: 'Too many AI draft requests' },
    { code: 'DRAFT_QUOTA', status: 429, guidance: 'quota is unavailable or exhausted' },
    { code: 'DRAFT_CANCELLED', status: 409, guidance: 'request was cancelled' },
    { code: 'DRAFT_INVALID_INPUT', status: 400, guidance: 'input is too large or invalid' },
    { code: 'DRAFT_UNKNOWN', status: 502, guidance: 'unexpected error' },
  ];
  const messages = new Set<string>();
  for (const { code, status, guidance } of failures) {
    draftError = Response.json({ code }, { status });
    await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
    const alert = page.getByRole('alert');
    await vi.waitFor(() => {
      const content = alert.element().textContent ?? '';
      expect(content).toContain(guidance);
      expect(content).toContain('Your draft was left unchanged.');
    });
    const message = alert.element().textContent ?? '';
    expect(message).toBe(message.trim());
    expect(message).not.toMatch(/[\r\n]/);
    messages.add(message);
    await expect.element(page.getByLabelText(/Idea or enhancement prompt/)).toHaveValue(beforeFailure.idea);
    await expect.element(page.getByLabelText('Title')).toHaveValue(beforeFailure.title);
    await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue(beforeFailure.body);
    await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue(beforeFailure.labels);
    await expect.element(page.getByRole('button', { name: '✨ Enhance with AI' })).toBeEnabled();
  }
  expect(messages).toHaveLength(failures.length);

  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add webhook retry backoff with dead-letter visibility');
  await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue('enhancement, backend');

  // Two activations during one in-flight request produce one request; destroying the page aborts it.
  holdDraftResponse = true;
  const callCountBeforePending = draftCalls.length;
  const enhanceButton = page.getByRole('button', { name: '✨ Enhance with AI' }).element();
  enhanceButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  enhanceButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await vi.waitFor(() => expect(draftCalls).toHaveLength(callCountBeforePending + 1));
  await expect.element(page.getByRole('button', { name: 'Enhancing with AI…' })).toBeDisabled();
  expect(draftRequestSignal?.aborted).toBe(false);
  await unmount(instance!);
  instance = undefined;
  expect(draftRequestSignal?.aborted).toBe(true);
  resolveDraftResponse?.(Response.json({
    title: 'Stale response',
    body: 'Must not be applied.',
    labels: ['stale'],
  }));
  await Promise.resolve();
  expect(target.textContent).toBe('');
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

it('does not let a discarded issue loader replace an action overlay', async () => {
  const available = { ...sampleIssue, workflowStatus: 'backlog', triage: { available: true } };
  let releaseObsolete: ((response: Response) => void) | undefined;
  const actionRevisions: Array<string | null | undefined> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?state=closed')) {
      return await new Promise<Response>((resolve) => { releaseObsolete = resolve; });
    }
    if (url.includes('/issues?state=open')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: [available], nextCursor: null,
      });
    }
    if (url.endsWith('/actions') && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body)) as { expectedRevision?: string; action: string };
      actionRevisions.push(payload.expectedRevision);
      if (payload.action === 'todo') {
        return Response.json({ issue: { ...available, workflowStatus: 'todo', revision: 'rev-2' } });
      }
      return Response.json({ issue: { ...available, workflowStatus: 'in-review', revision: 'rev-3' } });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'Triage issue #42: Add cursor pagination' }).click();
  await page.getByRole('menuitem', { name: 'Todo', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: 'Add cursor pagination' });
  await vi.waitFor(() => expect(row.element().textContent).toContain('Todo'));
  await expect.element(page.getByText('Set #42 to Todo.')).toBeVisible();

  const trigger = page.getByRole('button', { name: 'Triage issue #42: Add cursor pagination' });
  await trigger.click();
  await page.getByRole('menuitem', { name: 'In review', exact: true }).click();
  await vi.waitFor(() => expect(row.element().textContent).toContain('In review'));
  await expect.element(page.getByText('Set #42 to In review.')).toBeVisible();
  expect(actionRevisions).toEqual(['rev-1', 'rev-2']);

  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await vi.waitFor(() => expect(releaseObsolete).toBeTypeOf('function'));
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await vi.waitFor(() => expect(row.element().textContent).toContain('In review'));

  releaseObsolete!(Response.json({
    freshness: 'current', fetchedAt: '2026-12-03T11:00:00.000Z',
    items: [{ ...available, workflowStatus: 'in-review', revision: 'rev-3' }], nextCursor: null,
  }));
  await vi.waitFor(() => expect(row.element().textContent).toContain('In review'));
});

it('focuses the active issue-state control after closing the only visible issue', async () => {
  const available = { ...sampleIssue, workflowStatus: 'backlog', triage: { available: true } };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?state=')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: [available], nextCursor: null,
      });
    }
    if (url.endsWith('/actions') && init?.method === 'POST') {
      return Response.json({ issue: { ...available, state: 'closed', revision: 'rev-2' } });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'Triage issue #42: Add cursor pagination' }).click();
  await page.getByRole('menuitem', { name: 'Done', exact: true }).click();
  await page.getByRole('button', { name: 'Close issue', exact: true }).click();
  await expect.element(page.getByText('No open issues match')).toBeVisible();
  await vi.waitFor(() => expect(document.activeElement).toBe(
    page.getByRole('button', { name: 'Open', exact: true }).element(),
  ));
});

it('preserves action status when the same issue revision loses triage capability', async () => {
  const available = { ...sampleIssue, workflowStatus: 'backlog', triage: { available: true } };
  let revoked = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?state=closed')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [], nextCursor: null,
      });
    }
    if (url.includes('/issues?state=open')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', nextCursor: null,
        items: [{
          ...available,
          triage: revoked
            ? { available: false, reasonCode: 'ISSUES_NOT_PERMITTED' }
            : { available: true },
        }],
      });
    }
    if (url.endsWith('/actions') && init?.method === 'POST') {
      return Response.json({ issue: { ...available, workflowStatus: 'todo', revision: 'rev-2' } });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  const trigger = page.getByRole('button', { name: 'Triage issue #42: Add cursor pagination' });
  await trigger.click();
  await page.getByRole('menuitem', { name: 'Todo', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: 'Add cursor pagination' });
  await vi.waitFor(() => expect(row.element().textContent).toContain('Todo'));

  revoked = true;
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByRole('button', { name: 'Open', exact: true }).click();

  await vi.waitFor(() => expect(row.element().textContent).toContain('Todo'));
  await expect.element(trigger).toBeDisabled();
  await expect.element(page.getByText('You need write access to this repository.')).toBeVisible();
});

it('explains the GitHub provider reason for missing Issues write permission', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?state=open')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', nextCursor: null,
        items: [{
          ...sampleIssue,
          workflowStatus: 'backlog',
          triage: { available: false, reasonCode: 'ISSUES_NOT_PERMITTED' },
        }],
      });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('button', {
    name: 'Triage issue #42: Add cursor pagination',
  })).toBeDisabled();
  await expect.element(page.getByText('You need write access to this repository.')).toBeVisible();
});

it('keeps a single-row issue action menu inside the viewport outside its scrolling table', async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const available = { ...sampleIssue, workflowStatus: 'backlog', triage: { available: true } };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?state=open')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', nextCursor: null,
        items: [available],
      });
    }
    return new Response(null, { status: 404 });
  }));

  try {
    await page.viewport(420, 360);
    instance = mount(IssuesPage, { target, context: shellContext({}) });
    const trigger = page.getByRole('button', { name: 'Triage issue #42: Add cursor pagination' });
    await expect.element(trigger).toBeVisible();
    await trigger.click();

    const menu = page.getByRole('menu', { name: 'Actions for issue #42' });
    await expect.element(menu).toBeVisible();
    const box = menu.element().getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(window.innerWidth);
    expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(menu.element().contains(document.elementFromPoint(box.left + 10, box.top + 10))).toBe(true);

    await page.viewport(320, 480);
    await vi.waitFor(() => {
      const resized = menu.element().getBoundingClientRect();
      expect(resized.left).toBeGreaterThanOrEqual(0);
      expect(resized.right).toBeLessThanOrEqual(window.innerWidth);
      expect(resized.top).toBeGreaterThanOrEqual(0);
      expect(resized.bottom).toBeLessThanOrEqual(window.innerHeight);
    });
  } finally {
    await page.viewport(viewport.width, viewport.height);
  }
});

it('triages GitHub issue rows with grouped, keyboard, pending, confirmation, validation, and rollback behavior', async () => {
  const available = (overrides: Record<string, unknown> = {}) => ({
    ...sampleIssue, workflowStatus: 'backlog', triage: { available: true }, ...overrides,
  });
  const repositories = [
    connections[0]!,
    { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/azure', provider: 'azure_devops' },
    { ...connections[0]!, id: 'c3', repoId: 'r3', name: 'contoso/read-only' },
  ];
  const actionCalls: Array<Record<string, unknown>> = [];
  let releaseTodo: ((response: Response) => void) | undefined;
  let releaseDone: ((response: Response) => void) | undefined;
  let authoritativeFirst = false;
  const backlogErrors = ['ACCESS_DENIED', 'CAPABILITY_UNAVAILABLE', 'RATE_LIMITED', 'INVALID_REQUEST', 'PROVIDER_ERROR'];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: repositories });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/c1/issues?')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', nextCursor: null,
        items: [
          available(authoritativeFirst ? { workflowStatus: 'in-review', revision: 'rev-3' } : {}),
          available({ key: '43', title: 'Close this issue', revision: 'rev-43' }),
          available({ key: '44', title: 'Find original issue', revision: 'rev-44' }),
          available({ key: '45', title: 'Conflicting status', workflowStatus: 'conflicting' }),
          available({ key: '46', title: 'Unset status', workflowStatus: null }),
          available({ key: '47', title: 'Unknown revision', revision: null }),
          available({ key: '48', title: 'Unverified issue', triage: { available: false, reasonCode: 'ACCESS_UNVERIFIED' } }),
          available({ key: '49', title: 'Unavailable issue', triage: { available: false, reasonCode: 'UNKNOWN_REASON' } }),
          available({ key: '51', title: 'Already closed', state: 'closed' }),
          available({ key: '52', title: 'Unsupported triage', triage: { available: false, reasonCode: 'PLATFORM_UNSUPPORTED' } }),
        ],
      });
    }
    if (url.includes('/c2/issues?')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', nextCursor: null,
        items: [{ ...available(), key: '50', title: 'Azure issue', triage: { available: false, reasonCode: 'PLATFORM_UNSUPPORTED' } }],
      });
    }
    if (url.includes('/c3/issues?')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', nextCursor: null,
        items: [{ ...available(), key: '60', title: 'Read-only issue', triage: { available: false, reasonCode: 'WRITE_ACCESS_REQUIRED' } }],
      });
    }
    if (url.includes('/actions') && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
      actionCalls.push(payload);
      if (payload['action'] === 'todo') {
        return await new Promise<Response>((resolve) => { releaseTodo = resolve; });
      }
      if (payload['action'] === 'in-review') {
        return Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 });
      }
      if (payload['action'] === 'backlog') {
        const code = backlogErrors.shift();
        return Response.json({ code }, { status: 409 });
      }
      if (payload['action'] === 'duplicate-of' && payload['duplicateOf'] === '#98') {
        return Response.json({
          code: 'INVALID_REQUEST',
          fields: [{ field: 'duplicateOf', code: 'DUPLICATE_REFERENCE_TOO_LARGE' }],
        }, { status: 422 });
      }
      if (payload['action'] === 'duplicate-of' && payload['duplicateOf'] === '#99') {
        return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
      }
      if (payload['action'] === 'not-planned') {
        return Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
      }
      if (payload['action'] === 'done') {
        return await new Promise<Response>((resolve) => { releaseDone = resolve; });
      }
      const key = /issues\/([^/]+)\/actions$/.exec(url)?.[1] ?? '';
      return Response.json({
        issue: {
          ...available({
            key, title: key === '43' ? 'Close this issue' : 'Find original issue',
            revision: `rev-${key}-done`,
          }),
          state: 'closed',
        },
      });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  const firstTrigger = page.getByRole('button', { name: 'Triage issue #42: Add cursor pagination' });
  await expect.element(firstTrigger).toBeEnabled();
  await expect.element(page.getByRole('button', { name: 'Triage issue #50: Azure issue' })).toBeDisabled();
  await expect.element(page.getByText('Issue triage is supported for GitHub repositories only.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Triage issue #60: Read-only issue' })).toBeDisabled();
  await expect.element(page.getByText('You need write access to this repository.')).toBeVisible();
  await expect.element(page.getByText('Conflicting', { exact: true })).toBeVisible();
  await expect.element(page.getByText('No status', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Refresh this list to confirm the latest issue revision before triaging.')).toBeVisible();
  await expect.element(page.getByText('Repository access must be verified before triage is available.')).toBeVisible();
  await expect.element(page.getByText('Unavailable · reason not recognized')).toBeVisible();
  await expect.element(page.getByText('Closed issues cannot be triaged.')).toBeVisible();
  await expect.element(page.getByText('This provider does not support issue triage.')).toBeVisible();

  await firstTrigger.click();
  await expect.element(page.getByRole('group', { name: 'Status', exact: true })).toBeVisible();
  await expect.element(page.getByRole('group', { name: 'Close', exact: true })).toBeVisible();
  for (const name of ['Backlog', 'Todo', 'In review', 'Done', 'Not planned', 'Duplicate', 'Duplicate of #']) {
    await expect.element(page.getByRole('menuitem', { name, exact: true })).toBeVisible();
  }
  const backlog = page.getByRole('menuitem', { name: 'Backlog', exact: true });
  expect(document.activeElement).toBe(backlog.element());
  backlog.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  expect(document.activeElement).toBe(page.getByRole('menuitem', { name: 'Duplicate of #', exact: true }).element());
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  expect(document.activeElement).toBe(backlog.element());
  backlog.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await expect.element(firstTrigger).toHaveAttribute('aria-expanded', 'false');
  await firstTrigger.click();
  await firstTrigger.click();
  await firstTrigger.click();
  await vi.waitFor(() => expect(document.activeElement).toBe(backlog.element()));
  backlog.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  expect(document.activeElement).toBe(page.getByRole('menuitem', { name: 'Todo', exact: true }).element());
  await page.getByRole('menuitem', { name: 'Todo', exact: true }).click();
  await vi.waitFor(() => expect(releaseTodo).toBeTypeOf('function'));
  await expect.element(firstTrigger).toBeDisabled();
  const firstRow = page.getByRole('row').filter({ hasText: 'Add cursor pagination' });
  expect(firstRow.element().textContent).toContain('Todo');
  releaseTodo!(Response.json({
    issue: available({ workflowStatus: 'todo', revision: 'rev-2' }),
  }));
  await expect.element(page.getByText('Set #42 to Todo.')).toBeVisible();
  await vi.waitFor(() => expect(document.activeElement).toBe(firstTrigger.element()));
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await vi.waitFor(() => expect(firstRow.element().textContent).toContain('Todo'));
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await vi.waitFor(() => expect(firstRow.element().textContent).toContain('Todo'));
  authoritativeFirst = true;
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await vi.waitFor(() => expect(firstRow.element().textContent).toContain('In review'));
  await page.getByRole('button', { name: 'Open', exact: true }).click();

  await firstTrigger.click();
  await page.getByRole('menuitem', { name: 'In review', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('This issue changed on GitHub. Refresh the list before trying again.');
  expect(firstRow.element().textContent).toContain('Todo');
  for (const message of [
    'You no longer have permission to triage this issue. Check repository access and try again.',
    'You no longer have permission to triage this issue. Check repository access and try again.',
    'GitHub is rate limited. Wait a moment, then try again.',
    'GitHub could not apply that action. Check the issue and duplicate target.',
    'The action was not confirmed. The issue was restored; refresh and try again.',
  ]) {
    await firstTrigger.click();
    await page.getByRole('menuitem', { name: 'Backlog', exact: true }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent(message);
  }

  const closeTrigger = page.getByRole('button', { name: 'Triage issue #43: Close this issue' });
  await page.getByRole('button', { name: 'Close this issue', exact: true }).click();
  await closeTrigger.click();
  await page.getByRole('menuitem', { name: 'Not planned', exact: true }).click();
  await page.getByRole('button', { name: 'Close issue', exact: true }).click();
  await expect.element(
    page.getByRole('row').filter({ hasText: 'Close this issue' }).getByRole('alert'),
  ).toHaveTextContent('You no longer have permission to triage this issue. Check repository access and try again.');
  await vi.waitFor(() => expect(document.activeElement).toBe(closeTrigger.element()));
  await closeTrigger.click();
  await page.getByRole('menuitem', { name: 'Done', exact: true }).click();
  await expect.element(page.getByRole('dialog', { name: 'Close issue #43' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Close this issue', exact: true })).toBeVisible();
  await closeTrigger.click();
  await page.getByRole('menuitem', { name: 'Done', exact: true }).click();
  const closeDialog = page.getByRole('dialog', { name: 'Close issue #43' });
  await page.getByRole('button', { name: 'Close issue', exact: true }).click();
  await vi.waitFor(() => expect(releaseDone).toBeTypeOf('function'));
  closeDialog.element().querySelector('form')!.dispatchEvent(
    new SubmitEvent('submit', { bubbles: true, cancelable: true }),
  );
  expect(actionCalls.filter(({ action }) => action === 'done')).toHaveLength(1);
  closeDialog.element().dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await expect.element(closeDialog).toBeVisible();
  releaseDone!(Response.json({
    issue: { ...available({ key: '43', title: 'Close this issue', revision: 'rev-43-done' }), state: 'closed' },
  }));
  await expect.element(page.getByRole('button', { name: 'Close this issue', exact: true })).not.toBeInTheDocument();
  await vi.waitFor(() => expect(document.activeElement).toBe(
    page.getByRole('button', { name: 'Triage issue #44: Find original issue' }).element(),
  ));

  const duplicateTrigger = page.getByRole('button', { name: 'Triage issue #44: Find original issue' });
  await duplicateTrigger.click();
  await page.getByRole('menuitem', { name: 'Duplicate of #', exact: true }).click();
  const duplicateDialog = page.getByRole('dialog', { name: 'Mark as duplicate' });
  const reference = page.getByLabelText('Original issue number');
  expect(document.activeElement).toBe(reference.element());
  await page.getByRole('button', { name: 'Mark duplicate and close', exact: true }).click();
  await expect.element(duplicateDialog.getByRole('alert')).toHaveTextContent('Enter the issue number of the original issue.');
  await reference.fill('44');
  await page.getByRole('button', { name: 'Mark duplicate and close', exact: true }).click();
  await expect.element(duplicateDialog.getByRole('alert')).toHaveTextContent('The duplicate must point to a different issue.');
  await reference.fill('word');
  await page.getByRole('button', { name: 'Mark duplicate and close', exact: true }).click();
  await expect.element(duplicateDialog.getByRole('alert')).toHaveTextContent('Use a positive whole issue number, with or without #.');
  await reference.fill('9007199254740992');
  await page.getByRole('button', { name: 'Mark duplicate and close', exact: true }).click();
  await expect.element(duplicateDialog.getByRole('alert')).toHaveTextContent('That issue number is too large.');
  await reference.fill('#98');
  await page.getByRole('button', { name: 'Mark duplicate and close', exact: true }).click();
  await expect.element(duplicateDialog.getByRole('alert')).toHaveTextContent('That issue number is too large.');
  await reference.fill('#99');
  await page.getByRole('button', { name: 'Mark duplicate and close', exact: true }).click();
  await expect.element(duplicateDialog.getByRole('alert')).toHaveTextContent('The issue or duplicate target was not found. Refresh the list and try again.');
  await reference.fill('#77');
  await page.getByRole('button', { name: 'Mark duplicate and close', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Find original issue', exact: true })).not.toBeInTheDocument();
  await vi.waitFor(() => expect(actionCalls.map(({ action }) => action)).toEqual([
    'todo', 'in-review', 'backlog', 'backlog', 'backlog', 'backlog', 'backlog',
    'not-planned', 'done', 'duplicate-of', 'duplicate-of', 'duplicate-of',
  ]));
  expect(actionCalls.at(-1)).toMatchObject({ action: 'duplicate-of', duplicateOf: '#77', expectedRevision: 'rev-44' });
});
