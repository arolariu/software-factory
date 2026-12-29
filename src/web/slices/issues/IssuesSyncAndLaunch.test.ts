import { readIssueQueue } from './model.js';
import { trace } from '@opentelemetry/api';
import { mount, unmount } from 'svelte';
import { createSubscriber, SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { BrowserIngestRecord } from '../../../shared/core/telemetry-schemas.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import type { ControlRoomRunDto } from '../../../shared/slices/runs/schemas.js';
import AppShell from '../../routes/Portal.test-helper.svelte';
import { createDrafts, shellContext } from '../../shell/context.js';
import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
import { BROWSER_TRACER_NAME, getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import { launchPendingIssueRun } from './api.js';
import IssuesPage from './IssuesPage.svelte';
import { connections, labelChoices, reactiveComposerState, sampleIssue, runOptions } from './work-pages.test-helper.js';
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

it('does not upgrade failed passive rereads to a write-capable Sync on the next poll', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let reads = 0;
  const posts: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push(url);
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0], generation: 1 }] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/snapshot-refresh')) return Response.json({ state: 'queued', operationId: 'op' });
    if (url.endsWith('/operations/op')) return Response.json({ state: 'failed', problemCode: 'PROVIDER_ERROR' });
    if (url.includes('/issues?') && ++reads === 1) return Response.json({
      freshness: 'current', fetchedAt: new Date().toISOString(), items: [sampleIssue], nextCursor: null,
    });
    return Response.json({ code: 'PROVIDER_ERROR' }, { status: 503 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.poll(() => reads).toBe(2);
  await vi.advanceTimersByTimeAsync(4000);
  await expect.poll(() => reads).toBe(3);
  await new Promise(resolve => requestAnimationFrame(resolve));
  expect(posts).toEqual(['/api/connections/c1/snapshot-refresh']);
});

it('leaves unavailable Classic Git recovery to the read-only server job', async () => {
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') writes.push(url);
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0], provider: 'local_git', host: 'local', generation: 1 }] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    return new Response(null, { status: 503 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByRole('alert')).toBeVisible();
  await new Promise(requestAnimationFrame);
  expect(writes).toEqual([]);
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

it('retries a failed manual Sync while expired rows remain withheld', async () => {
  let writes = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0], generation: 1 }] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) return Response.json({ state: 'disabled', checkAfterMs: null });
    if (url.endsWith('/sync')) { writes++; return Response.json({ code: 'INVALID_REQUEST' }, { status: 400 }); }
    return Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 403 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: 'Retry failed syncs (1)' }).click();
  await expect.poll(() => writes).toBe(2);
});

it('revalidates the failed issue sync target if access changes before retry dispatch', async () => {
  const access = new SvelteMap([['revision', 0]]);
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'accessVersion', { get: () => access.get('revision') });
  let writes = 0, csrfReads = 0;
  const csrf = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/csrf')) return ++csrfReads === 1 ? Response.json({ csrfToken: 'fixture' }) : csrf.promise;
    if (url.endsWith('/sync')) { writes++; return Response.json({ code: 'INVALID_REQUEST' }, { status: 400 }); }
    return Response.json({ items: [], freshness: 'current', nextCursor: null });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await sync.click();
  const retry = page.getByRole('button', { name: 'Retry failed syncs (1)' });
  await retry.click();
  await expect.poll(() => csrfReads).toBe(2);
  access.set('revision', 1);
  await new Promise(requestAnimationFrame);
  csrf.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(sync).toBeEnabled();
  expect(writes).toBe(1);
  expect(retry.query()).toBeNull();
});

it.each(['failed', 'partial'])('retries only the %s repository from the last manual issue sync without replaying uncertain requests', async (state) => {
  const repos = Array.from({ length: 5 }, (_, i) => ({ ...connections[0]!, id: `c${i + 1}`, repoId: `r${i + 1}`, name: `org/repo-${i + 1}` }));
  const writes: string[] = [];
  let retry = false;
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/connections') return Response.json({ items: repos });
    if (path.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (path.endsWith('/sync') && init?.method === 'POST') {
      writes.push(`POST ${path}`);
      if (path.includes('c5')) throw new TypeError('No reply');
      return Response.json(path.includes('c4') ? {} : { operationId: path.split('/')[3] });
    }
    if (path.includes('/operations/')) return Response.json({ state: !retry && path.endsWith('c3') ? state : 'completed', problemCode: null });
    return Response.json({ items: [], freshness: 'current', nextCursor: null });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  const again = page.getByRole('button', { name: 'Retry failed syncs (1)' });
  await expect.element(again).toBeVisible();
  expect(writes).toHaveLength(5);
  writes.length = 0;
  retry = true;
  await again.click();
  await expect.poll(() => writes).toEqual(['POST /api/connections/c3/sync']);
  await expect.element(page.getByText(/4 of 5 repositories/)).toBeVisible();
  await expect.element(again).not.toBeInTheDocument();
  expect(target.textContent).toMatch(/repo-5: .*not confirmed/i);
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  expect(target.textContent).not.toContain('repo-5:');
});

it('does not start repository requests after leaving a queue during connection parsing', async () => {
  const controller = new AbortController();
  const parsing = Promise.withResolvers<void>();
  const body = Promise.withResolvers<{ items: typeof connections }>();
  const transport = vi.fn(async () => Response.json({ items: [] }));
  vi.stubGlobal('fetch', transport);
  const parser = vi.spyOn(Response.prototype, 'json').mockImplementationOnce(() => {
    parsing.resolve();
    return body.promise;
  });
  try {
    const queue = readIssueQueue(null, 'closed', [], controller.signal);
    await parsing.promise;
    controller.abort();
    body.resolve({ items: connections });
    await expect(queue).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).toHaveBeenCalledOnce();
  } finally { parser.mockRestore(); }
});

it('manual Sync targets only repositories that are not already syncing', async () => {
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web-portal' };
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
      return !synced.includes('/api/connections/c2/sync')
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
        issue: { ...sampleIssue, key: '90', title: 'Create and start', run: null, launch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' } },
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
  await expect.element(page.getByRole('button', { name: 'Discard draft', exact: true })).toBeVisible();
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

it.each(['discard', 'retarget'])('keeps custom launch instructions only within one draft: %s', async (change) => {
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' };
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') writes.push(url);
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: [...connections, other] });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.includes('/run-options')) return Response.json(runOptions);
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ confirm: async () => true }) });
  const create = page.getByRole('button', { name: 'New work item' });
  const custom = page.getByRole('button', { name: 'Create work item and start custom agentic run', exact: true });
  const title = page.getByLabelText('Title', { exact: true });
  const instructions = page.getByLabelText('Custom instructions (optional)');
  await create.click();
  await title.fill('First');
  await custom.click();
  await instructions.fill('Only for the first draft');
  await userEvent.keyboard('{Escape}');
  await custom.click();
  await expect.element(instructions).toHaveValue('Only for the first draft');
  await userEvent.keyboard('{Escape}');
  if (change === 'discard') {
    await page.getByRole('button', { name: 'Discard draft', exact: true }).click();
    await create.click();
  } else await page.getByRole('combobox', { name: 'Repository', exact: true }).selectOptions('c2');
  await title.fill('Second');
  await custom.click();
  await expect.element(instructions).toHaveValue('');
  expect(writes).toEqual([]);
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
  await expect.element(dialog.getByLabelText('Planner model')).toHaveValue('gpt-5');
  await dialog.getByLabelText('Custom instructions (optional)').fill('Do not rewrite the API.');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Custom start');
  expect(issueRequests).toBe(0);

  await custom.click();
  await expect.element(dialog.getByLabelText('Planner model')).toHaveValue('gpt-5');
  await dialog.getByLabelText('Planner model').selectOptions('claude-sonnet-4');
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

it('rechecks an expired grant on the existing issue even when the shell still thinks access is checked', async () => {
  const previous = location.href;
  history.replaceState(null, '', '/issues');
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const calls: string[] = [];
  const check = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/connections' || (url === '/api/access-checks' && init?.body === '{}')) return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [row], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: row, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null },
    });
    if (url === '/api/access-checks') {
      calls.push(`check ${JSON.parse(String(init?.body)).connectionId}`);
      return check.promise;
    }
    if (url.includes('/run-options')) { calls.push(url); return Response.json(runOptions); }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      calls.push('start');
      return Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 503 });
    }
    return new Response(null, { status: 404 });
  });
  try {
    instance = mount(AppShell, { target });
    await page.getByRole('button', { name: row.title }).click();
    const start = page.getByRole('button', { name: 'Start run', exact: true });
    await start.click();
    await expect.element(page.getByText(/repository access could not be verified/i)).toBeVisible();
    await expect.element(start).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Check repository access' }).click();
    await vi.waitFor(() => expect(calls).toEqual(['/api/connections/c1/run-options', 'start', 'check c1']));
    check.resolve(Response.json({ items: connections }));
    await expect.element(page.getByRole('radio', { name: 'GitHub-managed (@copilot)' })).not.toBeChecked();
    await expect.element(start).toBeDisabled();
    expect(calls).toEqual(['/api/connections/c1/run-options', 'start', 'check c1', '/api/connections/c1/run-options?refresh=1']);
  } finally { history.replaceState(null, '', previous); }
});

const bothRuntimes = {
  ...runOptions, workModes: { ...runOptions.workModes, factory_managed: { available: true } },
  models: { ...runOptions.models, items: runOptions.models.items.map(model => ({ ...model, workModes: ['github_managed', 'factory_managed'] })) },
};

