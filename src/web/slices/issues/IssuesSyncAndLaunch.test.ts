import { readIssueQueue } from './model.js';
import { trace } from '@opentelemetry/api';
import { mount, unmount } from 'svelte';
import { createSubscriber, SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { BrowserIngestRecord } from '../../../shared/core/telemetry-schemas.js';
import { shellContext } from '../../shell/context.js';
import { BROWSER_TRACER_NAME, getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import { launchPendingIssueRun } from './api.js';
import IssuesPage from './IssuesPage.svelte';
import { connections, labelChoices, sampleIssue, runOptions } from './work-pages.test-helper.js';
import '../../portal.css';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  const activeTelemetry = getBrowserTelemetry();
  if (activeTelemetry) await activeTelemetry.shutdown();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  target.remove();
});

it('shows automatic Sync progress and re-reads until the repository becomes current', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let snapshotReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) {
      snapshotReads += 1;
      if (snapshotReads === 1) return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
      if (snapshotReads === 2) return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/catalog-api.');
  await vi.advanceTimersByTimeAsync(4_000);
  await expect.element(page.getByText('Syncing contoso/catalog-api in the background…')).toBeVisible();
  expect(snapshotReads).toBe(2);
  await vi.advanceTimersByTimeAsync(4_000);
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  expect(snapshotReads).toBe(3);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(snapshotReads).toBe(3);
});

it('automatically syncs an unavailable repository once and displays recovered issues', async () => {
  let snapshotReads = 0;
  let syncRequests = 0;
  let operationRead = false;
  const operation = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') {
      syncRequests += 1;
      return Response.json({ operationId: 'op-recover' }, { status: 202 });
    }
    if (url === '/api/operations/op-recover') {
      operationRead = true;
      return operation.promise;
    }
    if (url.includes('/issues?')) {
      snapshotReads += 1;
      if (snapshotReads === 1) return Response.json({
        freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null,
      });
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null,
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await vi.waitFor(() => expect(operationRead).toBe(true));
  await expect.element(page.getByText('Syncing contoso/catalog-api to reload issues…')).toBeVisible();
  expect(syncRequests).toBe(1);
  expect(target.querySelector('[role="alert"]')).toBeNull();
  operation.resolve(Response.json({
    id: 'op-recover', kind: 'sync_connection', state: 'completed', problemCode: null,
  }));
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  expect(syncRequests).toBe(1);
  expect(target.querySelector('[role="alert"]')).toBeNull();
});

it('shows one safe start-failure reason and does not retry automatic Sync', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let snapshotReads = 0;
  let syncRequests = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') {
      syncRequests += 1;
      return Response.json({ code: 'SYNC_REJECTED' }, { status: 503 });
    }
    if (url.includes('/issues?')) {
      snapshotReads += 1;
      return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/catalog-api.');
  await expect.element(page.getByText(/Automatic Sync could not be started\. Use Sync to try again\./)).toBeVisible();
  expect(syncRequests).toBe(1);
  const beforePoll = snapshotReads;
  await vi.advanceTimersByTimeAsync(4_000);
  await vi.waitFor(() => expect(snapshotReads).toBe(beforePoll + 1));
  expect(syncRequests).toBe(1);
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
});

it('shows one terminal operation error and exhausts retry for the failure episode', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let snapshotReads = 0;
  let syncRequests = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') {
      syncRequests += 1;
      return Response.json({ operationId: 'op-partial' }, { status: 202 });
    }
    if (url === '/api/operations/op-partial') return Response.json({
      id: 'op-partial', kind: 'sync_connection', state: 'partial', problemCode: 'PROVIDER_ERROR',
    });
    if (url.includes('/issues?')) {
      snapshotReads += 1;
      return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/catalog-api.');
  await expect.element(page.getByText(/Automatic Sync did not complete successfully\. Use Sync to try again\./)).toBeVisible();
  expect(syncRequests).toBe(1);
  const beforePoll = snapshotReads;
  await vi.advanceTimersByTimeAsync(4_000);
  await vi.waitFor(() => expect(snapshotReads).toBe(beforePoll + 1));
  expect(syncRequests).toBe(1);
  expect(target.querySelectorAll('[role="alert"]')).toHaveLength(1);
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
});

