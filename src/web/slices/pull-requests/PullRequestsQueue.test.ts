import { readIssueQueue } from '../issues/model.js';
import { fetchScopedPullsSnapshot } from './api.js';
import { mount, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shellContext } from '../../shell/context.js';
import { getBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import IssuesPage from '../issues/IssuesPage.svelte';
import PullRequestsPage from './PullRequestsPage.svelte';
import { connections, sampleIssue, samplePull } from '../issues/work-pages.test-helper.js';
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

it.each(['issues', 'pull-requests'])('shows cached %s while a passive check runs and swaps rows on completion', async queue => {
  const pending = Promise.withResolvers<Response>();
  const posts: string[] = [];
  let changed = false;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push(url);
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0], generation: 3 }] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) return pending.promise;
    if (url.endsWith('/operations/op')) {
      changed = true;
      return Response.json({ state: 'completed', problemCode: null });
    }
    if (url.includes(`/${queue}?`)) return Response.json({
      items: [{ ...(queue === 'issues' ? sampleIssue : samplePull), title: changed ? 'New item' : 'Cached item' }],
      freshness: 'current', fetchedAt: new Date(Date.now() - (changed ? 0 : 301_000)).toISOString(), nextCursor: null,
    });
    return Response.json({ runs: [] });
  });
  instance = queue === 'issues'
    ? mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) })
    : mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByText('Cached item')).toBeVisible();
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  pending.resolve(Response.json({ state: 'joined', operationId: 'op' }));
  await expect.element(page.getByText('New item')).toBeVisible();
  expect(posts).toEqual(['/api/connections/c1/snapshot-refresh']);
});

it('uses the server lifetime rather than a skewed browser clock', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0], generation: 1 }] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) return Response.json({ state: 'disabled', checkAfterMs: null });
    if (url.includes('/pull-requests?')) return Response.json({ items: [{ ...samplePull, title: 'Verified' }],
      freshness: 'current', fetchedAt: new Date(Date.now() - 1_200_000).toISOString(), expiresInMs: 900_000, nextCursor: null });
    return Response.json({ runs: [] });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByText('Verified', { exact: true })).toBeVisible();
});

it('expires only the older repository while automatic refresh is disabled', async () => {
  let expired = false;
  const posts: string[] = [];
  const now = Date.now();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push(url);
    if (url === '/api/connections') return Response.json({ items: ['a', 'b'].map(id => ({
      ...connections[0], id, repoId: id, name: id, generation: 1,
    })) });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) return Response.json({ state: 'disabled', checkAfterMs: null });
    if (url.includes('/issues?')) {
      const old = url.includes('/a/');
      if (old && expired) return Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 403 });
      return Response.json({ items: [{ ...sampleIssue, title: old ? 'Older issue' : 'Fresh issue' }],
        freshness: 'current', fetchedAt: new Date(now - (old ? 898_000 : 0)).toISOString(), nextCursor: null });
    }
    return Response.json({ runs: [] });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText('Older issue')).toBeVisible();
  expired = true;
  await expect.element(page.getByText('Older issue')).not.toBeInTheDocument();
  await expect.element(page.getByText('Fresh issue')).toBeVisible();
  expect(posts.filter(path => path.endsWith('/sync'))).toEqual([]);
});

it.each(['issues', 'pull-requests'])('keeps manual Sync available for expired %s snapshots', async queue => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0], generation: 1 }] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) return Response.json({ state: 'disabled', checkAfterMs: null });
    if (url.includes(`/${queue}?`)) return Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 403 });
    return Response.json({ runs: [] });
  });
  instance = queue === 'issues'
    ? mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) })
    : mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
});

it.each(['visible', 'manual'])('recovers a failed completion reread on %s retry', async mode => {
  let reads = 0;
  let syncs = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return ++reads === 2 ? new Response(null, { status: 503 }) :
      Response.json({ items: [{ ...connections[0], generation: 1 }] });
    if (url.endsWith('/sync')) {
      syncs++;
      return Response.json({ operationId: 'op' });
    }
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) return Response.json(reads > 2
      ? { state: 'current', checkAfterMs: 300_000 } : { state: 'joined', operationId: 'op' });
    if (url.endsWith('/operations/op')) return Response.json({ state: 'completed' });
    if (url.includes('/pull-requests?')) return Response.json({ items: [{ ...samplePull, title: reads > 2 ? 'Recovered' : 'Old' }],
      freshness: 'current', fetchedAt: new Date().toISOString(), nextCursor: null });
    return Response.json({ runs: [] });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.poll(() => reads).toBe(2);
  await expect.element(page.getByText('Old')).toBeVisible();
  if (mode === 'visible') document.dispatchEvent(new Event('visibilitychange'));
  else await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(page.getByText('Recovered')).toBeVisible();
  await expect.poll(() => syncs).toBe(mode === 'manual' ? 1 : 0);
});

it.each(['before', 'during', 'before expiry of'])('retains a draft started %s a background reload', async phase => {
  let reads = 0;
  const fetchedAt = new Date(Date.now() - (phase === 'before expiry of' ? 897_000 : 0)).toISOString();
  const failed = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return ++reads === 2 ? failed.promise :
      Response.json({ items: [{ ...connections[0], generation: 1 }] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) return Response.json({ state: 'disabled', checkAfterMs: null });
    if (url.endsWith('/branches')) return Response.json({ sources: ['topic'], target: 'main', generation: 1, complete: true });
    if (url.includes('/pull-requests?')) return Response.json({ items: [],
      freshness: 'current', fetchedAt, nextCursor: null });
    return Response.json({ runs: [] });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New pull request' }).click();
  if (phase === 'during') {
    document.dispatchEvent(new Event('visibilitychange'));
    await expect.poll(() => reads).toBe(2);
  }
  await page.getByLabelText('PR title').fill('Unfinished');
  if (phase === 'before expiry of') {
    await expect.element(page.getByText(/The snapshot expired/)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Create pull request' })).toBeDisabled();
  } else if (phase === 'before') {
    document.dispatchEvent(new Event('visibilitychange'));
    await expect.element(page.getByText(/Updates available/)).toBeVisible();
    expect(reads).toBe(1);
  } else {
    failed.resolve(new Response(null, { status: 503 }));
    await expect.element(page.getByRole('button', { name: 'New pull request' })).not.toBeInTheDocument();
    document.dispatchEvent(new Event('visibilitychange'));
    await expect.poll(() => reads).toBe(3);
  }
  await expect.element(page.getByLabelText('PR title')).toHaveValue('Unfinished');
});

it('does not restore withheld rows from a read started before access loss', async () => {
  const late = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let reads = 0;
  const rows = (title: string) => Response.json({ items: [{ ...samplePull, title }],
    freshness: 'current', fetchedAt: new Date().toISOString(), nextCursor: null });
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0], generation: 1 }] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) {
      await started.promise;
      return Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
    }
    if (url.includes('/pull-requests?')) {
      if (++reads === 1) return rows('Original');
      started.resolve();
      return reads === 2 ? late.promise : new Response(null, { status: 503 });
    }
    return Response.json({ runs: [] });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByText('Original')).toBeVisible();
  document.dispatchEvent(new Event('visibilitychange'));
  await expect.element(page.getByText('Original')).not.toBeInTheDocument();
  const seen: string[] = [];
  const observer = new MutationObserver(() => seen.push(target.textContent));
  observer.observe(target, { childList: true, subtree: true });
  late.resolve(rows('Revoked'));
  await expect.poll(() => reads).toBe(3);
  observer.disconnect();
  expect(seen.join('')).not.toContain('Revoked');
});