it.each(['collapsed', 'awaiting CSRF'])('withholds starts on a retained issue (%s) until access recovers and the owner replaces the refused runtime', async (phase) => {
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const recovery = Promise.withResolvers<Response>();
  const csrf = Promise.withResolvers<Response>();
  const starts: string[] = [];
  let reads = 0, syncs = 0, tokens = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return ++reads === 2 ? new Response(null, { status: 503 }) : Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [row], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: row, description: { format: 'text', content: 'Issue details' }, comments: { items: [], nextCursor: null },
    });
    if (url.endsWith('/csrf')) return phase === 'awaiting CSRF' && ++tokens === 2 ? csrf.promise : Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/sync')) return Response.json({ operationId: `sync-${++syncs}` }, { status: 202 });
    if (url.endsWith('/operations/sync-1')) return Response.json({ state: 'completed', problemCode: null });
    if (url.endsWith('/operations/sync-2')) return recovery.promise;
    if (url.includes('/run-options')) return Response.json(starts.length ? {
      ...bothRuntimes, defaults: { ...runOptions.defaults, workMode: 'factory_managed' },
      workModes: { github_managed: { available: false, reasonCode: 'MODE_DISABLED' }, factory_managed: { available: true } },
    } : runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)).workMode);
      return starts.length === 1 ? Response.json({
        code: 'CAPABILITY_UNAVAILABLE', fields: [{ field: 'workMode', code: 'MODE_DISABLED' }],
      }, { status: 409 }) : Response.json({ runId: 'chosen-run', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  const title = page.getByRole('button', { name: row.title });
  const start = page.getByRole('button', { name: 'Start run', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  const reload = page.getByRole('button', { name: 'Retry loading options' });
  const factory = page.getByRole('radio', { name: 'Factory-managed (local SDK)' });
  await title.click();
  await start.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/hasn't enabled this work mode/);
  if (phase === 'awaiting CSRF') {
    await reload.click();
    await factory.click();
    await start.click();
    await expect.poll(() => tokens).toBe(2);
  }
  await title.click();
  await sync.click();
  await expect.poll(() => syncs).toBe(2);
  csrf.resolve(Response.json({ csrfToken: 'ok' }));
  await title.click();
  await expect.element(page.getByText('Issue details', { exact: true })).toBeVisible();
  expect(start.query()).toBeNull();
  expect(starts).toEqual(['github_managed']);
  recovery.resolve(Response.json({ state: 'completed', problemCode: null }));
  await expect.element(sync).toBeEnabled();
  await title.click();
  await reload.click();
  await expect.element(factory).not.toBeChecked();
  await expect.element(start).toBeDisabled();
  await factory.click();
  await start.click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/chosen-run');
  expect(starts).toEqual(['github_managed', 'factory_managed']);
});

it.each([
  { phase: 'pending', view: 'Open' }, { phase: 'confirmed', view: 'Open' },
  { phase: 'pending', view: 'Closed' }, { phase: 'confirmed', view: 'Closed' },
])('keeps a newer $phase issue start when the original publication reply arrives late in $view', async ({ phase, view }) => {
  const published = Promise.withResolvers<Response>();
  const receipt = Promise.withResolvers<Response>();
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const created = { issue: row, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null } };
  let creates = 0;
  const starts: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: creates && !url.includes('state=closed') ? [row] : [], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json(created);
    if (url.endsWith('/issues') && init?.method === 'POST') { creates++; return published.promise; }
    if (url.endsWith('/sync')) return Response.json({ operationId: 'sync' }, { status: 202 });
    if (url.endsWith('/operations/sync')) return Response.json({ id: 'sync', kind: 'sync_connection', state: 'completed', problemCode: null });
    if (url.includes('/run-options')) return Response.json(bothRuntimes);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return starts.length === 1 ? receipt.promise : Response.json({ runId: 'next-run', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill(row.title);
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await expect.poll(() => creates).toBe(1);
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: row.title, exact: true }).click();
  await page.getByRole('button', { name: 'Configure run' }).click();
  await page.getByRole('radio', { name: 'Factory-managed (local SDK)' }).click();
  await page.getByLabelText('Planner model').selectOptions('claude-sonnet-4');
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  const accept = () => receipt.resolve(Response.json({ runId: 'new-choice', state: 'planning' }, { status: 202 }));
  const link = page.getByRole('link', { name: 'Open started run' });
  if (phase === 'confirmed') {
    accept();
    await expect.element(link).toBeVisible();
  }
  if (view === 'Closed') {
    await page.getByRole('button', { name: 'Closed', exact: true }).click();
    await expect.element(page.getByText('No closed issues match')).toBeVisible();
  }
  published.resolve(Response.json(created, { status: 201 }));
  await expect.element(page.getByText(/Created work item #42/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'New work item' })).toBeEnabled();
  expect(starts).toHaveLength(1);
  expect(JSON.parse(starts[0]!)).toMatchObject({ workMode: 'factory_managed', planner: { model: 'claude-sonnet-4' } });
  if (view === 'Closed') {
    await expect.element(page.getByText('No closed issues match')).toBeVisible();
    await page.getByRole('button', { name: 'Open', exact: true }).click();
    await page.getByRole('button', { name: row.title, exact: true }).click();
    if (phase === 'confirmed') {
      await page.getByRole('button', { name: 'Start run', exact: true }).click();
      await expect.element(link).toHaveAttribute('href', '/runs/next-run');
      return;
    }
  }
  if (phase === 'pending') accept();
  await expect.element(link).toHaveAttribute('href', '/runs/new-choice');
});

it.each(['before', 'after', 'after shell'])('does not revive a superseded publication launch when its reply arrives %s access recovery', async (timing) => {
  const published = Promise.withResolvers<Response>(), csrf = Promise.withResolvers<Response>();
  const recovery = Promise.withResolvers<Response>();
  const refreshSession = vi.fn();
  let verified = false;
  const context = timing === 'after shell' ? shellContext({
    get connections() {
      return [{ ...connections[0]!, provider: 'github', state: 'connected', access: verified ? 'checked' : 'unchecked' } as const];
    },
    refreshSession,
  }) : shellContext({});
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const created = { issue: row, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null } };
  const starts: string[] = [];
  let creates = 0, reads = 0, tokens = 0, syncs = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return ++reads === 3 ? new Response(null, { status: 503 }) : Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: creates ? [row] : [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.endsWith('/issues') && init?.method === 'POST') { creates++; return published.promise; }
    if (url.endsWith('/issues/42')) return Response.json(created);
    if (url.endsWith('/sync')) return Response.json({ operationId: `sync-${++syncs}` }, { status: 202 });
    if (url.endsWith('/operations/sync-3')) return recovery.promise;
    if (url.includes('/operations/')) return Response.json({ state: 'completed', problemCode: null });
    if (url.includes('/run-options')) return Response.json(bothRuntimes);
    if (url.endsWith('/csrf')) return ++tokens === 3 && timing !== 'after shell' ? csrf.promise : Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)).workMode);
      return Response.json({ runId: 'chosen-run', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  const create = page.getByRole('button', { name: 'New work item' });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  const title = page.getByRole('button', { name: row.title, exact: true });
  const startFactory = async () => {
    await title.click();
    await page.getByRole('button', { name: 'Configure run' }).click();
    await page.getByRole('radio', { name: 'Factory-managed (local SDK)' }).click();
    await page.getByRole('button', { name: 'Start run', exact: true }).click();
  };
  await create.click();
  await page.getByLabelText('Title').fill(row.title);
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await expect.poll(() => creates).toBe(1);
  await sync.click();
  await startFactory();
  if (timing === 'after shell') {
    expect(refreshSession).toHaveBeenCalledOnce();
    expect(tokens).toBe(2);
    verified = true;
    await title.click();
  } else {
    await expect.poll(() => tokens).toBe(3);
    await sync.click();
    await expect.poll(() => syncs).toBe(3);
  }
  const recover = async () => {
    recovery.resolve(Response.json({ state: 'completed', problemCode: null }));
    await expect.element(sync).toBeEnabled();
  };
  if (timing === 'after') await recover();
  published.resolve(Response.json(created, { status: 201 }));
  await expect.element(create).toBeEnabled();
  csrf.resolve(Response.json({ csrfToken: 'ok' }));
  if (timing === 'before') await recover();
  expect(starts).toEqual([]);
  await startFactory();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/chosen-run');
  expect(starts).toEqual(['factory_managed']);
  expect(creates).toBe(1);
});

it.each(['publication', 'run options', 'start CSRF'])('withholds a launch if access expires during %s', async (phase) => {
  const pending = Promise.withResolvers<void>(), recovery = Promise.withResolvers<Response>();
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  let waiting = false, reads = 0, syncs = 0, tokens = 0, starts = 0;
  const delay = (step: string, response: Response) => {
    if (step !== phase) return response;
    waiting = true;
    return pending.promise.then(() => response);
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return ++reads === 2 ? new Response(null, { status: 503 }) : Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.endsWith('/issues')) return delay('publication', Response.json({
      issue: row, description: { format: 'text', content: '' },
    }, { status: 201 }));
    if (url.endsWith('/sync')) return Response.json({ operationId: `sync-${++syncs}` }, { status: 202 });
    if (url.endsWith('/operations/sync-1')) return Response.json({ state: 'completed', problemCode: null });
    if (url.endsWith('/operations/sync-2')) return recovery.promise;
    if (url.includes('/run-options')) return delay('run options', Response.json(runOptions));
    if (url.endsWith('/csrf')) return delay(++tokens === 2 ? 'start CSRF' : 'other', Response.json({ csrfToken: 'ok' }));
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts++;
      return Response.json({ runId: 'unexpected', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  const create = page.getByRole('button', { name: 'New work item' });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await create.click();
  await page.getByLabelText('Title').fill(row.title);
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await expect.poll(() => waiting).toBe(true);
  await sync.click();
  await expect.poll(() => syncs).toBe(2);
  pending.resolve();
  await expect.element(create).toBeEnabled();
  recovery.resolve(Response.json({ state: 'completed', problemCode: null }));
  await expect.element(sync).toBeEnabled();
  await expect.element(page.getByRole('button', { name: row.title })).toBeVisible();
  expect(starts).toBe(0);
});

it.each(['row', 'publication', 'unchecked'])('explains a stale shell after reconnect before starting (%s)', async (origin) => {
  const previous = location.href;
  history.replaceState(null, '', '/issues');
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const created = { ...row, key: '93', title: 'New issue after reconnect' };
  const starts: string[] = [];
  let generation = 1, published = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/connections' || url === '/api/access-checks') {
      const access = origin === 'unchecked' && generation === 1 ? 'unchecked' : 'checked';
      return Response.json({ items: [{ ...connections[0], generation, access }] });
    }
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.includes('/issues?')) return Response.json({
      freshness: 'current', items: url.includes('state=closed') ? [] : published ? [created, row] : [row], nextCursor: null,
    });
    if (url.endsWith('/issues') && init?.method === 'POST') {
      published++;
      return Response.json({ issue: created, description: { format: 'text', content: '' } }, { status: 201 });
    }
    if (url.endsWith('/issues/42') || url.endsWith('/issues/93')) return Response.json({
      issue: url.endsWith('/93') ? created : row, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null },
    });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)).workItemKey);
      return Response.json({ runId: 'after-reconnect', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  try {
    instance = mount(AppShell, { target });
    const existing = page.getByRole('button', { name: row.title });
    if (origin === 'unchecked') await expect.element(page.getByRole('button', { name: 'Check access to contoso/catalog-api' })).toBeVisible();
    else await expect.element(existing).toBeVisible();
    generation++;
    await page.getByRole('button', { name: 'Closed', exact: true }).click();
    await expect.element(page.getByText('No closed issues match')).toBeVisible();
    await page.getByRole('button', { name: 'Open', exact: true }).click();
    await expect.element(existing).toBeVisible();
    const start = page.getByRole('button', { name: 'Start run', exact: true });
    if (origin === 'row') {
      await existing.click();
      await start.click();
    } else {
      await page.getByRole('button', { name: 'New work item' }).click();
      await page.getByLabelText('Title').fill(created.title);
      await page.getByRole('button', { name: 'Create work item and start agentic run' }).click();
      await expect.element(page.getByText(/Created work item #93/)).toBeVisible();
    }
    await expect.element(page.getByText(/reconnected.*refresh/i)).toHaveAttribute('role', 'alert');
    expect(starts).toEqual([]);
    await expect.element(start).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Refresh connections' }).click();
    const subject = origin === 'row' ? row : created;
    const title = page.getByRole('button', { name: subject.title });
    await expect.element(title).toHaveAttribute('aria-expanded', 'false');
    expect(starts).toEqual([]);
    await title.click();
    await start.click();
    await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/after-reconnect');
    expect(starts).toEqual([subject.key]);
    expect(published).toBe(origin === 'row' ? 0 : 1);
  } finally { history.replaceState(null, '', previous); }
});

it.each([
  { kind: 'default' }, { kind: 'custom' }, { kind: 'filtered' }, { kind: 'collapsed' },
  { kind: 'withdrawn planner', status: 400, problem: { code: 'INVALID_REQUEST', fields: [{ field: 'planner.model', code: 'MODEL_UNAVAILABLE' }] },
    message: /model is not available/i },
  { kind: 'invalid options', status: 400, problem: { code: 'INVALID_REQUEST' }, message: /reload options.*models/i },
  { kind: 'changed issue', status: 409, problem: { code: 'ISSUE_CHANGED' }, message: /issue.*open/i },
])('releases a refused $kind start for a fresh choice without republishing the issue', async ({ kind, status, problem, message }) => {
  const starts: { startRequestId: string; workMode: string; workItemKey: string }[] = [];
  const admission = Promise.withResolvers<Response>();
  let creates = 0;
  const reads: string[] = [];
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issues') && init?.method === 'POST') {
      creates++;
      return Response.json({ issue: row, description: { format: 'text', content: '' } }, { status: 201 });
    }
    if (url.includes('/run-options')) {
      reads.push(url);
      if (reads.length > 1 && kind === 'withdrawn planner') {
        const remaining = { model: 'claude-sonnet-4' };
        return Response.json({
          ...runOptions, defaults: { ...runOptions.defaults, planner: remaining, implementer: remaining },
          models: { ...runOptions.models, items: runOptions.models.items.slice(1) },
        });
      }
      return Response.json(reads.length === 1 ? runOptions : {
        ...runOptions, defaults: { ...runOptions.defaults, workMode: 'factory_managed' },
        workModes: { github_managed: { available: false, reasonCode: 'COPILOT_NOT_ASSIGNABLE' }, factory_managed: { available: true } },
        models: { ...runOptions.models, items: runOptions.models.items.map((model) => ({ ...model, workModes: ['factory_managed'] })) },
      });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return starts.length === 1 ? admission.promise : Response.json({ runId: 'new-run', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  const active = page.getByRole('button', { name: /Has active run/ });
  const title = page.getByRole('button', { name: row.title });
  if (kind === 'filtered') await active.click();
  const create = page.getByRole('button', { name: 'New work item' });
  await create.click();
  await page.getByLabelText('Title').fill(row.title);
  if (kind === 'custom') {
    await page.getByRole('button', { name: 'Create work item and start custom agentic run' }).click();
    await page.getByLabelText('Custom instructions (optional)').fill('Original selection only');
    await page.getByRole('button', { name: 'Create work item and start run', exact: true }).click();
  } else await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await vi.waitFor(() => expect(starts).toHaveLength(1));
  if (kind === 'collapsed') await title.click();
  const hidden = kind === 'filtered' || kind === 'collapsed';
  const reason = message ?? (hidden ? /The GitHub App needs more permissions/ : /Copilot can't be assigned/);
  admission.resolve(Response.json(problem ?? {
    code: 'CAPABILITY_UNAVAILABLE', fields: [{ field: 'workMode', code: hidden ? 'PERMISSIONS_MISSING' : 'COPILOT_NOT_ASSIGNABLE' }],
  }, { status: status ?? 409 }));
  const reveal = page.getByRole('button', { name: /show work item #42/i });
  if (hidden) {
    await expect.element(page.getByRole('alert')).toMatchTextContent(reason);
    if (kind === 'filtered') await expect.element(active).toHaveAttribute('aria-pressed', 'true');
    else await expect.element(title).toHaveAttribute('aria-expanded', 'false');
    await reveal.click();
    await expect.element(title).toHaveAttribute('aria-expanded', 'true');
    await expect.element(title).toHaveFocus();
    expect(reads).toHaveLength(1);
  }
  await expect.element(reveal).not.toBeInTheDocument();
  await expect.element(page.getByRole('alert')).toMatchTextContent(reason);
  await expect.element(page.getByRole('button', { name: 'Retry starting run' })).not.toBeInTheDocument();
  await expect.element(create).toBeEnabled();
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  const start = page.getByRole('button', { name: 'Start run', exact: true });
  const mode = kind === 'withdrawn planner' ? 'github_managed' : 'factory_managed';
  const choice = page.getByRole('radio', { name: mode === 'github_managed' ? 'GitHub-managed (@copilot)' : 'Factory-managed (local SDK)' });
  await expect.element(choice).not.toBeChecked();
  await expect.element(start).toBeDisabled();
  expect(starts).toHaveLength(1);
  await choice.click();
  await start.click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/new-run');
  expect(creates).toBe(1);
  expect(reads).toEqual(['/api/connections/c1/run-options', '/api/connections/c1/run-options?refresh=1']);
  expect(starts).toMatchObject([{ workMode: 'github_managed' }, { workMode: mode, workItemKey: '42' }]);
  if (kind === 'withdrawn planner') expect(starts[1]).toMatchObject({ planner: { model: 'claude-sonnet-4' } });
  expect(starts[1]!.startRequestId).not.toBe(starts[0]!.startRequestId);
  expect(starts[1]).not.toHaveProperty('customInstructions');
  await title.click();
  await expect.element(page.getByRole('link', { name: 'Run in flight' })).toHaveAttribute('href', '/runs/new-run');
  await expect.element(reveal).not.toBeInTheDocument();
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
});

const missingPermissions = { available: false, reasonCode: 'PERMISSIONS_MISSING' };
const deniedOffer = {
  ...runOptions, start: missingPermissions, defaults: null,
  workModes: { github_managed: missingPermissions, factory_managed: missingPermissions },
  models: { availability: missingPermissions, items: [] },
};

it.each(['accepted', 'lost', 'refused'])('settles a reconfigured start whose reply is %s while the issue is collapsed', async (reply) => {
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const receipt = Promise.withResolvers<Response>();
  const starts: string[] = [];
  let publications = 0, reads = 0;
  const accepted = () => Response.json({ runId: 'late-run', state: 'planning' }, { status: 202 });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issues') && init?.method === 'POST') {
      publications++;
      return Response.json({ issue: row, description: { format: 'text', content: '' } }, { status: 201 });
    }
    if (url.endsWith('/issues/42')) return Response.json({
      issue: row, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null },
    });
    if (url.includes('/run-options')) {
      reads++;
      return Response.json(reads === 1 ? runOptions : {
        ...runOptions, workModes: { ...runOptions.workModes, factory_managed: { available: true } },
        models: { ...runOptions.models, items: runOptions.models.items.map(model => ({ ...model, workModes: ['factory_managed'] })) },
      });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      if (starts.length === 1) return Response.json({
        code: 'CAPABILITY_UNAVAILABLE', fields: [{ field: 'workMode', code: 'PERMISSIONS_MISSING' }],
      }, { status: 409 });
      return starts.length === 2 ? receipt.promise : accepted();
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill(row.title);
  await page.getByRole('button', { name: 'Create work item and start agentic run' }).click();
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  await page.getByRole('radio', { name: 'Factory-managed (local SDK)' }).click();
  await page.getByLabelText('Planner model').selectOptions('claude-sonnet-4');
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect.poll(() => starts.length).toBe(2);
  const title = page.getByRole('button', { name: row.title });
  await title.click();
  await expect.element(title).toHaveAttribute('aria-expanded', 'false');
  receipt.resolve(reply === 'accepted' ? accepted() : reply === 'lost'
    ? Response.json({ code: 'INTERNAL_ERROR' }, { status: 500 })
    : Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 }));
  if (reply === 'refused') {
    await vi.waitFor(() => expect(target.textContent).toMatch(/issue changed/i));
    await page.getByRole('button', { name: 'Show work item #42' }).click();
    await expect.element(page.getByRole('alert')).toMatchTextContent(/issue changed/i);
    expect(starts).toHaveLength(2);
  } else {
    if (reply === 'lost') {
      await title.click();
      await vi.waitFor(() => expect(target.textContent).toContain("Start wasn't confirmed"));
      await page.getByRole('button', { name: 'Retry start', exact: true }).click();
      await expect.poll(() => starts.length).toBe(3);
      expect(starts[2]).toBe(starts[1]);
    }
    await vi.waitFor(() => expect(target.querySelector('a.run-link')?.getAttribute('href')).toBe('/runs/late-run'));
    expect(target.textContent).not.toContain('did not start');
  }
  expect(target.textContent).not.toContain('needs more permissions');
  expect(publications).toBe(1);
  expect(reads).toBe(2);
});

it.each([
  { read: 'Load more', timing: 'before', result: 'append', expected: 'started' },
  { read: 'Load more', timing: 'during', result: 'append', expected: 'started' },
  { read: 'Sync', timing: 'during', result: 'current', expected: 'started' },
  { read: 'Sync', timing: 'after', result: 'current', expected: 'started' },
  { read: 'Sync', timing: 'before', result: 'current', expected: null },
  { read: 'Sync', timing: 'before', result: 'stale', expected: 'started' },
  { read: 'Sync', timing: 'before', result: 'reconnected', expected: null },
  { read: 'Sync', timing: 'after', result: 'active', expected: 'replacement' },
  { read: 'Snapshot replacement', timing: 'during', result: 'current', expected: 'started' },
  { read: 'Snapshot replacement', timing: 'before', result: 'current', expected: null },
  { read: 'Snapshot replacement', timing: 'before', result: 'stale', expected: 'started' },
])('reconciles a collapsed issue receipt arriving $timing $read ($result)', async ({ read, timing, result, expected }) => {
  const receipt = Promise.withResolvers<Response>(), pending = Promise.withResolvers<Response>();
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const more = { ...row, key: '11', title: 'Additional issue' };
  const replacement = { ...row, run: { runId: 'replacement', relation: 'parent' } };
  const showToast = vi.fn();
  const starts: string[] = [];
  let generation = 1, reading = false, first = true;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0], generation }] });
    if (url.includes('/issues?')) {
      if (url.endsWith('cursor=stale')) return Response.json({ freshness: 'stale', items: [row], nextCursor: null });
      const n = Number(new URL(url, location.href).searchParams.get('cursor') ?? 1);
      if (n === 11 && read === 'Snapshot replacement') return Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 });
      if (n === 11 || (n === 1 && !first)) {
        reading = true;
        return pending.promise;
      }
      first = false;
      return Response.json({
        freshness: 'current', items: [n === 1 ? row : { ...row, key: String(n), title: `Issue ${n}` }],
        nextCursor: read === 'Sync' ? null : String(n + 1),
      });
    }
    if (url.endsWith('/issues/42')) return Response.json({
      issue: !reading ? row : result === 'active' ? replacement : timing === 'during'
        ? { ...row, run: { runId: 'started', relation: 'parent' } } : row,
      description: { format: 'text', content: 'Discussion' }, comments: { items: [], nextCursor: null },
    });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/sync')) return Response.json({ operationId: 'sync' }, { status: 202 });
    if (url.endsWith('/operations/sync')) return Response.json({ state: 'completed', problemCode: null });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return starts.length === 1 ? receipt.promise : Response.json({ runId: 'next', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ showToast }) });
  const title = page.getByRole('button', { name: row.title });
  const start = page.getByRole('button', { name: 'Start run', exact: true });
  const link = page.getByRole('link', { name: 'Run in flight' });
  async function confirm() {
    receipt.resolve(Response.json({ runId: 'started', state: 'planning' }, { status: 202 }));
    await expect.poll(() => showToast.mock.calls.length).toBe(1);
    if (timing !== 'after') await expect.element(link).toHaveAttribute('href', '/runs/started');
  }
  await title.click();
  await start.click();
  await expect.poll(() => starts.length).toBe(1);
  await title.click();
  if (timing === 'before') await confirm();
  if (result === 'reconnected') generation++;
  await page.getByRole('button', { name: read === 'Sync' ? 'Sync' : 'Load more', exact: true }).click();
  await expect.poll(() => reading).toBe(true);
  if (timing === 'during') await confirm();
  const updated = result === 'active' ? replacement : row;
  pending.resolve(Response.json(read === 'Snapshot replacement' && result === 'stale' ? {
    freshness: 'current', items: [more], nextCursor: 'stale',
  } : {
    freshness: result === 'stale' || result === 'reconnected' ? 'stale' : 'current',
    items: result === 'append' ? [more] : [updated, more], nextCursor: null,
  }));
  await expect.element(page.getByRole('button', { name: more.title })).toBeVisible();
  if (timing === 'after') await confirm();
  expect(link.query()?.getAttribute('href') ?? null).toBe(expected && `/runs/${expected}`);
  await title.click();
  await expect.element(page.getByText('Discussion', { exact: true })).toBeVisible();
  if (expected) {
    await expect.element(page.getByRole('link', { name: 'Open run' })).toHaveAttribute('href', `/runs/${expected}`);
    expect(start.query()).toBeNull();
    expect(starts).toHaveLength(1);
  } else {
    await start.click();
    await expect.element(link).toHaveAttribute('href', '/runs/next');
    expect(JSON.parse(starts[1]!)).toMatchObject({ workItemKey: row.key, expectedConnectionGeneration: generation });
  }
});

