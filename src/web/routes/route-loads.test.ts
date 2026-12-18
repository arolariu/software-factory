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