it.each(['Editing', 'Expiring'])('keeps a dirty PR mounted when the %s snapshot expires', async expiring => {
  const now = Date.now();
  let removed = false;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: ['a', 'b'].map(id => ({
      ...connections[0], id, repoId: id, name: id, generation: 1,
    })) });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) return Response.json({ state: 'disabled', checkAfterMs: null });
    if (url.includes('/pull-requests?')) {
      const old = url.includes('/a/');
      if (old && removed) return Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 403 });
      return Response.json({ items: removed ? [] : [{ ...samplePull, title: old ? 'Expiring' : 'Editing' }],
        freshness: 'current', fetchedAt: new Date(now - (old === (expiring === 'Expiring') ? 897_000 : 0)).toISOString(), nextCursor: null });
    }
    if (url.endsWith('/pull-requests/84')) return Response.json({ key: '84', title: 'Editing', source: 'topic',
      target: 'main', head: 'a'.repeat(40), base: 'b'.repeat(40), state: 'open', complete: true, body: '', diff: '+history' });
    return Response.json({ runs: [] });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Editing' }).click();
  await page.getByRole('button', { name: 'Review changes' }).click();
  await page.getByRole('button', { name: 'Edit pull request' }).click();
  await page.getByLabelText('PR title').fill('Unfinished');
  removed = true;
  await expect.element(page.getByText(/Updates available/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: expiring })).not.toBeInTheDocument();
  await expect.element(page.getByLabelText('PR title')).toHaveValue('Unfinished');
  if (expiring === 'Editing') await expect.element(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
});

it('rechecks a draft PR after navigation without storing private fields or posting a fresh request', async () => {
  const writes: { requestId: string }[] = [];
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]] });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/branches')) {
      if (++reads === 1) return Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 403 });
      return Response.json({ sources: ['topic', 'other'], target: 'trunk', generation: 3, complete: false });
    }
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/pull-requests') || url.endsWith('/recheck')) {
      writes.push(JSON.parse(String(init?.body)));
      if (writes.length === 1) return Response.json({ code: 'PULL_WRITE_UNCERTAIN' }, { status: 409 });
      if (writes.length === 2) return Response.json({ code: 'PROVIDER_ERROR' }, { status: 503 });
      return Response.json({ key: '7' });
    }
    if (url.endsWith('/sync')) return Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 403 });
    return Response.json({ runs: [] });
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  async function openComposer() {
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
    await button('New pull request').click();
  }
  await openComposer();
  await button('Retry branches').click();
  await expect.element(page.getByText(/first 1,000 branches/)).toBeVisible();
  await page.getByRole('combobox', { name: 'Source branch' }).selectOptions('topic');
  await page.getByLabelText('PR title').fill('Private title');
  await page.getByLabelText('Description (Markdown)').fill('Private description');
  await page.getByLabelText('Create as draft').click();
  await button('Create pull request').click();
  await expect.element(button('Recheck request')).toBeVisible();
  await unmount(instance!);
  instance = undefined;
  await openComposer();
  expect(JSON.stringify(sessionStorage)).not.toMatch(/Private title|Private description/);
  await button('Recheck request').click();
  await expect.element(page.getByText(/Could not verify/)).toBeVisible();
  await expect.element(button('Cancel')).toBeEnabled();
  await expect.element(page.getByRole('combobox', { name: 'Repository', exact: true })).toBeEnabled();
  const source = page.getByRole('combobox', { name: 'Source branch' });
  await source.selectOptions('other');
  await page.getByLabelText('PR title').fill('Separate PR');
  await expect.element(button('Create pull request')).toBeEnabled();
  await source.selectOptions('topic');
  await expect.element(button('Create pull request')).toBeDisabled();
  await button('Recheck request').click();
  await expect.element(page.getByText(/Created pull request #7/)).toBeVisible();
  expect(writes[0]).toMatchObject({ title: 'Private title', draft: true, source: 'topic', target: 'trunk' });
  const evidence = { generation: 3, requestId: writes[0]!.requestId };
  expect(writes.slice(1)).toEqual([evidence, evidence]);
});

it('does not open a recovery-capable linked review after a passive list failure', async () => {
  const previous = location.href;
  const url = '/pull-requests?repo=r1&pull=84';
  let reads = 0, details = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/connections') return Response.json({ items: [{ ...connections[0], provider: 'local_git', host: 'local', generation: 1 }] });
    if (path.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (path.endsWith('/snapshot-refresh')) return Response.json({ state: 'disabled', checkAfterMs: null });
    if (path.includes('/pull-requests?')) return ++reads > 1 ? new Response(null, { status: 503 }) :
      Response.json({ freshness: 'current', fetchedAt: new Date().toISOString(), items: [{ ...samplePull, url }], nextCursor: null });
    if (path.endsWith('/pull-requests/84')) details++;
    return Response.json({ runs: [] });
  });
  try {
    history.replaceState(null, '', url);
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
    await expect.element(page.getByRole('button', { name: 'Review changes' })).toBeVisible();
    document.dispatchEvent(new Event('visibilitychange'));
    await expect.element(page.getByRole('button', { name: samplePull.title })).not.toBeInTheDocument();
    expect(details).toBe(0);
  } finally { history.replaceState(null, '', previous); }
});

it.each([true, false])('retains a PR edit started during a failed passive read (linked: %s)', async linked => {
  const previous = location.href;
  const late = Promise.withResolvers<Response>();
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return ++reads === 2 ? late.promise :
      Response.json({ items: [{ ...connections[0], provider: 'local_git', host: 'local', generation: 1 }] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) return Response.json({ state: 'disabled', checkAfterMs: null });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'current', fetchedAt: new Date().toISOString(),
      items: linked ? [] : [{ ...samplePull, url: '/pull-requests?repo=r1&pull=84' }], nextCursor: null });
    if (url.endsWith('/pull-requests/84')) return Response.json({ key: '84', title: 'Change', source: 'topic',
      target: 'main', head: 'a'.repeat(40), base: 'b'.repeat(40), state: 'open', complete: true, body: '', diff: '+history' });
    return Response.json({ runs: [] });
  });
  try {
    history.replaceState(null, '', '/pull-requests?repo=r1&pull=84');
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
    if (!linked) await page.getByRole('button', { name: 'Review changes' }).click();
    await page.getByRole('button', { name: 'Edit pull request' }).click();
    document.dispatchEvent(new Event('visibilitychange'));
    await expect.poll(() => reads).toBe(2);
    await page.getByLabelText('PR title').fill('Retained');
    late.resolve(new Response(null, { status: 503 }));
    await expect.element(page.getByRole('button', { name: 'New pull request' })).not.toBeInTheDocument();
    document.dispatchEvent(new Event('visibilitychange'));
    await expect.poll(() => reads).toBe(3);
    await expect.element(page.getByLabelText('PR title')).toHaveValue('Retained');
  } finally { history.replaceState(null, '', previous); }
});

it('does not discard a linked edit outside the snapshot on a tab switch', async () => {
  const previous = location.href;
  const local = { ...connections[0]!, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=r1' };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [local] });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/pull-requests/90')) return Response.json({ key: '90', title: 'Change', source: 'topic',
      target: 'main', head: 'a'.repeat(40), base: 'b'.repeat(40), state: 'open', complete: true, body: '', diff: '+history' });
    return Response.json({ runs: [] });
  });
  const confirm = vi.fn(async () => false);
  try {
    history.replaceState(null, '', '/pull-requests?repo=r1&pull=90');
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({ confirm }) });
    await page.getByRole('button', { name: 'Edit pull request' }).click();
    await page.getByLabelText('PR title').fill('Unfinished');
    await page.getByRole('button', { name: 'Closed', exact: true }).click();
    expect(confirm).toHaveBeenCalledOnce();
    await expect.element(page.getByLabelText('PR title')).toHaveValue('Unfinished');
  } finally { history.replaceState(null, '', previous); }
});