it('keeps the exact start while access is rechecked during its reply and a later retry', async () => {
  const session = reactiveComposerState({ version: 0 });
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const receipt = Promise.withResolvers<Response>(), csrf = Promise.withResolvers<Response>();
  const recheck = Promise.withResolvers<Response>();
  const starts: string[] = [];
  let reads = 0, tokens = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return ++reads === 2 ? recheck.promise : Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [row], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: row, description: { format: 'text', content: 'Discussion' }, comments: { items: [], nextCursor: null },
    });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return ++tokens === 2 ? csrf.promise : Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return starts.length === 1 ? receipt.promise : starts.length === 2
        ? Response.json({ code: 'CSRF_INVALID' }, { status: 403 })
        : Response.json({ runId: 'confirmed', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({
    get accessVersion() { return session.version; },
  }) });
  const title = page.getByRole('button', { name: row.title });
  const retry = page.getByRole('button', { name: 'Retry start', exact: true });
  const hint = page.getByText(/Switch every worktree away from the artifact branch/);
  await title.click();
  await page.getByRole('button', { name: 'Configure run' }).click();
  await page.getByLabelText('Planner model').selectOptions('claude-sonnet-4');
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  session.version++;
  await expect.poll(() => reads).toBe(2);
  receipt.resolve(Response.json({ code: 'LOCAL_GIT_CHECKED_OUT' }, { status: 409, headers: { 'X-Effect-State': 'uncertain' } }));
  recheck.resolve(Response.json({ items: connections }));
  await title.click();
  await expect.element(hint).toBeVisible();
  await retry.click();
  await expect.poll(() => tokens).toBe(2);
  session.version++;
  await expect.poll(() => reads).toBe(3);
  csrf.resolve(Response.json({ csrfToken: 'ok' }));
  await title.click();
  await expect.element(retry).toBeEnabled();
  expect(starts).toHaveLength(1);
  await retry.click();
  await expect.poll(() => starts.length).toBe(2);
  await expect.element(hint).toBeVisible();
  await retry.click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/confirmed');
  expect(JSON.parse(starts[0]!)).toMatchObject({ workItemKey: '42', planner: { model: 'claude-sonnet-4' } });
  expect(starts).toEqual([starts[0], starts[0], starts[0]]);
});