it('does not render rows from the previous issue-state episode after its replacement load fails', async () => {
  let issueState = 'open';
  let openReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) {
      const requestedState = /state=closed/.test(url) ? 'closed' : 'open';
      issueState = requestedState;
      if (requestedState === 'closed') return Response.json({ code: 'SNAPSHOT_UNAVAILABLE' }, { status: 503 });
      openReads += 1;
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null,
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await vi.waitFor(() => expect(issueState).toBe('closed'));
  await expect.element(page.getByText('Add cursor pagination')).not.toBeInTheDocument();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/catalog-api.');
  expect(openReads).toBe(1);
});

it('does not post Sync while a repository reports an existing background Sync', async () => {
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({
      freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null,
    });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText('Syncing contoso/catalog-api in the background…')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeDisabled();
  expect(fetcher.mock.calls.some(([url, init]) =>
    String(url).endsWith('/sync') && (init as RequestInit | undefined)?.method === 'POST')).toBe(false);
});

it('manual Sync targets only repositories that are not already syncing', async () => {
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web-portal' };
  let c2Reads = 0;
  const synced: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') {
      synced.push(url);
      return Response.json({ operationId: 'op-c2' }, { status: 202 });
    }
    if (url === '/api/operations/op-c2') return Response.json({
      id: 'op-c2', kind: 'sync_connection', state: 'completed', problemCode: null,
    });
    if (url.includes('/c1/issues?')) return Response.json({
      freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null,
    });
    if (url.includes('/c2/issues?')) {
      c2Reads += 1;
      return c2Reads === 1
        ? Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null })
        : Response.json({
          freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
          items: [{ ...sampleIssue, key: '84', title: 'Web portal issue' }], nextCursor: null,
        });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText(/contoso\/web-portal has not synced yet/)).toBeVisible();
  await page.getByRole('button', { name: 'Sync now', exact: true }).click();
  await expect.element(page.getByText('Web portal issue')).toBeVisible();
  expect(synced).toEqual(['/api/connections/c2/sync']);
});

it('shares the manual Sync in-flight guard and keeps manual re-entry usable', async () => {
  let snapshotReads = 0;
  let syncRequests = 0;
  const operation = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') {
      syncRequests += 1;
      return Response.json({ operationId: 'op-manual' }, { status: 202 });
    }
    if (url === '/api/operations/op-manual') return operation.promise;
    if (url.includes('/issues?')) {
      snapshotReads += 1;
      return snapshotReads === 1
        ? Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null })
        : Response.json({
          freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null,
        });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  const syncNow = page.getByRole('button', { name: 'Sync now', exact: true });
  await expect.element(syncNow).toBeVisible();
  await userEvent.keyboard('s');
  await expect.element(page.getByText(/Syncing 1 of 1 repository/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Syncing…', exact: true })).toBeDisabled();
  await syncNow.click({ force: true }).catch(() => {});
  expect(syncRequests).toBe(1);
  operation.resolve(Response.json({
    id: 'op-manual', kind: 'sync_connection', state: 'completed', problemCode: null,
  }));
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  expect(syncRequests).toBe(1);
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
  await expect.element(page.getByText('Sync requested for 1 repository.')).toBeVisible();
});

async function startManualSync(context = shellContext({})) {
  const operation = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'test' });
    if (url.endsWith('/sync')) return Response.json({ operationId: 'manual' }, { status: 202 });
    if (url === '/api/operations/manual') return operation.promise;
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url.endsWith('/issues')) return Response.json({
      issue: { ...sampleIssue, run: null }, description: { format: 'markdown', content: '' },
    }, { status: 201 });
    return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await sync.click();
  await expect.element(page.getByText(/Syncing 1 of 1 repository/)).toBeVisible();
  return async () => {
    operation.resolve(Response.json({ id: 'manual', kind: 'sync_connection', state: 'completed', problemCode: null }));
    await expect.element(sync).toBeEnabled();
  };
}

it('does not revive manual Sync progress on returning to Open after completion in Closed', async () => {
  const finish = await startManualSync();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(page.getByText('No closed issues match')).toBeVisible();
  await finish();
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.element(page.getByText('No open issues match')).toBeVisible();
  await expect.element(page.getByText(/Syncing 1 of 1 repository/)).not.toBeInTheDocument();
});