it('loads a linked closed local PR outside the active snapshot', async () => {
  const previous = location.href;
  const local = { ...connections[0]!, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=r1' };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [local] });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/pull-requests/90')) return Response.json({ key: '90', title: 'Older changes', source: 'topic',
      target: 'main', head: 'a'.repeat(40), base: 'b'.repeat(40), state: 'closed', complete: true, diff: '+history' });
    return Response.json({ runs: [] });
  });
  try {
    history.replaceState(null, '', '/pull-requests?repo=r1&pull=90');
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
    await expect.element(page.getByText('+history')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Reopen pull request' })).toBeVisible();
  } finally { history.replaceState(null, '', previous); }
});

it('keeps a missing merge reply recoverable and requires fresh intent after a proven refusal', async () => {
  const pull = { ...samplePull, sourceBranch: 'topic', session: null, origin: 'mine', draft: false };
  const review = { ...pull, source: 'topic', target: 'main', revision: 'r1', generation: 1, state: 'open',
    body: '', head: 'a'.repeat(40), base: 'b'.repeat(40), diff: 'Partial', complete: false };
  const refused = ['PULL_SOURCE_RETENTION_REQUIRED', 'INVALID_REQUEST', 'REQUEST_ID_REUSED'];
  let attempts = 0;
  let checks = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]] });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'current', items: [pull], nextCursor: null });
    if (url.endsWith('/pull-requests/84')) return Response.json(review);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/recheck')) {
      if (!checks++) return Response.json({ code: 'PULL_NOT_SENT' }, { status: 409 });
      review.state = 'merged';
      return Response.json({ key: '84' });
    }
    if (url.endsWith('/pull-requests')) {
      attempts++;
      if (refused.length) return Response.json({ code: refused.shift() }, { status: 409 });
      if (attempts === 4) throw new TypeError('Disconnected');
      return new Response(null, { status: 204 });
    }
    return Response.json({ runs: [] });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button(pull.title).click();
  await button('Review changes').click();
  await expect.element(page.getByText(/remaining files on GitHub/)).toBeVisible();
  review.complete = true;
  await button('Refresh review').click();
  async function merge() {
    await button('Merge pull request').click();
    await button('Confirm merge').click();
  }
  for (const message of [/automatic source branch deletion/, /GitHub refused/, /different change/]) {
    await merge();
    await expect.element(page.getByText(message)).toBeVisible();
    await expect.element(button('Recheck request')).not.toBeInTheDocument();
  }
  await merge();
  await button('Recheck request').click();
  await expect.element(page.getByText(/No pending change/)).toBeVisible();
  await button('Refresh review').click();
  await merge();
  await button('Recheck request').click();
  await expect.element(page.getByText(/Updated pull request #84/)).toBeVisible();
  expect(attempts).toBe(5);
  expect(checks).toBe(2);
});

it('recovers from empty sources and cancels without writing', async () => {
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'org/other' };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0], other] });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/branches')) return Response.json({
      sources: url.includes('/c2/') ? ['second'] : [], target: 'main', generation: 1, complete: true,
    });
    return Response.json({ runs: [] });
  });
  const release = vi.fn();
  const guardLeave = vi.fn((_unsafe: () => boolean | string) => release);
  const confirm = vi.fn(async () => false);
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({ guardLeave, confirm }) });
  await page.getByRole('button', { name: 'New pull request' }).click();
  await expect.element(page.getByText(/Create a source branch/)).toBeVisible();
  await page.getByRole('combobox', { name: 'Repository', exact: true }).selectOptions('c2');
  await page.getByRole('combobox', { name: 'Source branch' }).selectOptions('second');
  await expect.element(page.getByRole('button', { name: 'Create pull request' })).toBeDisabled();
  await page.getByLabelText('PR title').fill('Not finished');
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(page.getByLabelText('PR title')).toHaveValue('Not finished');
  expect(guardLeave.mock.calls.at(-1)?.[0]()).toBeTruthy();
  expect(confirm).toHaveBeenCalledOnce();
  await page.getByRole('button', { name: 'New pull request' }).click();
  expect(confirm).toHaveBeenCalledTimes(2);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(page.getByRole('combobox', { name: 'Source branch' })).not.toBeInTheDocument();
  expect(release).toHaveBeenCalledOnce();
});

it('protects an untitled local draft and replays the same tracker operation after a lost reply', async () => {
  const local = { ...connections[0]!, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=r1' };
  const writes: { requestId: string }[] = [];
  const refreshes: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [local] });
    if (url.includes('/pull-requests?')) {
      const items = refreshes.length ? [{ ...samplePull, key: '8', title: 'New topic', session: null,
        url: '/pull-requests?repo=r1&pull=8', sourceBranch: 'topic', author: null }] : [];
      return Response.json({ freshness: 'current', items, nextCursor: null });
    }
    if (url.endsWith('/sync')) {
      refreshes.push(JSON.parse(String(init?.body)));
      return Response.json({ operationId: 'refresh' });
    }
    if (url.endsWith('/operations/refresh')) return Response.json({ state: 'completed', problemCode: null });
    if (url.endsWith('/branches')) return Response.json({ sources: ['topic'], target: 'main', generation: 1, complete: true });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/pull-requests')) {
      writes.push(JSON.parse(String(init?.body)));
      if (writes.length === 1) return new Response(null, { status: 204 });
      return Response.json({ key: '8' });
    }
    return Response.json({ runs: [] });
  });
  const guardLeave = vi.fn((_dirty: () => boolean | string) => () => {});
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({ guardLeave }) });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('New pull request').click();
  const dirty = guardLeave.mock.calls.at(-1)![0];
  expect(dirty()).toBe(false);
  await page.getByLabelText('Create as draft').click();
  expect(dirty()).toBe(true);
  await page.getByLabelText('Create as draft').click();
  await page.getByLabelText('Description (Markdown)').fill('Not titled yet');
  expect(dirty()).toBe(true);
  await page.getByLabelText('Description (Markdown)').fill('');
  await page.getByRole('combobox', { name: 'Source branch' }).selectOptions('topic');
  expect(dirty()).toBe(true);
  await page.getByLabelText('PR title').fill('New topic');
  await button('Create pull request').click();
  await expect.element(button('Recheck request')).toBeVisible();
  expect(dirty()).toBe(true);
  await expect.element(button('Create pull request')).toBeDisabled();
  await button('Recheck request').click();
  await expect.element(page.getByText(/Created pull request #8/)).toBeVisible();
  await button('New topic').click();
  await expect.element(page.getByText(/Author:.*Unknown/)).toBeVisible();
  expect(refreshes).toEqual([{ trigger: 'automatic' }]);
  await expect.element(page.getByText(/Sync the queue again/)).not.toBeInTheDocument();
  expect(writes).toHaveLength(2);
  expect(writes[0]).toMatchObject({ action: 'create', source: 'topic', requestId: expect.any(String) });
  expect(writes[1]).toEqual(writes[0]);
});

