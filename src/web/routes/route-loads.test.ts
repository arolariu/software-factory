import { afterEach, expect, it, vi } from 'vitest';
import { mount, unmount } from 'svelte';
import { page } from 'vitest/browser';
import Portal from './Portal.test-helper.svelte';
import { load as runs } from './runs/+page.js';
import { load as run } from './runs/[runId=opaque]/+page.js';

const original = location.href;
let instance: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  history.replaceState(null, '', original);
  vi.unstubAllGlobals();
});

it('starts the list and detail as independent reads and declares narrow invalidation keys', async () => {
  const depends = vi.fn();
  const transport = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal('fetch', transport);
  const list = runs({ depends }).read;
  const detail = run({ depends, params: { runId: 'run:1' } }).read;
  expect(depends.mock.calls).toEqual([['factory:runs'], ['factory:run']]);
  expect(transport).toHaveBeenCalledWith('/api/runs?range=30d', expect.anything());
  expect(transport).toHaveBeenCalledWith('/api/runs/run%3A1', expect.anything());
  await expect(list.result).resolves.toMatchObject({ ok: false, error: { status: 401 } });
  await expect(detail.result).resolves.toMatchObject({ ok: false, error: { status: 401 } });
});

it.each([
  ['overview', '/api/runs?range=7d&repoId=ra'],
  ['insights', '/api/insights?range=7d&repoId=ra'],
])('loads only the requested scope and retries the %s dependency once', async (route, url) => {
  const depends = vi.fn();
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    if (/^\/api\/(?:runs|insights)\?/.test(input)) {
      urls.push(input);
      if (urls.length === 1) return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 401 });
  });
  history.replaceState(null, '', `/${route}?repo=ra`);
  instance = mount(Portal, { target: document.body, props: { depends } });
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByRole('region', { name: 'Sign in required' })).toBeVisible();
  expect(urls).toEqual([url, url]);
  expect(depends.mock.calls).toEqual([[`factory:${route}`], [`factory:${route}`]]);
});

it.each([['issues', 'factory:issues'], ['pull-requests', 'factory:pulls']])(
  'refreshes only the selected %s queue when switching to Closed', async (route, key) => {
    const depends = vi.fn();
    const states: string[] = [];
    const items = [{ id: 'c1', repoId: 'r1', access: 'checked', provider: 'github', name: 'org/one',
      repositoryUrl: 'https://github.com/org/one', accountLabel: 'owner', host: 'github.com', state: 'connected' }];
    vi.stubGlobal('fetch', async (input: string) => {
      if (input === '/api/connections' || input === '/api/access-checks') return Response.json({ items });
      if (input.startsWith(`/api/connections/c1/${route}?`)) {
        states.push(new URL(input, location.href).searchParams.get('state')!);
        return Response.json({ items: [], nextCursor: null, fetchedAt: null, freshness: 'current' });
      }
      return new Response(null, { status: 401 });
    });
    history.replaceState(null, '', `/${route}?repo=r1`);
    instance = mount(Portal, { target: document.body, props: { depends } });
    await vi.waitFor(() => expect(states).toHaveLength(1));
    await page.getByRole('button', { name: 'Closed', exact: true }).click();
    await vi.waitFor(() => expect(states).toEqual([route === 'issues' ? 'open' : 'active', 'closed']));
    expect(depends.mock.calls).toEqual([[key], [key]]);
  },
);

it('allows refreshing the workbench after access is lost while loading a cursor', async () => {
  const depends = vi.fn();
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections' || url === '/api/access-checks') return Response.json({
      items: [{ id: 'r.1', name: 'Factory', repoId: 'r1', access: 'checked', provider: 'github', state: 'connected' }],
    });
    if (url.startsWith('/api/connections/r.1/runs?')) return Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 });
    if (url.startsWith('/api/connections/r.1/issues?')) {
      requests.push(url);
      if (url.endsWith('&cursor=next')) return new Response(null, { status: 403 });
      return Response.json({ items: [{ key: '42', title: 'Review work', assignees: [], launch: { available: true } }],
        freshness: 'current', nextCursor: 'next', fetchedAt: null });
    }
    return new Response(null, { status: 401 });
  });
  history.replaceState(null, '', '/connections/r.1/tasks?state=closed');
  instance = mount(Portal, { target: document.body, props: { depends } });
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect.element(page.getByText(/Repository access was denied/)).toBeVisible();
  expect(page.getByText('Review work').elements()).toHaveLength(0);
  const refresh = page.getByRole('button', { name: 'Refresh list' });
  await expect.element(refresh).toBeEnabled();
  await refresh.click();
  await expect.element(page.getByText('Review work')).toBeVisible();
  const first = '/api/connections/r.1/issues?state=closed';
  expect(requests).toEqual([first, `${first}&cursor=next`, first]);
  expect(depends.mock.calls).toEqual([['factory:workbench'], ['factory:workbench']]);
});