it('requires a new runtime choice after reopening an issue whose Reload options lost verification', async () => {
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  let offers = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [row], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: row, description: { format: 'text', content: 'Discussion' }, comments: { items: [], nextCursor: null },
    });
    if (url.includes('/run-options')) return ++offers === 2
      ? Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 503 }) : Response.json(runOptions);
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  const title = page.getByRole('button', { name: row.title });
  const start = page.getByRole('button', { name: 'Start run', exact: true });
  await title.click();
  await expect.element(start).toBeEnabled();
  await page.getByRole('button', { name: 'Reload options' }).click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/could not be verified/);
  await title.click();
  await title.click();
  await expect.element(page.getByText('Discussion', { exact: true })).toBeVisible();
  expect(start.query()).toBeNull();
  await page.getByRole('button', { name: 'Check repository access' }).click();
  await expect.element(start).toBeDisabled();
  await expect.element(page.getByRole('radio', { name: 'GitHub-managed (@copilot)' })).not.toBeChecked();
});

it.each(['connection store', 'shell access'])('ignores the receipt of a dispatched start after its %s retires', async (retired) => {
  const session = reactiveComposerState<Pick<ConnectionItemDto, 'access'>>({ access: 'checked' });
  const drafts = createDrafts();
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const accepted = Response.json({ runId: 'retired-run', state: 'planning' }, { status: 202 });
  const receipt = Promise.withResolvers<Response>();
  const refreshSummary = vi.fn();
  let posts = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [row], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: row, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null },
    });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/runs') && init?.method === 'POST') { posts++; return receipt.promise; }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({
    drafts, refreshSummary,
    get connections() {
      return [{ ...connections[0]!, access: session.access }];
    },
  }) });
  await page.getByRole('button', { name: row.title }).click();
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect.poll(() => posts).toBe(1);
  if (retired === 'connection store') drafts.retireConnection('c1');
  else session.access = 'unchecked';
  receipt.resolve(accepted);
  await expect.element(page.getByRole('button', { name: 'Starting run...' })).not.toBeInTheDocument();
  expect(accepted.bodyUsed).toBe(true);
  expect(page.getByRole('link', { name: 'Run in flight' }).query()).toBeNull();
  expect(target.textContent).not.toMatch(/Open started run|Retry start/);
  expect(refreshSummary).not.toHaveBeenCalled();
});