it('keeps two unresolved hosted creations separate when one is confirmed', async () => {
  const calls: { requestId: string }[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/branches')) return Response.json({ sources: ['one', 'two'], target: 'main', generation: 7, complete: true });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/pull-requests') || url.endsWith('/recheck')) {
      calls.push(JSON.parse(String(init?.body)));
      if (url.endsWith('/recheck')) return Response.json({ key: calls.length === 3 ? '10' : '11' });
      return Response.json({ code: 'PULL_WRITE_UNCERTAIN' }, { status: 409 });
    }
    return Response.json({ runs: [] });
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await button('New pull request').click();
  const source = page.getByRole('combobox', { name: 'Source branch' });
  for (const branch of ['one', 'two']) {
    await source.selectOptions(branch);
    await page.getByLabelText('PR title').fill(branch);
    await button('Create pull request').click();
    await expect.element(button('Recheck request')).toBeVisible();
  }
  await source.selectOptions('one');
  await button('Recheck request').click();
  await expect.element(page.getByText(/Created pull request #10/)).toBeVisible();
  await button('New pull request').click();
  await button('Recheck request').click();
  await expect.element(page.getByText(/Created pull request #11/)).toBeVisible();
  expect(calls[0]!.requestId).not.toBe(calls[1]!.requestId);
  expect(calls.slice(2)).toEqual(calls.slice(0, 2).map(({ requestId }) => ({ requestId, generation: 7 })));
});

it('keeps standalone and Factory PRs distinct through filtering and shows both closed outcomes', async () => {
  const mine = { ...samplePull, key: '85', title: 'My change', origin: 'mine', sourceBranch: 'topic', draft: false, session: null };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.startsWith('/api/runs?')) return Response.json({ runs: [] });
    const items = url.includes('state=closed')
      ? [{ ...samplePull, state: 'closed' }, { ...mine, state: 'merged' }] : [samplePull, mine];
    return Response.json({ items, freshness: 'current', nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Active').click();
  for (const [label, shown, hidden] of [['Mine', mine.title, samplePull.title], ['Factory', samplePull.title, mine.title],
    ['Draft', samplePull.title, mine.title]] as const) {
    await button(label).click();
    await expect.element(button(shown)).toBeVisible();
    await expect.element(button(hidden)).not.toBeInTheDocument();
    await button(label).click();
    await expect.element(button(hidden)).toBeVisible();
  }
  await button('Closed').click();
  const row = (title: string) => page.getByRole('row').filter({ hasText: title });
  await expect.element(row(mine.title).getByText('Merged', { exact: true })).toBeVisible();
  await expect.element(row(samplePull.title).getByText('Closed', { exact: true })).toBeVisible();
  await button('Filters').click();
  await page.getByLabelText('PR status').selectOptions('Merged');
  await expect.element(button(samplePull.title)).not.toBeInTheDocument();
  await expect.element(button(mine.title)).toBeVisible();
  await button('Active').click();
  await expect.element(page.getByLabelText('PR status')).toHaveValue('');
  await expect.element(button(samplePull.title)).toBeVisible();
});

it('opens a linked standalone local PR and blocks a stale or incomplete merge', async () => {
  const previous = location.href;
  const local = { ...connections[0]!, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=r1' };
  const pull = { ...samplePull, sourceBranch: 'topic', session: null, url: '/pull-requests?repo=r1&pull=84' };
  const review = { ...pull, source: 'topic', target: 'main', revision: '1', generation: 1, state: 'open',
    body: '', head: 'a'.repeat(40), base: 'b'.repeat(40), diff: '', complete: false };
  const errors = ['LOCAL_GIT_CHECKED_OUT', 'PULL_HEAD_CHANGED', 'ACTION_UNAVAILABLE'];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [local] });
    if (url.endsWith('/branches')) return Response.json({ sources: ['topic'], target: 'main', generation: 1, complete: true });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'current', items: [pull], nextCursor: null });
    if (url.endsWith('/pull-requests/84')) return Response.json(review);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/pull-requests')) {
      if (!review.draft && errors.length) return Response.json({ code: errors.shift() }, { status: 409 });
      if (!review.draft) review.state = 'merged';
      review.draft = false;
      return Response.json({ key: '84' });
    }
    return Response.json({ runs: [] });
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    history.replaceState(null, '', pull.url);
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
    await button('Review changes').click();
    await button('Edit pull request').click();
    await button('Cancel').click();
    await button('New pull request').click();
    await page.getByLabelText('PR title').fill('Independent draft');
    await button('Mark ready').click();
    await expect.element(button('Merge pull request')).toBeDisabled();
    await expect.element(page.getByLabelText('PR title')).toHaveValue('Independent draft');
    await button('Cancel').click();
    review.complete = true;
    await button('Refresh review').click();
    await button('Merge pull request').click();
    await button('Cancel').click();
    for (const text of [/Switch every checkout/, /branch changed/, /Check for conflicts/]) {
      await button('Merge pull request').click();
      await button('Confirm merge').click();
      await expect.element(page.getByText(text)).toBeVisible();
      await button('Refresh review').click();
    }
    await button('Merge pull request').click();
    await button('Confirm merge').click();
    await expect.element(page.getByText(/Merged pull request #84/)).toBeVisible();
    await expect.element(button('Merge pull request')).not.toBeInTheDocument();
  } finally { history.replaceState(null, '', previous); }
});

it('shows the actual diff and requires a fresh confirmation before merging reviewed commits', async () => {
  const pull = { ...samplePull, sourceBranch: 'topic', session: null, origin: 'mine', draft: false };
  const review = { ...pull, source: 'topic', target: 'main', revision: 'r1', generation: 1, state: 'open',
    body: 'Details', head: 'a'.repeat(40), base: 'b'.repeat(40), diff: '+added', complete: true };
  const writes: object[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'current', items: [pull], nextCursor: null });
    if (url.endsWith('/pull-requests/84')) return Response.json(review);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/pull-requests') && init?.method === 'POST') {
      const command = JSON.parse(String(init.body));
      writes.push(command);
      if (command.action === 'merge') review.state = 'merged';
      if (command.action === 'edit') review.title = command.title;
      if (command.action === 'close') review.state = 'closed';
      if (command.action === 'reopen') review.state = 'open';
      return Response.json({ key: '84' });
    }
    return Response.json({ runs: [] });
  });
  const confirm = vi.fn(async () => false);
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({ confirm }) });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button(pull.title).click();
  await button('Review changes').click();
  await expect.element(page.getByText('+added')).toBeVisible();
  await button('Edit pull request').click();
  await page.getByLabelText('PR title').fill('Change');
  await button(pull.title).click();
  expect(confirm).toHaveBeenCalledOnce();
  await button('Closed').click();
  expect(confirm).toHaveBeenCalledTimes(2);
  const search = page.getByRole('searchbox', { name: 'Search pull requests' });
  await search.fill('something unrelated');
  await expect.element(page.getByLabelText('PR title')).toHaveValue('Change');
  await search.fill('');
  await button('Sync').click();
  await expect.element(button('Sync')).toBeEnabled();
  await expect.element(page.getByLabelText('PR title')).toHaveValue('Change');
  await button('Save changes').click();
  await button('Close pull request').click();
  await button('Confirm close').click();
  await button('Reopen pull request').click();
  await button('Confirm reopen').click();
  await button('Merge pull request').click();
  expect(writes).toHaveLength(3);
  review.head = 'c'.repeat(40);
  await button('Refresh review').click();
  await expect.element(button('Confirm merge')).not.toBeInTheDocument();
  await button('Merge pull request').click();
  await button('Confirm merge').click();
  await expect.poll(() => writes[3]).toMatchObject({ action: 'merge', confirmed: true, head: review.head, base: review.base });
});

it('routes both Classic Git PR links to the review in this portal without reporting hosted checks', async () => {
  const local = { ...connections[0]!, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=r1' };
  const pull = { ...samplePull, session: null, url: '/runs/local-run' };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [local] });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [pull], nextCursor: null });
    if (url.includes('/runs?')) return Response.json({ runs: [] });
    return new Response(null, { status: 404 });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await page.getByRole('button', { name: pull.title }).click();
  await expect.element(page.getByText('No hosted checks')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Review local PR' })).toHaveAttribute('href', pull.url);
  expect(target.querySelectorAll(`a[href="${pull.url}"]:not([target])`)).toHaveLength(2);
});