it('keeps status filtering local and retires session details on an unauthorized refresh', async () => {
  const depends = vi.fn();
  let reports = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/active-sessions' && ++reports === 1) return Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', sessionId: 'a', owner: { kind: 'task', taskId: 'a' },
        workItemKey: '7', title: 'Factory task', state: 'waiting_input', issueUrl: null }],
    });
    if (url === '/api/tasks/a') return Response.json({ task: { state: 'waiting_input' }, pendingQuestion: { text: 'Which file?' } });
    return new Response(null, { status: 401 });
  });
  history.replaceState(null, '', '/active-sessions');
  instance = mount(Portal, { target: document.body, props: { depends } });
  await page.getByRole('button', { name: 'Needs your answer 1' }).click();
  await page.getByRole('button', { name: 'View task' }).click();
  await expect.element(page.getByText('Which file?')).toBeVisible();
  expect(reports).toBe(1);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByText(/Access to this view is no longer authorized/)).toBeVisible();
  expect(page.getByText('Which file?').elements()).toHaveLength(0);
  expect(reports).toBe(2);
  expect(depends.mock.calls).toEqual([['factory:active-sessions'], ['factory:active-sessions']]);
});

it('loads setup once, reusing the settled signed-out layout without asking for owner settings', async () => {
  const depends = vi.fn();
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    requests.push(url);
    if (url === '/api/setup/status') return Response.json({
      state: 'unclaimed', paired: false, pairingAvailable: true, signInAvailable: false,
    });
    return new Response(null, { status: 401 });
  });
  history.replaceState(null, '', '/setup');
  instance = mount(Portal, { target: document.body, props: { depends } });
  await page.getByLabelText('Host pairing code').fill('fixture');
  await expect.element(page.getByRole('button', { name: 'Pair this browser' })).toBeEnabled();
  expect(requests.filter((url) => url === '/api/me' || url === '/api/setup/status')).toEqual(['/api/me', '/api/setup/status']);
  expect(requests).not.toContain('/api/settings/instance');
  expect(requests).not.toContain('/api/authorization/flows');
  expect(depends.mock.calls).toEqual([['factory:settings']]);
});

it('retries a runner read without creating a pairing or a Copilot approval', async () => {
  const depends = vi.fn();
  let loads = 0;
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') writes.push(url);
    if (url !== '/api/runners') return new Response(null, { status: 401 });
    if (++loads === 1) return new Response(null, { status: 503 });
    return Response.json({
      gateway: { state: 'ready', reason: null, endpointId: null, directAddresses: [], relayUrl: null },
      settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 }, runners: [],
    });
  });
  history.replaceState(null, '', '/settings/runners');
  instance = mount(Portal, { target: document.body, props: { depends } });
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Add runner' })).toBeEnabled();
  expect(writes).toEqual([]);
  expect(loads).toBe(2);
  expect(depends.mock.calls).toEqual([['factory:runners'], ['factory:runners']]);
});

it('loads Jobs once through its alias without starting a Sync after a failed read', async () => {
  const depends = vi.fn();
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.startsWith('/api/jobs')) {
      requests.push(url);
      return Response.json({ title: 'Jobs offline' }, { status: 503 });
    }
    return new Response(null, { status: 401 });
  });
  history.replaceState(null, '', '/settings/jobs');
  instance = mount(Portal, { target: document.body, props: { depends } });
  await expect.element(page.getByText('Jobs offline')).toBeVisible();
  expect(requests).toEqual(['/api/jobs']);
  expect(depends.mock.calls).toEqual([['factory:jobs']]);
});

it('retries a failed route once and does not refetch it on mount', async () => {
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/runs?range=30d' && ++reads === 1) return new Response(null, { status: 503 });
    return new Response(null, { status: 401 });
  });
  history.replaceState(null, '', '/runs');
  instance = mount(Portal, { target: document.body });
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByRole('region', { name: 'Sign in required' })).toBeVisible();
  expect(reads).toBe(2);
});