it('keeps an unanswered start retryable after Sync already shows its run', async () => {
  const receipt = Promise.withResolvers<Response>();
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const started = { ...row, run: { runId: 'started', relation: 'parent' } };
  const starts: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [starts.length ? started : row], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: starts.length ? started : row, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null },
    });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/sync')) return Response.json({ operationId: 'sync' }, { status: 202 });
    if (url.endsWith('/operations/sync')) return Response.json({ state: 'completed', problemCode: null });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return starts.length === 1 ? receipt.promise : Response.json({ runId: 'started', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  const title = page.getByRole('button', { name: row.title });
  await title.click();
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(page.getByRole('link', { name: 'Run in flight' })).toHaveAttribute('href', '/runs/started');
  await title.click();
  await expect.element(page.getByRole('button', { name: 'Starting run...' })).toBeDisabled();
  receipt.resolve(new Response(null, { status: 500 }));
  await page.getByRole('button', { name: 'Retry start', exact: true }).click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/started');
  expect(starts).toEqual([starts[0], starts[0]]);
});

it.each([
  { timing: 'before Load more', expected: null },
  { timing: 'while the later page loads', expected: 'started' },
])('reconciles a receipt arriving $timing for an issue beyond the refreshed pages', async ({ timing, expected }) => {
  const receipt = Promise.withResolvers<Response>(), laterPage = Promise.withResolvers<Response>();
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const showToast = vi.fn();
  let laterReads = 0, refreshes = 0, starts = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) {
      const n = Number(new URL(url, location.href).searchParams.get('cursor') ?? 1);
      if (n === 1) refreshes++;
      if (n < 11) return Response.json({
        freshness: 'current', items: [{ ...row, key: String(n), title: `Issue ${n}` }], nextCursor: String(n + 1),
      });
      return ++laterReads === 1 ? Response.json({ freshness: 'current', items: [row], nextCursor: null }) : laterPage.promise;
    }
    if (url.endsWith('/issues/42')) return Response.json({
      issue: row, description: { format: 'text', content: 'Discussion' }, comments: { items: [], nextCursor: null },
    });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/sync')) return Response.json({ operationId: 'sync' }, { status: 202 });
    if (url.endsWith('/operations/sync')) return Response.json({ state: 'completed', problemCode: null });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      return ++starts === 1 ? receipt.promise : Response.json({ runId: 'next', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ showToast }) });
  const title = page.getByRole('button', { name: row.title });
  const start = page.getByRole('button', { name: 'Start run', exact: true });
  const link = page.getByRole('link', { name: 'Run in flight' });
  const loadMore = page.getByRole('button', { name: 'Load more', exact: true });
  async function confirm() {
    receipt.resolve(Response.json({ runId: 'started', state: 'planning' }, { status: 202 }));
    await expect.poll(() => showToast.mock.calls.length).toBe(1);
  }
  await loadMore.click();
  await title.click();
  await start.click();
  await expect.poll(() => starts).toBe(1);
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.poll(() => refreshes).toBe(2);
  await expect.element(title).not.toBeInTheDocument();
  if (timing === 'before Load more') await confirm();
  await loadMore.click();
  await expect.poll(() => laterReads).toBe(2);
  if (timing === 'while the later page loads') await confirm();
  laterPage.resolve(Response.json({ freshness: 'current', items: [row], nextCursor: null }));
  await expect.element(title).toBeVisible();
  expect(link.query()?.getAttribute('href') ?? null).toBe(expected && `/runs/${expected}`);
  await title.click();
  await expect.element(page.getByText('Discussion', { exact: true })).toBeVisible();
  if (!expected) await start.click();
  await expect.element(link).toHaveAttribute('href', `/runs/${expected ?? 'next'}`);
  expect(starts).toBe(expected ? 1 : 2);
});

it.each([
  ['default', 'enabled'], ['custom', 'enabled'], ['custom', 'disabled'], ['custom', 'failed'], ['custom', 'expired'],
] as const)('does not dispatch a %s publication start without issue eligibility when options are %s', async (kind, offer) => {
  const issue = { ...sampleIssue, run: undefined, launch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' } };
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') writes.push(url);
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issues')) return Response.json({ issue, description: { format: 'text', content: '' } }, { status: 201 });
    if (url.includes('/run-options')) {
      if (!writes.length || offer === 'enabled') return Response.json(runOptions);
      if (offer === 'failed') return new Response(null, { status: 503 });
      if (offer === 'expired') return Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 503 });
      const off = { available: false, reasonCode: 'RUNS_DISABLED' };
      return Response.json({ ...deniedOffer, start: off, workModes: { github_managed: off, factory_managed: off } });
    }
    if (url.endsWith('/runs')) return Response.json({ runId: 'unexpected', state: 'planning' }, { status: 202 });
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  const create = page.getByRole('button', { name: 'New work item' });
  await create.click();
  await page.getByLabelText('Title').fill(issue.title);
  if (kind === 'custom') {
    await page.getByRole('button', { name: 'Create work item and start custom agentic run' }).click();
    await page.getByRole('button', { name: 'Create work item and start run', exact: true }).click();
  } else await page.getByRole('button', { name: 'Create work item and start agentic run' }).click();
  await expect.element(create).toBeEnabled();
  expect(writes).toEqual(['/api/connections/c1/issues']);
  const reason = offer === 'disabled' ? /Team runs are turned off/ : offer === 'expired' ? /access could not be verified/ : /Sync issues/;
  await expect.element(page.getByRole('alert')).toMatchTextContent(reason);
  if (offer === 'disabled') await expect.element(page.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/settings#runtimes');
  expect(target.textContent).not.toMatch(/Start run|Retry starting run/);
});

it('shows the Team runs refusal after publication and reveal when the issue omits run', async () => {
  const issue = { ...sampleIssue, run: undefined, launch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' } };
  const off = { available: false, reasonCode: 'RUNS_DISABLED' };
  const writes: string[] = [];
  let enabled = false;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') writes.push(url);
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issues')) return Response.json({ issue, description: { format: 'text', content: '' } }, { status: 201 });
    if (url.includes('/run-options') && !enabled) return Response.json({
      ...runOptions, start: off, copilotAccountId: null, defaults: null, models: { availability: off, items: [] },
      workModes: { github_managed: off, factory_managed: off },
    });
    if (url.endsWith('/run-options?refresh=1')) return Response.json(runOptions);
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  const create = page.getByRole('button', { name: 'New work item' });
  await create.click();
  await page.getByLabelText('Title').fill(issue.title);
  await page.getByRole('button', { name: 'Create work item and start agentic run' }).click();
  await expect.element(create).toBeEnabled();
  const settings = page.getByRole('link', { name: 'Open settings' });
  await vi.waitFor(() => expect(target.textContent).toContain('Team runs are turned off'));
  await expect.element(settings).toHaveAttribute('href', '/settings#runtimes');
  await page.getByRole('button', { name: issue.title }).click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Team runs are turned off/);
  await page.getByRole('button', { name: 'Show work item #42' }).click();
  await expect.element(settings).toBeVisible();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Team runs are turned off/);
  const retry = page.getByRole('button', { name: 'Retry loading options' });
  await retry.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Team runs are turned off/);
  await expect.element(settings).toBeVisible();
  enabled = true;
  await retry.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/sync/i);
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).not.toBeInTheDocument();
  expect(writes).toEqual(['/api/connections/c1/issues']);
});