it('does not revive manual Sync progress when returning to a repository scope', async () => {
  const scope = new SvelteMap([['repo', 'r1']]);
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'scope', { get: () => scope.get('repo') ?? null });
  const finish = await startManualSync(context);
  scope.delete('repo');
  await expect.element(page.getByText('All repositories')).toBeVisible();
  await finish();
  scope.set('repo', 'r1');
  await expect.element(page.getByText('r1 only')).toBeVisible();
  await expect.element(page.getByText(/Syncing 1 of 1 repository/)).not.toBeInTheDocument();
});

it('keeps a newer creation notice when manual Sync finishes', async () => {
  const finish = await startManualSync();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill(sampleIssue.title);
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  const created = page.getByText(/Created work item #42/);
  await expect.element(created).toBeVisible();
  await finish();
  await expect.element(created).toBeVisible();
});

it('does not let a superseded scope recovery consume the next scope attempt', async () => {
  let updateScope = () => {};
  const subscribe = createSubscriber((update) => { updateScope = update; });
  let scope: string | null = 'r1';
  const context = shellContext({});
  const shell = [...context.values()][0] as object;
  Object.defineProperty(shell, 'scope', { get() { subscribe(); return scope; } });
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web-portal' };
  const oldOperation = Promise.withResolvers<Response>();
  let oldOperationSettled = false;
  let c1Syncs = 0;
  let c2Syncs = 0;
  let c2Reloaded = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') {
      c1Syncs += 1;
      return Response.json({ operationId: 'op-old' }, { status: 202 });
    }
    if (url === '/api/connections/c2/sync' && init?.method === 'POST') {
      c2Syncs += 1;
      return Response.json({ operationId: 'op-new' }, { status: 202 });
    }
    if (url === '/api/operations/op-old') return oldOperation.promise;
    if (url === '/api/operations/op-new') return Response.json({
      id: 'op-new', kind: 'sync_connection', state: 'failed', problemCode: 'PROVIDER_ERROR',
    });
    if (url.includes('/c1/issues?')) return oldOperationSettled
      ? Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: [{ ...sampleIssue, key: '83', title: 'Old scope issue' }], nextCursor: null,
      })
      : Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    if (url.includes('/c2/issues?')) {
      if (c2Syncs === 0) return Response.json({
        freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null,
      });
      c2Reloaded = true;
      return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await vi.waitFor(() => expect(c1Syncs).toBe(1));
  scope = null;
  updateScope();
  await vi.waitFor(() => expect(c2Syncs).toBe(1));
  await vi.waitFor(() => expect(c2Reloaded).toBe(true));
  expect(c1Syncs).toBe(1);
  expect(c2Syncs).toBe(1);
  oldOperationSettled = true;
  oldOperation.resolve(Response.json({
    id: 'op-old', kind: 'sync_connection', state: 'partial', problemCode: 'PROVIDER_ERROR',
  }));
  await expect.element(page.getByText('Old scope issue')).toBeVisible();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/web-portal.');
  await expect.element(page.getByText(
    'contoso/web-portal: Automatic Sync did not complete successfully. Use Sync to try again.',
  )).toBeVisible();
  await expect.element(page.getByText(
    'contoso/catalog-api: Automatic Sync did not complete successfully. Use Sync to try again.',
  )).toBeVisible();
  expect(c2Reloaded).toBe(true);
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ reportFreshness }) });
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  await vi.waitFor(() => expect(reportFreshness).toHaveBeenLastCalledWith({ kind: 'syncing' }));
});
it('creates and starts a run with defaults while disabling every create action', async () => {
  let issueRequests = 0;
  const starts: unknown[] = [];
  let releaseIssue: (() => void) | undefined;
  const issueGate = new Promise<void>((resolve) => { releaseIssue = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      issueRequests++;
      await issueGate;
      return Response.json({
        issue: { ...sampleIssue, key: '90', title: 'Create and start', run: null, launch: { available: true } },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return Response.json({ runId: 'run-90', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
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
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      issueRequests++;
      return Response.json({
        issue: { ...sampleIssue, key: '91', title: 'Custom start', run: null, launch: { available: true } },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return Response.json({ runId: 'run-91', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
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
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      createAttempts++;
      if (createAttempts === 1) return new Response(null, { status: 403 });
      return Response.json({
        issue: { ...sampleIssue, key: '92', title: 'Retry start', run: null, launch: { available: true } },
        description: { format: 'markdown', content: '' },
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

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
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

it.each(['options', 'receipt'])('retires a published issue when sign-out interrupts the launch %s', async (phase) => {
  const pending = Promise.withResolvers<Response>();
  let signedOut = false;
  let waiting = false;
  let starts = 0;
  const refreshSummary = vi.fn();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return signedOut ? new Response(null, { status: 401 }) : Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issues') && init?.method === 'POST') return Response.json({
      issue: { ...sampleIssue, run: null, launch: { available: true } }, description: { format: 'text', content: '' },
    }, { status: 201 });
    if (url.endsWith('/run-options')) {
      if (phase === 'receipt') return Response.json(runOptions);
      waiting = true;
      return pending.promise;
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts++;
      waiting = true;
      return pending.promise;
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ refreshSummary }) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill(sampleIssue.title);
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await vi.waitFor(() => expect(waiting).toBe(true));
  signedOut = true;
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  pending.resolve(Response.json(phase === 'options' ? runOptions : { runId: 'run-42', state: 'planning' }));
  await new Promise(requestAnimationFrame);
  expect(starts).toBe(phase === 'receipt' ? 1 : 0);
  expect(refreshSummary).not.toHaveBeenCalled();
  expect(target.textContent).not.toContain('#42');
});

it('only offers a failed launch in its checked repository and retires its notice on sign-out', async () => {
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/other' };
  const scope = new SvelteMap([['repo', 'r1']]);
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'scope', { get: () => scope.get('repo') });
  const detail = Promise.withResolvers<Response>();
  let signal: AbortSignal | null | undefined;
  let signedOut = false;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return signedOut ? new Response(null, { status: 401 }) : Response.json({ items: [...connections, other] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.includes('/issues?')) return Response.json({
      freshness: 'current', fetchedAt: null, items: url.includes('/c2/') ? [sampleIssue] : [], nextCursor: null,
    });
    if (url.endsWith('/issues/42')) {
      signal = init?.signal;
      return detail.promise;
    }
    if (url.endsWith('/issues') && init?.method === 'POST') return Response.json({
      issue: { ...sampleIssue, key: '93', title: 'Retry here', run: null, launch: { available: true } },
      description: { format: 'markdown', content: '' },
    }, { status: 201 });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') return new Response(null, { status: 503 });
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Retry here');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  const retry = page.getByRole('button', { name: 'Retry starting run' });
  await expect.element(retry).toBeVisible();
  scope.set('repo', 'r2');
  await page.getByRole('button', { name: sampleIssue.title }).click();
  await expect.element(retry).not.toBeInTheDocument();
  expect(target.textContent).not.toContain('#93');
  await expect.element(page.getByRole('button', { name: 'New work item' })).toBeEnabled();
  scope.set('repo', 'r1');
  await expect.element(retry).toBeVisible();
  expect(signal?.aborted).toBe(true);
  detail.resolve(Response.json({ issue: sampleIssue, description: { format: 'text', content: 'Obsolete' } }));
  signedOut = true;
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  expect(target.textContent).not.toContain('#93');
  await expect.element(retry).not.toBeInTheDocument();
});

it('keeps an unconfirmed start receipt retryable without changing its request', async () => {
  const starts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') return Response.json({
      issue: { ...sampleIssue, key: '93', title: 'Retry receipt', run: null, launch: { available: true } },
      description: { format: 'markdown', content: '' },
    }, { status: 201 });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return starts.length === 1
        ? Response.json({ runId: 'not/a/run', state: 'planning' }, { status: 202 })
        : Response.json({ runId: 'run-93', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Retry receipt');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Retry starting run' }).element()).not.toBeNull());
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await vi.waitFor(() => expect(starts).toHaveLength(2));
  expect(starts[1]).toEqual(starts[0]);
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-93');
});

it('covers IssuesPage search, RunLaunch start, composer edge cases, coverage refresh, and scope-sync boundaries', async () => {
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' };
  const uncheckedConn = { ...connections[0]!, id: 'c3', repoId: 'r3', name: 'contoso/hidden', access: 'unchecked' };
  const openLaunchIssue = {
    ...sampleIssue, key: '77', title: 'Launchable issue', author: null,
    launch: { available: true }, run: null,
  };
  const refreshSummary = vi.fn();
  const checkAccess = vi.fn(async () => {});
  let connectionReads = 0;
  let runOptionsMode: 'unavailable' | 'ok' = 'ok';
  let createdCount = 0;

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') {
      connectionReads += 1;
      return Response.json({ items: [connections[0]!, second, uncheckedConn] });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/c1/issues?')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [openLaunchIssue], nextCursor: null });
    }
    if (url.includes('/c2/issues?')) {
      return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
    }
    if (url === '/api/connections/c1/issues/77') {
      return Response.json({
        issue: openLaunchIssue, description: { format: 'text', content: 'Body text' },
        comments: { items: [], nextCursor: null },
      });
    }
    if (url.endsWith('/run-options')) {
      return Response.json(runOptionsMode === 'unavailable'
        ? { ...runOptions, start: { available: false, reasonCode: 'MODE_DISABLED' } }
        : runOptions);
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      return Response.json({ runId: `run-${++createdCount}`, state: 'planning' }, { status: 202 });
    }
    if (url.endsWith('/issues') && init?.method === 'POST') {
      const n = ++createdCount;
      return Response.json({
        issue: { ...openLaunchIssue, key: String(500 + n), title: `Created ${n}` },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ refreshSummary, checkAccess }) });
  await expect.element(page.getByText('Launchable issue')).toBeVisible();

  // Clicking already-active Open button is a no-op
  const readsBeforeNoop = connectionReads;
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  expect(connectionReads).toBe(readsBeforeNoop);

  // Search filters out non-matching issues (including author: null)
  const search = page.getByLabelText('Search issues');
  await search.fill('no-such-issue');
  await expect.element(page.getByText('No open issues match')).toBeVisible();
  await search.fill('');
  await expect.element(page.getByText('Launchable issue')).toBeVisible();

  // Coverage Check access reloads IssuesPage
  await page.getByRole('button', { name: 'Check access to contoso/hidden' }).click();
  await vi.waitFor(() => expect(connectionReads).toBeGreaterThan(readsBeforeNoop));
  expect(checkAccess).toHaveBeenCalledWith('c3');

  // Expand launchable issue and start a run via RunLaunch onStarted callback
  await page.getByRole('button', { name: 'Launchable issue' }).click();
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toBeVisible();
  expect(refreshSummary).toHaveBeenCalled();

  // Create one work item first (selecting second repo), then create a second work item with start failing on unavailable run options and retrying
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Repository').selectOptions('c2');
  // Whitespace-only title submit guard
  await page.getByLabelText('Title').fill('   ');
  target.querySelector('form.composer')?.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
  await page.getByLabelText('Title').fill('First created');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByText(/Created work item #502 in contoso\/web/)).toBeVisible();

  runOptionsMode = 'unavailable';
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Second created');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Retry starting run' })).toBeVisible();

  runOptionsMode = 'ok';
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await expect.element(page.getByText(/and started a run\./)).toBeVisible();
  await unmount(instance);

  // Stale issue detail responses (resolve & reject) + re-entrant syncScope and startPendingRun guards
  const issue2 = { ...sampleIssue, key: '78', title: 'Second issue', run: null, launch: { available: true } };
  const detail1Ok = Promise.withResolvers<Response>();
  const detail1Err = Promise.withResolvers<Response>();
  const pendingRetry = Promise.withResolvers<Response>();
  const pendingSync = Promise.withResolvers<Response>();
  let detail1Calls = 0;
  let runStarts = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return pendingSync.promise;
    if (url.endsWith('/issues') && init?.method === 'POST') {
      return Response.json({
        issue: { ...openLaunchIssue, key: '599', title: 'Guarded run' },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      runStarts += 1;
      return runStarts === 1 ? new Response(null, { status: 500 }) : pendingRetry.promise;
    }
    if (url.includes('/issues/77')) {
      detail1Calls += 1;
      return detail1Calls === 1 ? detail1Ok.promise : detail1Err.promise;
    }
    if (url.includes('/issues/78')) {
      return Response.json({ issue: issue2, description: { format: 'text', content: 'Issue two body' }, comments: { items: [], nextCursor: null } });
    }
    if (url.includes('/issues?')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [openLaunchIssue, issue2], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Launchable issue' }).click();
  await page.getByRole('button', { name: 'Second issue' }).click();
  await expect.element(page.getByText('Issue two body')).toBeVisible();
  detail1Ok.resolve(Response.json({ issue: openLaunchIssue, description: { format: 'text', content: 'Stale ok' }, comments: { items: [], nextCursor: null } }));
  await detail1Ok.promise;
  await page.getByRole('button', { name: 'Launchable issue' }).click();
  await page.getByRole('button', { name: 'Second issue' }).click();
  detail1Err.reject(new Error('stale err'));
  await detail1Err.promise.catch(() => {});

  // Re-entrant syncScope guard on IssuesPage
  const syncBtn = page.getByRole('button', { name: 'Sync', exact: true }).element() as HTMLButtonElement;
  syncBtn.click();
  await vi.waitFor(() => expect(syncBtn.disabled).toBe(true));
  syncBtn.disabled = false;
  syncBtn.click();
  pendingSync.resolve(Response.json({}));
  await pendingSync.promise;
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Sync', exact: true }).element()).not.toBeDisabled());

  // Re-entrant startPendingRun guard on IssuesPage
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Guarded run');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Retry starting run' })).toBeVisible();
  const retryBtn = page.getByRole('button', { name: 'Retry starting run' }).element() as HTMLButtonElement;
  retryBtn.click();
  await vi.waitFor(() => expect(retryBtn.disabled).toBe(true));
  retryBtn.disabled = false;
  retryBtn.click();
  pendingRetry.resolve(Response.json({ runId: 'run-guarded', state: 'planning' }, { status: 202 }));
  await pendingRetry.promise;
  await expect.element(page.getByText(/and started a run\./)).toBeVisible();
  await unmount(instance);

  // Two unsynced repos + scopeName null fallback + stale AI draft CSRF & error after closing composer
  const csrfDeferred = Promise.withResolvers<Response>();
  const draftDeferred = Promise.withResolvers<Response>();
  let holdCsrf = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    if (url === '/api/auth/csrf') return holdCsrf ? csrfDeferred.promise : Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') return draftDeferred.promise;
    return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText(/contoso\/catalog-api, contoso\/web have not synced yet\./)).toBeVisible();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Draft idea');
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  // Close composer while /api/auth/csrf is in flight
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  csrfDeferred.resolve(Response.json({ csrfToken: 'tok' }));
  await csrfDeferred.promise;

  // Now hold /issues/draft, close composer, then reject it
  holdCsrf = false;
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  draftDeferred.reject(new Error('network fail'));
  await draftDeferred.promise.catch(() => {});
  await unmount(instance);

  // scope-sync edge cases: null scopeName, null items across pages, non-SNAPSHOT_CHANGED loadMore error, multi-batch truncation, and aborted sync op wait
  let loadMoreFail = false;
  const pageOf = (url: string) => {
    const match = /cursor=cur-(\d+)/.exec(url);
    return match ? Number(match[1]) : 1;
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return Response.json({ operationId: 'op-slow' }, { status: 202 });
    if (url === '/api/operations/op-slow') return Response.json({ id: 'op-slow', kind: 'sync', state: 'running', problemCode: null });
    if (url.includes('cursor=cur-11') && loadMoreFail) return new Response(null, { status: 500 });
    const n = pageOf(url);
    if (n === 1 || n === 2) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: null, nextCursor: `cur-${n + 1}`,
      });
    }
    return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...sampleIssue, key: String(600 + n), title: `Batch issue ${n}` }],
      nextCursor: n >= 25 ? null : `cur-${n + 1}`,
    });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ scope: 'r1', scopeName: null }) });
  await expect.element(page.getByText('r1 only', { exact: true })).toBeVisible();
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  // Load more stays truncated because 25 pages > 20; then a null-items unavailable batch clears truncation cleanly
  let loadMoreNullItems = false;
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Batch issue 20')).toBeVisible();
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  loadMoreNullItems = true;
  const originalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (loadMoreNullItems && url.includes('cursor=cur-21')) {
      return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    }
    return originalFetch(url, init);
  }));
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).not.toBeInTheDocument();
  loadMoreNullItems = false;
  vi.stubGlobal('fetch', originalFetch);

  // Trigger Sync with perpetually-running operation, then unmount to abort waitForSyncOperation
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Syncing…' }).element()).toBeDisabled());
  await unmount(instance);

  // Non-SNAPSHOT_CHANGED error during Load more rethrows and resets loadingMore
  loadMoreFail = true;
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  const unhandled = vi.fn();
  const onRejection = (event: PromiseRejectionEvent) => { event.preventDefault(); unhandled(event.reason); };
  window.addEventListener('unhandledrejection', onRejection);
  try {
    await page.getByRole('button', { name: 'Load more', exact: true }).click();
    await vi.waitFor(() => expect(unhandled).toHaveBeenCalled());
  } finally {
    window.removeEventListener('unhandledrejection', onRejection);
  }
});