async function pullQueue(title = 'Adjust page size') {
  const repos = [connections[0]!, { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' }];
  const pulls = repos.map((repo) => Array.from({ length: 16 }, (_, i) => ({
    ...samplePull, key: String(101 + i), title: `${title} ${i}`, url: `https://github.com/${repo.name}/pull/${101 + i}`,
  })));
  const runs = repos.flatMap((repo, index) => pulls[index]!.map((pull, i) => ({
    runId: `${repo.id}-${pull.key}`, connectionId: repo.id, state: 'working', stage: 'build',
    pull: { number: Number(pull.key), url: pull.url }, createdAt: '2026-11-30', updatedAt: '2026-12-02',
    hasFailedChecks: i === index, pendingItems: [], usage: { measured: 2.3, unmeasuredSessions: 0 },
    pieces: [{ id: 'p', ordinal: 1, title: 'Request', state: 'implementing', checks: i === index ? 'failed' : 'pending' }],
  })));
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: repos });
    if (url === '/api/runs?range=10y') return Response.json({ runs });
    return Response.json({ freshness: 'current', fetchedAt: null, items: pulls[url.includes('/c1/') ? 0 : 1], nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByRole('link', { name: 'Open run for PR contoso/web#102' })).toBeVisible();
}

it('puts PRs awaiting the owner ahead of active work and leaves completed or unrelated rows last', async () => {
  const items = ['Unlinked', 'Completed', 'Active', 'Review'].map((title, i) => ({
    ...samplePull, title, key: String(i + 80), url: `https://github.com/contoso/catalog-api/pull/${i + 80}`,
  }));
  const runs = items.slice(1).map((row, i) => ({
    runId: `run-${row.key}`, connectionId: 'c1', state: i ? 'working' : 'completed',
    pull: { number: Number(row.key), url: row.url }, createdAt: '2026-11-30', updatedAt: '2026-12-02',
    pendingItems: i === 2 ? [{ kind: 'decision', label: 'Review' }] : [],
    pieces: [{ id: 'p', ordinal: 1, title: 'Request', state: 'implementing', checks: 'pending' }],
  }));
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.startsWith('/api/runs')) return Response.json({ runs });
    return Response.json({ items, freshness: 'current', nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByRole('link', { name: /Open run for PR .*#83/ })).toBeVisible();
  await page.getByRole('button', { name: 'Filters' }).click();
  const sort = page.getByLabelText('Sort pull requests');
  await sort.selectOptions('title');
  expect(target.querySelector('tbody tr')?.textContent).toContain('Active');
  await sort.selectOptions('active_run');
  const rows = target.querySelectorAll('tbody tr');
  expect(rows[0]?.textContent).toContain('Review');
  expect(rows[1]?.textContent).toContain('Active');
  (rows[0]!.querySelector<HTMLElement>('td[data-label=Checks]')!).focus();
  expect(document.activeElement?.textContent).toContain('Pending');
});

it('sorts ready pull requests before drafts and copies the full source branch of a disclosure', async () => {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const ready = { ...samplePull, key: '91', title: 'Ready for review', draft: false };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.startsWith('/api/runs')) return Response.json({ runs: [] });
    return Response.json({ items: [samplePull, ready], freshness: 'current', nextCursor: null });
  });
  try {
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
    await page.getByRole('button', { name: samplePull.title }).click();
    await page.getByRole('button', { name: 'Filters' }).click();
    await page.getByLabelText('Sort pull requests').selectOptions('ready_first');
    expect(target.querySelector('tbody tr')?.textContent).toContain(ready.title);
    await page.getByRole('button', { name: 'Copy branch' }).click();
    expect(write).toHaveBeenCalledWith('copilot/issue-42');
  } finally { write.mockRestore(); }
});

it('explains a branch-only match, hidden filters and incompatible PR conditions; scopes Undo to this view', async () => {
  let undo: (() => void) | undefined;
  const scope = fromStore(writable<string | null>(null));
  const read = vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]] });
    if (url.startsWith('/api/runs?')) return Response.json({ runs: [] });
    return Response.json({ items: [samplePull], freshness: 'current', nextCursor: null });
  });
  vi.stubGlobal('fetch', read);
  const context = shellContext({ pushToast: ({ action }) => { undo = action?.onAction; return 1; } });
  Object.defineProperty([...context.values()][0], 'scope', { get: () => scope.current });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context });
  const search = page.getByLabelText('Search pull requests');
  await search.fill('main');
  expect(target.querySelector('tbody mark')?.parentElement?.textContent).toContain('Target branch: main');
  const filters = page.getByRole('button', { name: 'Filters' });
  await filters.click();
  const draft = page.getByRole('button', { name: 'Draft', exact: true });
  await draft.click();
  await page.getByLabelText('PR status').selectOptions('Open');
  await filters.click();
  const remove = page.getByRole('button', { name: 'Remove PR status: Open' });
  await expect.element(page.getByRole('button', { name: 'Filters (1)' })).toBeVisible();
  await expect.element(remove).toBeVisible();
  expect(target.textContent).toMatch(/draft.*cannot.*open/i);
  const clear = page.getByRole('button', { name: 'Clear filters' });
  const calls = read.mock.calls.length;
  await clear.click();
  await expect.element(search).toHaveValue('');
  undo!();
  await expect.element(search).toHaveValue('main');
  await remove.click();
  await expect.element(draft).toHaveAttribute('aria-pressed', 'true');
  await clear.click();
  await search.fill('other');
  undo!();
  await expect.element(search).toHaveValue('other');
  await clear.click();
  expect(read).toHaveBeenCalledTimes(calls);
  scope.current = 'r1';
  await expect.poll(() => read.mock.calls.length).toBeGreaterThan(calls);
  undo!();
  await expect.element(search).toHaveValue('');
});