it.each([
  { missing: 'model list', offer: {
    defaults: null, models: { availability: { available: false, reasonCode: 'MODELS_UNAVAILABLE' }, items: [] },
  }, reason: /Copilot models couldn't be loaded/ },
  { missing: 'default', offer: { defaults: null, models: { ...runOptions.models, items: [] } },
    reason: /configured Copilot model is not available/ },
  { missing: 'planner', offer: { models: { ...runOptions.models, items: runOptions.models.items.slice(1) } },
    reason: /configured Copilot model is not available/ },
  { missing: 'runtime', offer: { defaults: { ...runOptions.defaults, workMode: 'factory_managed' } },
    reason: /hasn't enabled this work mode/ },
  { missing: 'account', offer: { copilotAccountId: null }, reason: /Link a Copilot account/ },
])('keeps publication separate from a missing $missing in the default offer', async ({ offer, reason }) => {
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') writes.push(url);
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issues')) return Response.json({
      issue: { ...sampleIssue, run: null, launch: { available: true } }, description: { format: 'text', content: '' },
    }, { status: 201 });
    if (url.endsWith('/run-options')) return Response.json({ ...runOptions, ...offer });
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  const create = page.getByRole('button', { name: 'New work item' });
  await create.click();
  await page.getByLabelText('Title').fill(sampleIssue.title);
  await page.getByRole('button', { name: 'Create work item and start agentic run' }).click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(reason);
  await expect.element(create).toBeEnabled();
  await expect.element(page.getByRole('button', { name: 'Retry loading options' })).toBeVisible();
  expect(writes).toEqual(['/api/connections/c1/issues']);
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
  await expect.element(page.getByRole('alert')).toMatchTextContent(/#92 was created.*start is unconfirmed.*same request/i);
  expect(createAttempts).toBe(2);
  expect(startAttempts).toBe(1);
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await vi.waitFor(() => expect(startAttempts).toBe(2));
  expect(createAttempts).toBe(2);
  expect(startBodies[1]).toEqual(startBodies[0]);
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-92');
});

it.each(['initial start', 'retry', 'owner change', 'connection store', 'shell access'])('does not dispatch a retired %s after the CSRF read', async (phase) => {
  const session = reactiveComposerState({ owner: createDrafts() });
  let verified = true;
  const context = shellContext({
    scope: 'r1',
    get drafts() { return session.owner; },
    get connections() {
      return verified ? [{ ...connections[0]!, provider: 'github', state: 'connected', access: 'checked', generation: 1 } as const] : null;
    },
  });
  const csrf = Promise.withResolvers<Response>();
  const retry = phase === 'retry';
  let generation = 1, csrfReads = 0, posts = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0], generation }] });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.endsWith('/csrf')) return ++csrfReads === (retry ? 3 : 2) ? csrf.promise : Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issues') && init?.method === 'POST') return Response.json({
      issue: { ...sampleIssue, run: null, launch: { available: true } }, description: { format: 'text', content: '' },
    }, { status: 201 });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      posts++;
      throw new TypeError('Failed to fetch');
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  const create = page.getByRole('button', { name: 'New work item' });
  await create.click();
  await page.getByLabelText('Title').fill(sampleIssue.title);
  await page.getByRole('button', { name: 'Create work item and start agentic run' }).click();
  if (retry) await page.getByRole('button', { name: 'Retry starting run' }).click();
  await expect.poll(() => csrfReads).toBe(retry ? 3 : 2);
  if (phase === 'connection store') session.owner.retireConnection('c1');
  else if (phase === 'owner change') session.owner = createDrafts();
  else if (phase === 'shell access') verified = false;
  else generation++;
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(page.getByText('No closed issues match')).toBeVisible();
  csrf.resolve(Response.json({ csrfToken: 'ok' }));
  await expect.element(create).toBeEnabled();
  expect(posts).toBe(retry ? 1 : 0);
  expect(target.textContent).not.toContain('Retry starting run');
  if (phase !== 'connection store' && phase !== 'shell access') expect(target.textContent).not.toContain('#42');
});

it.each(['options', 'receipt', 'options with a 401'])('retires a published issue when sign-out interrupts the launch %s', async (phase) => {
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
  if (phase === 'options with a 401') pending.resolve(new Response(null, { status: 401 }));
  else {
    signedOut = true;
    await page.getByRole('button', { name: 'Closed', exact: true }).click();
  }
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  if (signedOut) pending.resolve(Response.json(phase === 'options' ? runOptions : { runId: 'run-42', state: 'planning' }));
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

it.each(['connection', 'owner', 'session', 'connection during publication'])('keeps launch recovery private on a change of %s', async (change) => {
  const session = reactiveComposerState({ repo: 'r1', version: 0, owner: createDrafts() });
  const context = shellContext({
    get scope() { return session.repo; },
    get accessVersion() { return session.version; },
    get drafts() { return session.owner; },
  });
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/other' };
  const issue = { ...sampleIssue, key: '93', title: 'Private launch', run: null, launch: { available: true } };
  const publication = Promise.withResolvers<Response>();
  const options = vi.fn(() => Response.json(deniedOffer));
  vi.stubGlobal('fetch', async (url: string) => {
    const generation = change.startsWith('connection') ? 1 + session.version : 1;
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0], generation }, other] });
    if (url.includes('/issues?')) return Response.json({
      freshness: 'current', items: session.version || url.includes('/c2/') ? [sampleIssue] : [], nextCursor: null,
    });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issues')) return publication.promise;
    if (url.endsWith('/run-options?refresh=1')) return new Response(null, { status: 401 });
    if (url.endsWith('/run-options')) return options();
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill(issue.title);
  await page.getByRole('button', { name: 'Create work item and start agentic run' }).click();
  const created = Response.json({ issue, description: { format: 'text', content: '' } }, { status: 201 });
  if (change === 'connection during publication') {
    session.version++;
    await expect.element(page.getByText(sampleIssue.title)).toBeVisible();
    publication.resolve(created);
    await new Promise(requestAnimationFrame);
    expect(options).not.toHaveBeenCalled();
    expect(target.textContent).not.toMatch(/#93|Private launch|needs more permissions/);
    return;
  }
  publication.resolve(created);
  await page.getByRole('button', { name: issue.title }).click();
  const reveal = page.getByRole('button', { name: /show work item #93/i });
  await expect.element(reveal).toBeVisible();
  session.repo = 'r2';
  await expect.element(page.getByText(sampleIssue.title)).toBeVisible();
  expect(target.textContent).not.toMatch(/#93|Private launch|needs more permissions/);
  session.repo = 'r1';
  await expect.element(reveal).toBeVisible();
  if (change === 'session') {
    await reveal.click();
    await page.getByRole('button', { name: 'Retry loading options' }).click();
    await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  } else {
    if (change === 'owner') session.owner = createDrafts();
    session.version++;
    await expect.element(page.getByText(sampleIssue.title)).toBeVisible();
  }
  expect(target.textContent).not.toMatch(/#93|Private launch|needs more permissions/);
});

it('keeps an unconfirmed start receipt retryable without changing its request', async () => {
  const starts: unknown[] = [];
  let optionReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) {
      optionReads++;
      return Response.json(starts.length ? { ...runOptions, defaults: { ...runOptions.defaults, planner: { model: 'claude-sonnet-4' } } } : runOptions);
    }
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
  expect(optionReads).toBe(1);
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-93');
});

it('retries an unconfirmed Classic Git checkpoint without publishing or choosing a different launch', async () => {
  const local = { ...connections[0]!, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=r1' };
  const starts: string[] = [];
  let published = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [local] });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/run-options')) return Response.json({
      ...runOptions, defaults: { ...runOptions.defaults, workMode: 'factory_managed' },
      models: { ...runOptions.models, items: runOptions.models.items.map(model => ({ ...model, workModes: ['factory_managed'] })) },
      workModes: { github_managed: { available: false, reasonCode: 'PLATFORM_UNSUPPORTED' }, factory_managed: { available: true } },
    });
    if (url.endsWith('/issues') && init?.method === 'POST') {
      published++;
      return Response.json({
        issue: { ...sampleIssue, run: null, launch: { available: true } }, description: { format: 'text', content: '' },
      }, { status: 201 });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return starts.length === 1 ? Response.json({ code: 'LOCAL_GIT_CHECKED_OUT' }, {
        status: 409, headers: { 'X-Effect-State': 'uncertain' },
      }) : Response.json({ runId: 'local-run', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill(sampleIssue.title);
  await page.getByRole('button', { name: 'Create work item and start custom agentic run' }).click();
  await page.getByLabelText('Custom instructions (optional)').fill('Check the cursor.');
  await page.getByRole('button', { name: 'Create work item and start run', exact: true }).click();
  await vi.waitFor(() => expect(target.textContent).toMatch(/unconfirmed.*switch.*artifact branch/i));
  expect(target.textContent).not.toMatch(/did not start|merge in Git|No run/i);
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/local-run');
  expect(published).toBe(1);
  expect(starts).toHaveLength(2);
  expect(starts[1]).toBe(starts[0]);
  expect(JSON.parse(starts[0]!)).toMatchObject({ workMode: 'factory_managed', customInstructions: 'Check the cursor.' });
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
  const optionReads: string[] = [];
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
    if (url.includes('/run-options')) {
      optionReads.push(url);
      return Response.json(runOptionsMode === 'unavailable' ? deniedOffer : runOptions);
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

  // Expand launchable issue and start a run via RunLaunch
  await page.getByRole('button', { name: 'Launchable issue' }).click();
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toBeVisible();
  expect(refreshSummary).toHaveBeenCalled();

  // Publish to the second repository, then recover a blocked default launch on the next issue.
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
  await expect.element(page.getByText(/The GitHub App needs more permissions/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Retry starting run' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'New work item' })).toBeEnabled();
  expect(createdCount).toBe(3);

  runOptionsMode = 'ok';
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  const github = page.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
  await expect.element(github).not.toBeChecked();
  const start = page.getByRole('button', { name: 'Start run', exact: true });
  await expect.element(start).toBeDisabled();
  expect(optionReads.at(-1)).toMatch(/\/run-options\?refresh=1$/);
  expect(createdCount).toBe(3);
  await github.click();
  await start.click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-4');
  expect(createdCount).toBe(4);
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

  // Two unsynced repos + scopeName null fallback + stale AI draft CSRF & error after minimizing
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
  // Minimize while /api/auth/csrf is in flight
  await page.getByRole('button', { name: 'Minimize draft', exact: true }).click();
  csrfDeferred.resolve(Response.json({ csrfToken: 'tok' }));
  await csrfDeferred.promise;

  // Now hold /issues/draft, minimize, then reject it
  holdCsrf = false;
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await page.getByRole('button', { name: 'Minimize draft', exact: true }).click();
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

  // Keep partial results and offer a retry after an HTTP 500.
  loadMoreFail = true;
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  const retry = page.getByRole('button', { name: 'Load more', exact: true });
  await retry.click();
  await expect.element(page.getByText('Could not load more issues. Try Load more again.')).toBeVisible();
  await expect.element(retry).toBeEnabled();
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
});

function issueCollision() {
  const first: ControlRoomRunDto = {
    runId: 'run-local-2', connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api',
    workItemKey: '42', title: sampleIssue.title, issueUrl: sampleIssue.url,
    state: 'working', workMode: 'github_managed', stage: 'build',
    attention: null, pendingItems: [], pull: null, pieces: [], liveSessions: 1,
    plannerModel: 'claude-sonnet-5', usage: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
    hasFailedChecks: false, usedAllReviewRounds: false, planRevisions: 1,
    createdAt: '2026-12-10T10:00:00.000Z', updatedAt: '2026-12-10T10:05:00.000Z',
    ownership: { syncMode: 'owned', deviceId: 'dev-a', deviceName: 'Home-PC', epoch: 1 },
  };
  const second: ControlRoomRunDto = {
    ...first, runId: 'run-remote-1',
    ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
  };
  const runs = [first, second];
  const repositories = [{ id: 'r1', connectionId: 'c1', name: first.repoName, provider: 'github' }];
  const preview = {
    runId: second.runId, state: 'working', workMode: 'github_managed', ownerDeviceName: 'Work-Laptop',
    epoch: 2, snapshotBlobSha: 'd'.repeat(40), lastSnapshotAt: '2026-12-10T11:30:00.000Z',
    liveDeviceWarning: false, provenanceVerified: true, provenanceReason: null,
    models: { planner: 'claude-sonnet-5', implementer: 'gpt-5', reviewer: 'claude-sonnet-5', merger: 'gpt-5' },
    customInstructions: null, pendingFeedback: null, pieceRetryGuidance: [], conflictGuidance: null,
  };
  const writes: string[] = [];
  const csrf = vi.fn(async () => Response.json({ csrfToken: 'fixture' }));
  const issueData = {
    freshness: 'current', fetchedAt: '2026-12-10T10:00:00.000Z', items: [sampleIssue], nextCursor: null,
  };
  const runData = { runs, repositories, unchecked: [] };
  const issues = vi.fn(async () => Response.json(issueData));
  const overview = vi.fn(async () => Response.json(runData));
  const submit = vi.fn(async (remote: boolean) => remote
    ? Response.json({ run: { runId: second.runId, state: 'stopping' } })
    : Response.json({ operationId: 'op-1' }, { status: 202 }));
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (path === '/api/connections' || path === '/api/access-checks') return Response.json({ items: [
      ...connections, { ...connections[0], id: 'c2', repoId: 'r2', name: 'contoso/site' },
    ] });
    if (path === '/api/auth/csrf') return csrf();
    if (path === '/api/copilot/accounts/acc-1/catalog') return Response.json({ credits: null });
    if (path === '/api/copilot/accounts') return Response.json({
      defaultAccountId: 'acc-1', items: [{ id: 'acc-1', state: 'connected' }],
    });
    if (path.includes('/c2/issues?')) return Response.json({ freshness: 'syncing', items: null });
    if (path.includes('/issues?')) return issues();
    if (path.startsWith('/api/runs?')) return overview();
    if (path.endsWith('/takeover-preview')) return Response.json(preview);
    if (init?.method === 'POST') {
      writes.push(`${init.method} ${path}`);
      const remote = path.endsWith('/takeover');
      if (remote && JSON.parse(String(init.body)).intent !== 'stop') return new Response(null, { status: 400 });
      return submit(remote);
    }
    return new Response(null, { status: 404 });
  });
  return { first, second, runs, repositories, preview, writes, csrf, issues, overview, issueData, runData, submit };
}

it('displays a duplicate-run collision banner offering Stop local run and Stop remote run', async () => {
  const ask = vi.fn<(request: ConfirmRequest) => Promise<boolean>>().mockResolvedValue(true);
  const { writes, issues, submit } = issueCollision();
  const unavailable = () => Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: 503 });

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ confirm: ask }) });
  await expect.element(page.getByRole('button', { name: 'Stop local run' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Stop remote run' })).toBeVisible();

  for (const [action, selected, untouched] of [
    ['Stop remote run', 'Work-Laptop', 'Home-PC'],
    ['Stop local run', 'Home-PC', 'Work-Laptop'],
  ] as const) {
    ask.mockResolvedValueOnce(false);
    await page.getByRole('button', { name: action }).click();
    expect(writes).toEqual([]);
    const prompt = ask.mock.lastCall?.[0];
    expect(prompt).toMatchObject({ tone: 'danger', confirmLabel: action });
    expect(prompt?.message).toContain('contoso/catalog-api #42');
    expect(prompt?.message).toContain(selected);
    expect(prompt?.detail).toContain(untouched);
  }
  submit.mockResolvedValueOnce(unavailable());
  await page.getByRole('button', { name: 'Stop remote run' }).click();
  await expect.element(page.getByText('Unavailable · reason not recognized', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop remote run' }).click();
  await expect.element(page.getByText('Stopping remote run.')).toBeVisible();
  expect(writes).toEqual(Array(2).fill('POST /api/runs/run-remote-1/takeover'));
  await expect.poll(() => issues.mock.calls.length).toBeGreaterThanOrEqual(2);

  const loadsBeforeLocalStop = issues.mock.calls.length;
  submit.mockResolvedValueOnce(unavailable());
  await page.getByRole('button', { name: 'Stop local run' }).click();
  await expect.element(page.getByText('Unavailable · reason not recognized', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop local run' }).click();
  await expect.element(page.getByText('Stopping local run.')).toBeVisible();
  expect(writes.slice(2)).toEqual(Array(2).fill('POST /api/runs/run-local-2/stop'));
  await expect.poll(() => issues.mock.calls.length).toBeGreaterThan(loadsBeforeLocalStop);
});

it('distinguishes long duplicate attempts even when their shortened prefixes would be identical', async () => {
  const { first, second, writes } = issueCollision();
  const shared = 'same-attempt-prefix-'.repeat(2);
  first.runId = `${shared}one`;
  second.runId = `${shared}two-longer-attempt`;
  const ask = vi.fn<(request: ConfirmRequest) => Promise<boolean>>().mockResolvedValue(false);
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ confirm: ask }) });
  await page.getByRole('button', { name: 'Stop local run', exact: true }).click();
  expect(ask.mock.calls[0]?.[0].message).toMatch(/….*one.*Home-PC/);
  expect(ask.mock.calls[0]?.[0].detail).toMatch(/….*two.*….*Work-Laptop/);
  expect(writes).toEqual([]);
});

it('stop only the reviewed duplicate', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { first, writes, csrf } = issueCollision();
  first.runId = 'run-remote-0';
  first.ownership = { syncMode: 'mirrored', deviceId: 'dev-a', deviceName: null, epoch: 3 };
  const pending = Promise.withResolvers<boolean>();
  const ask = vi.fn<(request: ConfirmRequest) => Promise<boolean>>()
    .mockResolvedValueOnce(false).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(true);
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ confirm: ask }) });
  const stop = page.getByRole('button', { name: 'Stop remote run 2' });
  await expect.element(page.getByRole('link', { name: 'run-remote-1' })).toBeVisible();
  expect(page.getByRole('button', { name: 'Stop local run' }).query()).toBeNull();
  await page.getByRole('button', { name: 'Stop remote run 1' }).click();
  expect(ask.mock.lastCall?.[0].message).toContain('run-remote-0');
  expect(ask.mock.lastCall?.[0].detail).toContain('Work-Laptop');
  await stop.click();
  first.runId = 'run-remote-0b';
  await vi.advanceTimersByTimeAsync(4_000);
  await expect.element(page.getByRole('link', { name: 'run-remote-0b' })).toBeVisible();
  pending.resolve(true);
  await expect.element(page.getByText(/Review both attempts/)).toBeVisible();
  expect(csrf).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  await stop.click();
  await expect.element(page.getByText('Stopping remote run.')).toBeVisible();
  expect(ask.mock.lastCall?.[0].message).toContain('Work-Laptop');
  expect(ask.mock.lastCall?.[0].detail).toContain('run-remote-0b');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain('run-remote-1');
  expect(writes[0]).toBe('POST /api/runs/run-remote-1/takeover');
});