it('displays a duplicate-run collision banner offering Stop local run and Stop remote run', async () => {
  const posts: { url: string; body: unknown }[] = [];
  let issueListLoads = 0;
  let remoteStops = 0;
  let localStops = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/copilot/accounts') {
      return Response.json({
        defaultAccountId: 'acc-1',
        items: [{ id: 'acc-1', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
      });
    }
    if (url.includes('/issues?')) {
      issueListLoads += 1;
      return Response.json({
        freshness: 'current',
        fetchedAt: '2026-12-10T10:00:00.000Z',
        items: [sampleIssue],
        nextCursor: null,
      });
    }
    if (url.startsWith('/api/runs?')) {
      return Response.json({
        days: 7, range: '7d', repositories: [], unchecked: [],
        runs: [
          {
            runId: 'run-local-2', connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api',
            workItemKey: '42', title: 'Add cursor pagination', issueUrl: sampleIssue.url,
            state: 'working', workMode: 'github_managed', stage: 'build',
            attention: null, pendingItems: [], pull: null, pieces: [], liveSessions: 1,
            plannerModel: 'claude-sonnet-5', usage: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
            hasFailedChecks: false, usedAllReviewRounds: false, planRevisions: 1,
            createdAt: '2026-12-10T10:00:00.000Z', updatedAt: '2026-12-10T10:05:00.000Z',
            ownership: { syncMode: 'owned', deviceId: 'dev-a', deviceName: 'Home-PC', epoch: 1 },
          },
          {
            runId: 'run-remote-1', connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api',
            workItemKey: '42', title: 'Add cursor pagination', issueUrl: sampleIssue.url,
            state: 'working', workMode: 'github_managed', stage: 'build',
            attention: null, pendingItems: [], pull: null, pieces: [], liveSessions: 1,
            plannerModel: 'claude-sonnet-5', usage: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
            hasFailedChecks: false, usedAllReviewRounds: false, planRevisions: 1,
            createdAt: '2026-12-10T09:50:00.000Z', updatedAt: '2026-12-10T10:04:00.000Z',
            ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
          },
        ],
        summary: {
          runsInFlight: 2, activeSessions: 2, needsYouRuns: 0, needsYouHasDecision: false,
          oldestWaitAt: null, prsOpened: 0, prsMerged: 0, prsClosedUnmerged: 0,
          credits: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
          medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
          dailyCredits: [], dailyRunsInFlight: [], models: [],
          friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
        },
      });
    }
    if (url === '/api/runs/run-remote-1/takeover-preview') {
      return Response.json({
        runId: 'run-remote-1', state: 'working', workMode: 'github_managed', ownerDeviceName: 'Work-Laptop',
        epoch: 2, snapshotBlobSha: 'd'.repeat(40), lastSnapshotAt: '2026-12-10T11:30:00.000Z',
        liveDeviceWarning: false, provenanceVerified: true, provenanceReason: null,
        models: { planner: 'claude-sonnet-5', implementer: 'gpt-5', reviewer: 'claude-sonnet-5', merger: 'gpt-5' },
        customInstructions: null, pendingFeedback: null, pieceRetryGuidance: [], conflictGuidance: null,
      });
    }
    if (init?.method === 'POST') {
      posts.push({ url, body: init.body ? JSON.parse(String(init.body)) : {} });
      if (url === '/api/runs/run-remote-1/takeover') {
        remoteStops += 1;
        if (remoteStops === 1) return Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: 503 });
      }
      if (url === '/api/runs/run-local-2/stop') {
        localStops += 1;
        if (localStops === 1) return Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: 503 });
      }
      return Response.json(url.endsWith('/takeover') ? { run: { runId: 'run-remote-1', state: 'stopping' } } : { operationId: 'op-1' }, { status: url.endsWith('/takeover') ? 200 : 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: 'Stop local run' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Stop remote run' })).toBeVisible();

  await page.getByRole('button', { name: 'Stop remote run' }).click();
  await expect.element(page.getByText('Unavailable · reason not recognized', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop remote run' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-remote-1/takeover' && (p.body as { intent?: string }).intent === 'stop')).toBe(true));
  await vi.waitFor(() => expect(issueListLoads).toBeGreaterThanOrEqual(2));

  const loadsBeforeLocalStop = issueListLoads;
  await page.getByRole('button', { name: 'Stop local run' }).click();
  await expect.element(page.getByText('Unavailable · reason not recognized', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop local run' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-local-2/stop')).toBe(true));
  await vi.waitFor(() => expect(issueListLoads).toBeGreaterThan(loadsBeforeLocalStop));
});