it('removes collapsed facets individually without resetting a long branch match', async () => {
  const name = `${'old-'.repeat(10)}restore-queue${'-fix'.repeat(10)}`;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.startsWith('/api/runs?')) return Response.json({ runs: [] });
    return Response.json({ items: [{ ...samplePull, sourceBranch: name, origin: 'other' }], freshness: 'current', nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  const search = page.getByLabelText('Search pull requests');
  await search.fill('restore-queue');
  expect(target.querySelector('tbody mark')?.parentElement?.textContent).toMatch(/….*restore-queue.*…/);
  const toggle = page.getByRole('button', { name: 'Filters', exact: true });
  await toggle.click();
  await page.getByLabelText('Origin', { exact: true }).selectOptions('other');
  await page.getByLabelText('Repository', { exact: true }).selectOptions('c1');
  await page.getByLabelText('Run association').selectOptions('none');
  const checks = page.getByRole('combobox', { name: 'Recorded checks' });
  await checks.selectOptions('Failed');
  await toggle.click();
  await page.getByRole('button', { name: 'Remove Checks: Failed' }).click();
  await expect.element(page.getByRole('button', { name: samplePull.title })).toBeVisible();
  await page.getByRole('button', { name: 'Remove Origin: Others' }).click();
  await page.getByRole('button', { name: /Remove Repository:/ }).click();
  await page.getByRole('button', { name: 'Remove Run: No run' }).click();
  await toggle.click();
  await expect.element(page.getByLabelText('Run association')).toHaveValue('');
  await expect.element(checks).toHaveValue('');
  await expect.element(search).toHaveValue('restore-queue');
});

it('combines filters and closes a PR in place', async () => {
  await pullQueue();
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByRole('combobox', { name: 'Recorded checks' }).selectOptions('Failed');
  expect(target.querySelectorAll('tbody tr')).toHaveLength(2);
  await page.getByLabelText('Repository', { exact: true }).selectOptions('c2');
  expect(target.querySelectorAll('tbody tr')).toHaveLength(1);
  const toggle = page.getByRole('button', { name: 'Adjust page size 1', exact: true });
  await toggle.click();
  await expect.element(page.getByRole('link', { name: 'Open Copilot session' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect.element(toggle).toHaveFocus();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  expect(target.querySelectorAll('tbody tr')).toHaveLength(32);
});

it('keeps a previous-year run date inside its cell at laptop width', async () => {
  vi.setSystemTime(Date.parse('2027-01-02T12:00:00Z'));
  await page.viewport(1080, 720);
  target.style.width = `${1080 - 242}px`;
  await pullQueue();
  const age = target.querySelector('tbody time')!;
  expect(age.textContent).toContain('2026');
  const cell = age.closest('td')!;
  expect(cell.scrollWidth).toBeLessThanOrEqual(cell.clientWidth);
  expect(cell.scrollHeight).toBeLessThanOrEqual(cell.clientHeight);
});

it('fits the laptop row budget for single-line pull requests at both desktop widths', async () => {
  // Keep the fixture's run age relative; calendar dates can legitimately wrap.
  vi.setSystemTime(Date.parse('2026-12-02T23:59:00Z'));
  target.style.marginTop = '57px';
  await pullQueue('Handle import pagination for PR');
  for (const [width, height, minimum] of [[1080, 720, 18], [1440, 900, 24]] as const) {
    await page.viewport(width, height);
    target.style.width = `${width - 242}px`;
    const wrap = page.getByRole('region', { name: 'Pull requests table' }).element();
    expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth);
    const rows = [...target.querySelectorAll('tbody tr')].map((row) => row.getBoundingClientRect());
    expect(rows.filter((rect) => rect.top >= 0 && rect.bottom <= height).length).toBeGreaterThanOrEqual(minimum);
  }
});

it('separates no run, awaiting approval, passed and missing checks when cross-filtering', async () => {
  const pulls = ['Needs approval', 'Passed', 'Not checked', 'Only on GitHub'].map((title, index) => ({
    ...samplePull, title, key: String(101 + index), url: `${connections[0]!.repositoryUrl}/pull/${101 + index}`,
    draft: index === 0, origin: index === 3 ? 'other' : 'factory',
  }));
  const runs = pulls.slice(0, 3).map((pull, index) => ({
    runId: `run-${pull.key}`, connectionId: 'c1', state: 'working', createdAt: '2026-12-11', updatedAt: '2026-12-12',
    pull: { number: Number(pull.key), url: pull.url },
    pendingItems: index === 0 ? [{ kind: 'decision', label: 'Plan', detail: 'Review revision two', id: 'plan' }] : [],
    pieces: [{ state: index === 1 ? 'ready' : 'implementing', checks: ['awaiting_approval', 'passed', null][index] }],
    usage: { measured: index === 2 ? null : 0, unmeasuredSessions: index === 2 ? 1 : 0 },
  }));
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.startsWith('/api/runs?')) return Response.json({ runs });
    return Response.json({ items: pulls, freshness: 'current', fetchedAt: null, nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const association = page.getByLabelText('Run association');
  const status = page.getByLabelText('PR status');
  const checks = page.getByRole('combobox', { name: 'Recorded checks' });
  await association.selectOptions('pending');
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Remove Run: Needs you' })).toBeVisible();
  await page.getByRole('button', { name: 'Filters (1)' }).click();
  await status.selectOptions('Draft');
  await page.getByRole('button', { name: 'Needs approval' }).click();
  await expect.element(page.getByText('Plan: Review revision two')).toBeVisible();
  await expect.element(page.getByText('Recorded piece checks: Pending')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Open run', exact: true })).toHaveAttribute('href', '/runs/run-101');
  await association.selectOptions('linked');
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Remove Run: Linked' })).toBeVisible();
  await page.getByRole('button', { name: 'Filters (2)' }).click();
  await status.selectOptions('Open');
  await checks.selectOptions('Passed');
  await expect.element(page.getByRole('button', { name: 'Passed', exact: true })).toBeVisible();
  await checks.selectOptions('Unknown');
  await expect.element(page.getByRole('row', { name: /Not checked/ })).toMatchTextContent('—');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await association.selectOptions('none');
  await page.getByLabelText('Origin').selectOptions('other');
  await page.getByRole('button', { name: 'Only on GitHub' }).click();
  await expect.element(page.getByRole('row').last()).toMatchTextContent('No Software Factory run is associated with this pull request');
  await expect.element(page.getByRole('link', { name: 'Open run', exact: true })).not.toBeInTheDocument();
});

it('retries only the association read once without closing the PR or losing search', async () => {
  const stalled = Promise.withResolvers<Response>();
  let prReads = 0, runReads = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/connections') return Response.json({ items: connections });
    if (path.startsWith('/api/runs?')) return ++runReads === 1 ? new Response(null, { status: 503 }) : stalled.promise;
    prReads++;
    return Response.json({ items: [samplePull], freshness: 'current', nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  const search = page.getByLabelText('Search pull requests');
  await search.fill('cursor');
  const toggle = page.getByRole('button', { name: samplePull.title });
  await toggle.click();
  const retry = page.getByRole('button', { name: 'Retry run lookup' });
  await expect.element(retry).toBeVisible();
  const button = retry.element() as HTMLButtonElement;
  button.click();
  button.click();
  await expect.element(page.getByText('Loading', { exact: true })).toBeVisible();
  stalled.resolve(Response.json({ runs: [{ runId: 'r84', connectionId: 'c1', state: 'working',
    pull: { number: 84, url: samplePull.url }, createdAt: sampleIssue.createdAt, updatedAt: sampleIssue.createdAt }] }));
  await expect.element(page.getByRole('link', { name: 'Open run', exact: true })).toHaveAttribute('href', '/runs/r84');
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect.element(search).toHaveValue('cursor');
  expect([prReads, runReads]).toEqual([1, 2]);
});

it('ignores a failed lookup from a previous scope after loading the current association', async () => {
  const stale = Promise.withResolvers<Response>();
  const scope = fromStore(writable<string | null>(null));
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'scope', { get: () => scope.current });
  let lookups = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/connections') return Response.json({ items: connections });
    if (path.startsWith('/api/runs?')) return ++lookups === 1 ? stale.promise : Response.json({ runs: [{
      runId: 'new', connectionId: 'c1', state: 'working', pull: { number: 84, url: samplePull.url },
      createdAt: sampleIssue.createdAt, updatedAt: sampleIssue.createdAt,
    }] });
    return Response.json({ items: [samplePull], freshness: 'current', nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context });
  await expect.element(page.getByText('Loading', { exact: true })).toBeVisible();
  scope.current = 'r1';
  await page.getByRole('button', { name: samplePull.title }).click();
  const open = page.getByRole('link', { name: 'Open run', exact: true });
  await expect.element(open).toHaveAttribute('href', '/runs/new');
  stale.reject(new TypeError('Superseded'));
  await new Promise(requestAnimationFrame);
  await expect.element(open).toHaveAttribute('href', '/runs/new');
  expect(target.textContent).not.toContain('Retry run lookup');
});

it('loads an optional ten-year runs overview without blocking pull requests', async () => {
  const stalledRuns = Promise.withResolvers<Response>();
  let runsReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/runs?range=10y') {
      runsReads += 1;
      return runsReads === 1 ? stalledRuns.promise : new Response(null, { status: 503 });
    }
    if (url.includes('/pull-requests?state=active')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null,
      });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  await expect.element(page.getByText('Loading', { exact: true })).toBeVisible();
  expect(runsReads).toBe(1);
  stalledRuns.resolve(Response.json({ runs: [] }));
  await stalledRuns.promise;
  await unmount(instance);
  instance = undefined;

  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Retry run lookup' })).toBeVisible();
  await expect.element(page.getByText('Unavailable', { exact: true })).toBeVisible();
  expect(runsReads).toBe(2);
});

it('updates the run action when the overview arrives and explains a failed refresh', async () => {
  const delayedRuns = Promise.withResolvers<Response>();
  let runsReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/runs?range=10y') {
      runsReads += 1;
      return runsReads === 1 ? delayedRuns.promise : new Response(null, { status: 503 });
    }
    if (url.includes('/pull-requests?state=')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  const name = 'Open run for PR contoso/catalog-api#84';
  await expect.element(page.getByText('Loading', { exact: true })).toBeVisible();
  delayedRuns.resolve(Response.json({ runs: [
    {
      runId: 'run-84', connectionId: 'c1', state: 'working',
      pull: { number: 84, url: samplePull.url }, createdAt: '2026-12-02', updatedAt: '2026-12-02',
      ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
    },
  ] }));
  await expect.element(page.getByRole('link', { name })).toHaveAttribute('href', '/runs/run-84');
  await expect.element(page.getByText('Active on Work-Laptop', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(page.getByText('Unavailable', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('link', { name })).not.toBeInTheDocument();
  expect(runsReads).toBe(2);
});

it('anchors the inspected pull through a poll but drops it immediately on access loss', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'org/other' };
  let checked = true;
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: checked ? [connections[0], other] : [other] });
    if (url.startsWith('/api/runs?')) return Response.json({ runs: [] });
    if (url.includes('/c2/')) return Response.json({ freshness: 'syncing', items: null, nextCursor: null });
    const items = [samplePull, { ...samplePull, key: '85', title: 'Next review' }];
    return Response.json({ freshness: 'current', items: reads++ ? items.reverse() : items, nextCursor: null });
  });
  try {
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
    await page.getByRole('button', { name: samplePull.title }).click();
    const action = page.getByRole('button', { name: 'Copy branch' }).element() as HTMLButtonElement;
    action.focus();
    const top = action.getBoundingClientRect().top;
    await vi.advanceTimersByTimeAsync(4100);
    await expect.poll(() => reads).toBe(2);
    expect(document.activeElement).toBe(action);
    expect(action.getBoundingClientRect().top).toBeCloseTo(top, 0);
    checked = false;
    await vi.advanceTimersByTimeAsync(4100);
    await expect.poll(() => action.isConnected).toBe(false);
    expect(target.textContent).not.toContain(samplePull.title);
  } finally { vi.useRealTimers(); }
});

it.each(['removed', 'partial', 'unavailable'])('distinguishes an inspected PR missing from a %s snapshot', async (state) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'other' };
  const adjacent = { ...samplePull, key: '88', title: 'Adjacent review' };
  let refreshed = false;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [...connections, other] });
    if (url.startsWith('/api/runs?')) return Response.json({ runs: [] });
    if (url.includes('/c2/')) return Response.json({ items: [adjacent], freshness: 'syncing', nextCursor: null });
    if (refreshed && state === 'unavailable') return new Response(null, { status: 503 });
    return Response.json({ items: refreshed ? [] : [samplePull], freshness: 'current', nextCursor: refreshed && state === 'partial' ? 'next' : null });
  });
  try {
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
    const pull = page.getByRole('button', { name: samplePull.title });
    await pull.click();
    refreshed = true;
    await vi.advanceTimersByTimeAsync(4100);
    if (state === 'partial') {
      await expect.element(page.getByText(/Showing the previous snapshot/)).toBeVisible();
      await expect.element(pull).toHaveAttribute('aria-expanded', 'true');
    } else {
      await expect.element(page.getByText(state === 'removed' ? /no longer in this queue/ : /inspected item could not be refreshed/)).toBeVisible();
      await expect.element(pull).not.toBeInTheDocument();
    }
  } finally { vi.useRealTimers(); }
});