it.each(['issues', 'overview'])('requires a successful %s read after access changes to review an issue duplicate', async (source) => {
  const { issues, overview, issueData, runData, writes, csrf } = issueCollision();
  const access = new SvelteMap([['version', 0]]);
  const context = shellContext({ confirm: async () => true });
  Object.defineProperty([...context.values()][0], 'accessVersion', { get: () => access.get('version') });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  const stop = page.getByRole('button', { name: 'Stop local run' });
  await expect.element(stop).toBeEnabled();

  const refresh = Promise.withResolvers<Response>();
  const read = source === 'issues' ? issues : overview;
  read.mockReturnValueOnce(refresh.promise);
  access.set('version', 1);
  await expect.poll(() => read.mock.calls.length).toBe(2);
  if (stop.query()) await stop.click();
  await new Promise(requestAnimationFrame);
  expect(writes).toEqual([]);
  expect(csrf).not.toHaveBeenCalled();
  await expect.element(stop).not.toBeInTheDocument();

  refresh.resolve(Response.json(source === 'issues' ? issueData : runData));
  await stop.click();
  await expect.poll(() => writes).toEqual(['POST /api/runs/run-local-2/stop']);
});

it.each([
  ['Stop local run', 'remote epoch'],
  ['Stop remote run', 'local ID'],
  ['Stop remote run 2', 'first mirror ownership'],
  ['Stop remote run 2', 'selected ID'],
  ['Stop remote run', 'connection retirement'],
] as const)('rechecks %s after CSRF: %s', async (action, change) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { first, second, writes, csrf } = issueCollision();
  if (action === 'Stop remote run 2') first.ownership!.syncMode = 'mirrored';
  const token = Promise.withResolvers<Response>();
  csrf.mockReturnValueOnce(token.promise);
  const drafts = createDrafts();
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ drafts, confirm: async () => true }) });
  await page.getByRole('button', { name: action }).click();
  await expect.poll(() => csrf.mock.calls.length).toBe(1);
  if (change === 'remote epoch') second.ownership!.epoch++;
  if (change === 'local ID') first.runId = 'run-new-local';
  if (change === 'first mirror ownership') first.ownership!.syncMode = 'owned';
  if (change === 'selected ID') second.runId = 'run-remote-2';
  if (change === 'connection retirement') drafts.retireConnection('c1');
  first.title = 'Refreshed pair';
  await vi.advanceTimersByTimeAsync(4_000);
  await expect.element(page.getByText(/Refreshed pair/)).toBeVisible();
  token.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(page.getByRole('button', { name: /Stop remote run/ }).last()).toBeEnabled();
  expect(writes).toEqual([]);
  await expect.element(page.getByText(/Review both attempts/)).toBeVisible();
});