it('propagates ui.action.run.launch traceparent across await readRunOptions on pending-start retry', async () => {
  let runOptionsReads = 0;
  let recordingRetry = false;
  const retryTraceparents: { url: string; traceparent: string | null }[] = [];
  const ingestedRecords: BrowserIngestRecord[] = [];

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') {
      return Response.json({
        enabled: true,
        serviceName: 'software-factory-web',
        serviceVersion: '0.1.0',
        deploymentEnvironment: 'test',
        samplingRatio: 1,
        ingestPath: '/api/telemetry/ingest',
        flushIntervalMs: 60_000,
      });
    }
    if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
      const parsed = JSON.parse(String(init.body ?? '{}')) as { records?: BrowserIngestRecord[] };
      ingestedRecords.push(...(parsed.records ?? []));
      return new Response(null, { status: 204 });
    }
    if (recordingRetry && (url.includes('/run-options') || url === '/api/auth/csrf' || url.endsWith('/runs'))) {
      retryTraceparents.push({ url, traceparent: new Headers(init?.headers).get('traceparent') });
    }
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/issues') && init?.method === 'POST') {
      return Response.json({
        issue: { ...sampleIssue, key: '99', title: 'Traced retry', run: null, launch: { available: true } },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    if (url.includes('/run-options')) {
      runOptionsReads += 1;
      await Promise.resolve();
      return runOptionsReads === 1
        ? new Response(null, { status: 503 })
        : Response.json(runOptions);
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      return Response.json({ runId: 'run-99', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  const telemetry = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  await telemetry.ready;

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Traced retry');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain(
    'Work item #99 was created, but its run could not be started. The work item will not be created again.',
  ));

  recordingRetry = true;
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-99');
  recordingRetry = false;

  await telemetry.flush();
  const launchSpans = ingestedRecords.filter(
    (record): record is Extract<BrowserIngestRecord, { signal: 'trace' }> =>
      record.signal === 'trace' && record.name === 'ui.action.run.launch',
  );
  expect(launchSpans).toHaveLength(1);
  const expectedTracePattern = new RegExp(`^00-${launchSpans[0]!.traceId}-[0-9a-f]{16}-01$`);
  expect(retryTraceparents.map((entry) => entry.url)).toEqual([
    '/api/connections/c1/run-options',
    '/api/auth/csrf',
    '/api/connections/c1/runs',
  ]);
  for (const entry of retryTraceparents) {
    expect(entry.traceparent).toMatch(expectedTracePattern);
  }

  // Also verify implicit context.active() fallback in launchPendingIssueRun across await readRunOptions.
  const implicitHeaders: (string | null)[] = [];
  recordingRetry = true;
  retryTraceparents.length = 0;
  let directTraceId = '';
  await trace.getTracer(BROWSER_TRACER_NAME).startActiveSpan('ui.action.direct_parent', async (span) => {
    directTraceId = span.spanContext().traceId;
    try {
      await launchPendingIssueRun(
        {
          connection: connections[0]!,
          issue: { ...sampleIssue, key: '100', run: null, launch: { available: true } },
          requestId: 'req-direct',
          launch: undefined,
          error: '',
        },
        new AbortController().signal,
        () => false,
      );
    } finally {
      span.end();
    }
  });
  implicitHeaders.push(...retryTraceparents.map((entry) => entry.traceparent));
  expect(implicitHeaders).toHaveLength(3);
  for (const header of implicitHeaders) {
    expect(header).toMatch(new RegExp(`^00-${directTraceId}-[0-9a-f]{16}-01$`));
  }
});