it.each(['unchanged', 'rebound'])('rechecks the next sync target after an in-flight poll returns an %s binding', async (binding) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'org/other' };
  const poll = Promise.withResolvers<Response>(), first = Promise.withResolvers<Response>();
  const writes: string[] = [];
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') {
      if (++reads === 2) return poll.promise;
      return Response.json({ items: [connections[0], other] });
    }
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.startsWith('/api/runs?')) return Response.json({ runs: [] });
    if (init?.method === 'POST') {
      writes.push(url);
      return writes.length === 1 ? first.promise : Response.json({ operationId: 'second' });
    }
    if (url.startsWith('/api/operations/')) return Response.json({ state: url.endsWith('/first') ? 'partial' : 'completed', problemCode: null });
    if (url.includes('/c2/')) return Response.json({ items: [], freshness: reads === 1 ? 'not_synced' : 'current', nextCursor: null });
    const item = reads === 1 ? samplePull : { ...samplePull, title: 'Refreshed review' };
    return Response.json({ items: [item], freshness: 'current', nextCursor: null });
  });
  try {
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
    await expect.element(page.getByRole('button', { name: samplePull.title })).toBeVisible();
    await vi.advanceTimersByTimeAsync(4100);
    expect(reads).toBe(2);
    const sync = page.getByRole('button', { name: 'Sync', exact: true });
    await sync.click();
    await expect.poll(() => writes).toEqual(['/api/connections/c1/sync']);
    poll.resolve(Response.json({ items: [connections[0], binding === 'unchanged' ? other : { ...other, repoId: 'r3' }] }));
    await expect.element(page.getByRole('button', { name: 'Refreshed review' })).toBeVisible();
    first.resolve(Response.json({ operationId: 'first' }));
    await expect.element(sync).toBeEnabled();
    if (binding === 'unchanged') {
      expect(writes).toEqual(['/api/connections/c1/sync', '/api/connections/c2/sync']);
      await page.getByRole('button', { name: 'Retry failed syncs (1)' }).click();
      await expect.poll(() => writes.slice(2)).toEqual(['/api/connections/c1/sync']);
    } else expect(writes).toEqual(['/api/connections/c1/sync']);
  } finally { vi.useRealTimers(); }
});

it('stops a reviewed retry if the scope changes during its CSRF read', async () => {
  const scope = fromStore(writable<string | null>(null));
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'scope', { get: () => scope.current });
  const held = Promise.withResolvers<Response>();
  let reads = 0, writes = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/csrf')) return ++reads === 1 ? Response.json({ csrfToken: 'fixture' }) : held.promise;
    if (init?.method === 'POST') { writes++; return Response.json({ code: 'INVALID_REQUEST' }, { status: 400 }); }
    if (url.startsWith('/api/runs?')) return Response.json({ runs: [] });
    return Response.json({ items: [samplePull], freshness: 'current', nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await sync.click();
  await page.getByRole('button', { name: 'Retry failed syncs (1)' }).click();
  await expect.poll(() => reads).toBe(2);
  scope.current = 'r1';
  await new Promise(requestAnimationFrame);
  held.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(sync).toBeEnabled();
  expect(writes).toBe(1);
  expect(target.textContent).not.toContain('Retry failed syncs');
});

it('retries a refused sync but never an active, ambiguous or successful PR sync', async () => {
  const repos = Array.from({ length: 4 }, (_, i) => ({ ...connections[0]!, id: `c${i + 1}`, repoId: `r${i + 1}`, name: `org/repo-${i + 1}` }));
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: repos });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.startsWith('/api/runs?')) return Response.json({ runs: [] });
    if (init?.method === 'POST') {
      writes.push(url);
      if (url.includes('c2')) return Response.json({ code: 'INVALID_REQUEST' }, { status: 400 });
      if (url.includes('c3')) return new Response(null, { status: 504 });
      return Response.json({ operationId: 'done' });
    }
    if (url.startsWith('/api/operations')) return Response.json({ state: 'completed', problemCode: null });
    return Response.json({ items: [], freshness: url.includes('c4') ? 'syncing' : 'current', nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  const again = page.getByRole('button', { name: 'Retry failed syncs (1)' });
  await expect.element(again).toBeVisible();
  expect(writes).toHaveLength(3);
  writes.length = 0;
  await again.click();
  await expect.poll(() => writes).toEqual(['/api/connections/c2/sync']);
  await page.getByRole('button', { name: 'Closed' }).click();
  await expect.element(again).not.toBeInTheDocument();
});

it('single-flights stalled runs-overview reads across pull-request polls', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const stalledRuns = Promise.withResolvers<Response>();
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' };
  let runsReads = 0;
  try {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
      if (url === '/api/runs?range=10y') {
        runsReads += 1;
        return stalledRuns.promise;
      }
      if (url.includes('/c1/pull-requests?')) {
        return Response.json({
          freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null,
        });
      }
      if (url.includes('/c2/pull-requests?')) {
        return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      }
      return new Response(null, { status: 404 });
    }));

    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
    await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
    expect(runsReads).toBe(1);
    await vi.advanceTimersByTimeAsync(8_500);
    expect(runsReads).toBe(1);
  } finally {
    stalledRuns.resolve(Response.json({ runs: [] }));
    await stalledRuns.promise;
    vi.useRealTimers();
  }
});