it.each(['id', 'epoch'] as const)('declines a remote preview with a different %s than the reviewed issue attempt', async (field) => {
  const { preview, writes, csrf } = issueCollision();
  if (field === 'epoch') preview.epoch++;
  else preview.runId = 'another-run';
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ confirm: async () => true }) });
  const stop = page.getByRole('button', { name: 'Stop remote run' });
  await stop.click();
  await expect.element(stop).toBeEnabled();
  expect(writes).toEqual([]);
  expect(csrf).not.toHaveBeenCalled();
  await expect.element(page.getByText(/Review both attempts/)).toBeVisible();
});

it.each(['sign-out', 'remount', 'lost repository', 'ambiguous pair'] as const)(
  'expires the duplicate issue prompt on %s', async (change) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { issues, writes, csrf, repositories, runs, second } = issueCollision();
    const answer = Promise.withResolvers<boolean>();
    const context = shellContext({ confirm: () => answer.promise });
    instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
    const stop = page.getByRole('button', { name: 'Stop local run' });
    await stop.click();
    if (change === 'remount') {
      await unmount(instance);
      instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
      await expect.element(stop).toBeEnabled();
    } else {
      if (change === 'sign-out') issues.mockResolvedValueOnce(new Response(null, { status: 401 }));
      if (change === 'lost repository') repositories.length = 0;
      if (change === 'ambiguous pair') runs.push({ ...second, runId: 'run-remote-3' });
      await vi.advanceTimersByTimeAsync(4_000);
      await expect.element(stop).not.toBeInTheDocument();
      if (change === 'ambiguous pair') {
        runs.pop();
        await vi.advanceTimersByTimeAsync(4_000);
        await expect.element(stop).toBeEnabled();
      }
    }
    answer.resolve(true);
    await new Promise(requestAnimationFrame);
    expect(csrf).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  },
);

it('hides duplicate actions if the overview loses the session before the issue list does', async () => {
  const { writes, overview } = issueCollision();
  overview.mockResolvedValueOnce(new Response(null, { status: 401 }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  expect(target.textContent).not.toContain('Stop remote run');
  expect(writes).toEqual([]);
});

it('keeps the duplicate stop result unconfirmed when transport fails and never resends on its own', async () => {
  const { writes, submit } = issueCollision();
  submit.mockRejectedValueOnce(new TypeError('Disconnected'));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ confirm: async () => true }) });
  await page.getByRole('button', { name: 'Stop local run' }).click();
  await expect.element(page.getByText(/request wasn't confirmed/)).toBeVisible();
  expect(writes).toEqual(['POST /api/runs/run-local-2/stop']);
});

it('retires issue collision controls on a signed-out CSRF read', async () => {
  const { writes, csrf } = issueCollision();
  csrf.mockResolvedValueOnce(new Response(null, { status: 401 }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ confirm: async () => true }) });
  await page.getByRole('button', { name: 'Stop remote run' }).click();
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  expect(writes).toEqual([]);
});

it('does not send a hosted remote stop for a Classic Git retirement', async () => {
  const { preview, writes, csrf } = issueCollision();
  Object.assign(preview, { local: {
    artifactHead: 'a'.repeat(40), issueKey: '42', targetRef: 'refs/heads/main', targetSha: 'b'.repeat(40),
    runRef: 'refs/heads/run', runSha: null, planRevision: null, pendingEffects: 0,
  } });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ confirm: async () => true }) });
  await page.getByRole('button', { name: 'Stop remote run' }).click();
  await expect.element(page.getByText(/Recover or retire run/)).toBeVisible();
  expect(writes).toEqual([]);
  expect(csrf).not.toHaveBeenCalled();
});

it('distinguishes long mirrored attempts and restores focus from the issue stop dialog', async () => {
  const previous = location.href;
  history.replaceState(null, '', '/issues');
  const { first, second, preview, runs, submit, writes } = issueCollision();
  first.ownership = { syncMode: 'mirrored', deviceId: 'dev-a', deviceName: null, epoch: 1 };
  second.ownership!.deviceName = null;
  first.runId = `${'equal-'.repeat(10)}A-${'x'.repeat(40)}`;
  second.runId = preview.runId = `${'equal-'.repeat(10)}B-${'x'.repeat(40)}`;
  submit.mockImplementationOnce(async () => {
    runs.length = 0;
    return Response.json({ run: { runId: second.runId, state: 'stopping' } });
  });
  try {
    instance = mount(AppShell, { target });
    const firstStop = page.getByRole('button', { name: 'Stop remote run 1' });
    const secondStop = page.getByRole('button', { name: 'Stop remote run 2' });
    await firstStop.click();
    const dialog = page.getByRole('dialog', { name: 'Stop remote run?' });
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    await expect.element(cancel).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(firstStop).toHaveFocus();
    await secondStop.click();
    await cancel.click();
    await expect.element(secondStop).toHaveFocus();
    expect(writes).toEqual([]);

    const competing = firstStop.element() as HTMLButtonElement;
    await secondStop.click();
    competing.click();
    await expect.element(dialog).toMatchTextContent(/attempt .*?-B-.*No stop.*attempt .*?-A-/);
    expect(dialog.element().textContent).not.toContain(second.runId);
    for (const [width, height, zoom] of [[1080, 720, 1], [1440, 900, 1], [616, 720, 1], [390, 844, 1], [320, 640, 1], [1080, 720, 2]] as const) {
      await page.viewport(width, height);
      target.style.zoom = String(zoom);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
      expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth);
    }
    target.style.zoom = '';
    await dialog.getByRole('button', { name: 'Stop remote run' }).click();
    await expect.element(secondStop).not.toBeInTheDocument();
    expect(writes).toEqual([`POST /api/runs/${second.runId}/takeover`]);
    await expect.element(page.getByLabelText('Search issues')).toHaveFocus();
  } finally {
    history.replaceState(null, '', previous);
    await page.viewport(1280, 720);
  }
});

it.each([
  ['a checkpoint conflict after commit', () => Response.json({ code: 'RUN_STATE_CHANGED' }, {
    status: 409, headers: { 'X-Effect-State': 'uncertain' },
  })],
  ['a timeout', () => Response.json({ code: 'TIMEOUT' }, { status: 408 })],
  ['a response with no readable refusal code', () => new Response(null, { status: 409 })],
  ['rate limiting', () => Response.json({ code: 'RATE_LIMITED' }, { status: 429 })],
  ['a receipt that is not planning', () => Response.json({ runId: 'run-3', state: 'queued' }, { status: 202 })],
  ['a receipt without a run ID', () => Response.json({ state: 'planning' }, { status: 202 })],
])('retries a start from an issue with the same request after %s', async (_outcome, unconfirmed) => {
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const starts: string[] = [];
  const showToast = vi.fn();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [row], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: row, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null },
    });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return starts.length === 1 ? unconfirmed() : Response.json({ runId: 'run-3', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ showToast }) });
  await page.getByRole('button', { name: row.title }).click();
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect.element(page.getByText(/Start wasn't confirmed\. Retrying uses the same request\./)).toBeVisible();
  expect(page.getByRole('button', { name: 'Start run', exact: true }).query()).toBeNull();
  expect(showToast).not.toHaveBeenCalled();
  await page.getByRole('button', { name: 'Retry start' }).click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-3');
  expect(starts).toHaveLength(2);
  expect(starts[1]).toBe(starts[0]);
});

it('traces a start from an issue and its POST as one action, and its toast opens the exact run', async () => {
  const row = { ...sampleIssue, title: 'Secret internal title should not leak', run: null, launch: { available: true } };
  const records: BrowserIngestRecord[] = [];
  let traceparent: string | null = null;
  const showToast = vi.fn(), navigate = vi.fn();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') return Response.json({
      enabled: true, serviceName: 'software-factory-web', serviceVersion: '0.1.0', deploymentEnvironment: 'test',
      samplingRatio: 1, ingestPath: '/api/telemetry/ingest', flushIntervalMs: 60_000,
    });
    if (url === '/api/telemetry/ingest') {
      records.push(...(JSON.parse(String(init?.body)) as { records: BrowserIngestRecord[] }).records);
      return new Response(null, { status: 204 });
    }
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [row], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: row, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null },
    });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      traceparent = new Headers(init.headers).get('traceparent');
      return Response.json({ runId: 'run:42', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  const telemetry = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  await telemetry.ready;
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ showToast, navigate }) });
  await page.getByRole('button', { name: row.title }).click();
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await vi.waitFor(() => expect(showToast).toHaveBeenCalledExactlyOnceWith(`Run started · #42 ${row.title}`, expect.any(Function)));
  showToast.mock.calls[0]![1]();
  expect(navigate).toHaveBeenCalledExactlyOnceWith('/runs/run%3A42');

  await telemetry.flush();
  const traces = records.filter((record) => record.signal === 'trace');
  const action = traces.find(({ name }) => name === 'ui.action.run.launch')!;
  expect(action.attrs).toMatchObject({ 'connection.id': 'c1', 'run.mode': runOptions.defaults.workMode });
  expect(traceparent).toMatch(new RegExp(`^00-${action.traceId}-[0-9a-f]{16}-01$`));
  expect(traces).toContainEqual(expect.objectContaining({
    name: 'ui.http.request', traceId: action.traceId, parentSpanId: action.spanId,
    attrs: expect.objectContaining({ 'http.request.method': 'POST', 'http.route': '/api/connections/:id/runs' }),
  }));
  expect(records.filter((record) => record.signal === 'metric' && record.name === 'ui.actions.count')).toHaveLength(1);
  expect(JSON.stringify(records)).not.toContain(row.title);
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
    '/api/connections/c1/run-options?refresh=1',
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
          retry: false,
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