it('opens the newest associated run and identifies unmatched pull requests without disabled actions', async () => {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/runs?range=10y') return Response.json({ runs: [
      { runId: 'old', connectionId: 'c1', pull: { number: 84, url: samplePull.url }, state: 'working', createdAt: '2026-12-01', updatedAt: '2026-12-01' },
      { runId: 'new:run', connectionId: 'c1', pull: { number: 84, url: `${samplePull.url}/files` }, state: 'completed', createdAt: '2026-12-02', updatedAt: '2026-12-02' },
      { runId: 'other', connectionId: 'c1', pull: { number: 86, url: 'https://github.com/contoso/catalog-api/pull/86' }, state: 'working', createdAt: '2026-12-03', updatedAt: '2026-12-03' },
    ] });
    if (url.includes('/pull-requests?state=')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [
        samplePull,
        { ...samplePull, key: '85', title: 'Manual PR', url: 'https://github.com/contoso/catalog-api/pull/85', origin: 'mine' },
        { ...samplePull, key: '86', title: 'Active run PR', url: 'https://github.com/contoso/catalog-api/pull/86' },
      ], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);

  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  const link = page.getByRole('link', { name: 'Open run for PR contoso/catalog-api#84' });
  await expect.element(link).toHaveAttribute('href', '/runs/new%3Arun');
  await expect.element(page.getByRole('link', { name: 'Open run for PR contoso/catalog-api#86' })).toHaveAttribute('href', '/runs/other');
  await expect.element(page.getByRole('button', { name: 'Open run for PR contoso/catalog-api#85' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('row', { name: /#85/ })).toMatchTextContent('No run');
  expect(target.querySelector('th')?.textContent).toBe('PR');
  expect(target.textContent).not.toContain('Failing checks');
  await expect.element(page.getByRole('columnheader', { name: 'Recorded checks' })).toBeVisible();
  const anchor = link.element() as HTMLAnchorElement;
  const clicked = vi.fn((event: Event) => event.preventDefault());
  anchor.addEventListener('click', clicked);
  anchor.focus();
  await userEvent.keyboard('{Enter}');
  expect(clicked).toHaveBeenCalledOnce();
  expect(anchor.matches(':focus-visible')).toBe(true);
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  expect(target.querySelector('.detail-meta')?.textContent).toContain('Author: Alice');
  await expect.element(page.getByRole('link', { name: 'Open Copilot session' })).toBeVisible();
  expect(fetchMock.mock.calls.some(([url]) => url.includes('/checks'))).toBe(false);
});

it('shows signed-out panels cleanly for both Issues and Pull requests', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load pull requests for contoso/catalog-api.');
  await unmount(instance);

  const pageOf = (url: string) => {
    const match = /cursor=(?:pr-)?cur-(\d+)/.exec(url);
    return match ? Number(match[1]) : 1;
  };
  let failOnce = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    const n = pageOf(url);
    if (n === 11 && failOnce) {
      failOnce = false;
      return new Response(null, { status: 502 });
    }
    return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...sampleIssue, key: String(200 + n), title: `Paged issue ${n}` }],
      nextCursor: n >= 11 ? null : `cur-${n + 1}`,
    });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Could not load more issues. Try Load more again.')).toBeVisible();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Paged issue 11')).toBeVisible();
  await unmount(instance);

  failOnce = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    const n = pageOf(url);
    if (n === 11 && failOnce) {
      failOnce = false;
      return new Response(null, { status: 502 });
    }
    return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...samplePull, key: String(300 + n), title: `Paged PR ${n}` }],
      nextCursor: n >= 11 ? null : `pr-cur-${n + 1}`,
    });
  }));
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load more pull requests. Try Load more again.');
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Paged PR 11')).toBeVisible();
  await expect.element(page.getByText(/Could not load more pull requests/)).not.toBeInTheDocument();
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
    instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  await unmount(instance);

  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to track pull requests')).toBeVisible();
});

it('collapses PR details, shows syncing and multi-unsynced banners, and checks coverage on PullRequestsPage', async () => {
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' };
  const uncheckedConn = { ...connections[0]!, id: 'c3', repoId: 'r3', name: 'contoso/hidden', access: 'unchecked' };
  const passingPull = {
    ...samplePull, key: '85', title: 'Passing PR',
  };
  let phase: 'list' | 'syncing' | 'unsynced' = 'list';
  const currentPhase = (): 'list' | 'syncing' | 'unsynced' => phase;
  let connectionReads = 0;
  const checkAccess = vi.fn(async () => {});
  const pendingSync = Promise.withResolvers<Response>();

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') {
      connectionReads += 1;
      if (currentPhase() === 'unsynced') return Response.json({ items: [connections[0]!, second] });
      return Response.json({ items: [connections[0]!, uncheckedConn] });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return pendingSync.promise;
    if (url.includes('/pull-requests?')) {
      if (currentPhase() === 'syncing') return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      if (currentPhase() === 'unsynced') return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull, passingPull], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({ checkAccess }) });
  await expect.element(page.getByText('Passing PR')).toBeVisible();

  // Expand then collapse the PR detail row
  const toggle = page.getByRole('button', { name: 'Implement cursor pagination' });
  await toggle.click();
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');

  // Coverage Check access reloads PullRequestsPage
  const beforeCheck = connectionReads;
  await page.getByRole('button', { name: 'Check access to contoso/hidden' }).click();
  await vi.waitFor(() => expect(connectionReads).toBeGreaterThan(beforeCheck));
  expect(checkAccess).toHaveBeenCalledWith('c3');

  // Re-entrant syncScope guard while syncing
  const syncBtn = page.getByRole('button', { name: 'Sync', exact: true }).element() as HTMLButtonElement;
  syncBtn.click();
  await vi.waitFor(() => expect(syncBtn.disabled).toBe(true));
  syncBtn.disabled = false;
  syncBtn.click();
  pendingSync.resolve(Response.json({}));
  await pendingSync.promise;
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Sync', exact: true }).element()).not.toBeDisabled());
  await unmount(instance);

  // Switching expanded PR details
  const pr2 = { ...samplePull, key: '86', title: 'Second PR' };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url.includes('/pull-requests?')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull, pr2], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  await page.getByRole('button', { name: 'Second PR' }).click();
  await expect.element(page.getByRole('button', { name: 'Implement cursor pagination' })).toHaveAttribute('aria-expanded', 'false');
  await expect.element(page.getByRole('button', { name: 'Second PR' })).toHaveAttribute('aria-expanded', 'true');
  await unmount(instance);

  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    let pollPhase: 'syncing' | 'unavailable' | 'done' = 'syncing';
    let pollReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
      pollReads += 1;
      if (pollPhase === 'syncing') return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      if (pollPhase === 'unavailable') return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null });
    }));
    instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
    await expect.element(page.getByText('Syncing contoso/catalog-api in the background…')).toBeVisible();
    pollPhase = 'unavailable';
    await vi.advanceTimersByTimeAsync(4_500);
    await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load pull requests for contoso/catalog-api.');
    pollPhase = 'done';
    await vi.advanceTimersByTimeAsync(4_500);
    await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
    expect(pollReads).toBeGreaterThanOrEqual(3);
  } finally {
    vi.useRealTimers();
    await unmount(instance!);
    instance = undefined;
  }

  // Multiple unsynced repos banner ("have not synced yet")
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
  }));
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByText(/contoso\/catalog-api, contoso\/web have not synced yet\./)).toBeVisible();
});
