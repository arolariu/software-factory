import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import GitHubCache from './GitHubCache.svelte';

function render() {
  const target = document.createElement('div');
  document.body.append(target);
  const app = mount(GitHubCache, { target, props: { id: 'one', generation: 1, busy: false } });
  return async () => { await unmount(app); target.remove(); };
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('notices a background refresh while the settings panel stays open without starting another download', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let state = 'idle';
  const methods: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    methods.push(init?.method ?? 'GET');
    return Response.json({ generation: 1, state, information: 'absent' });
  });
  const dispose = render();
  try {
    await vi.waitFor(() => expect(page.getByRole('button', { name: 'Download repository' }).query()).not.toBeNull());
    state = 'ready';
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(page.getByRole('button', { name: 'Refresh local copy' }).query()).not.toBeNull());
    expect(methods).toEqual(['GET', 'GET']);
  } finally { await dispose(); }
  await vi.advanceTimersByTimeAsync(30_000);
  expect(methods).toHaveLength(2);
});

it.each(['response', 'error'])('stops polling even if a late %s arrives after leaving Settings', async outcome => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending = Promise.withResolvers<Response>();
  let signal: AbortSignal | null | undefined;
  let reads = 0;
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    if (++reads === 1) return Response.json({ generation: 1, state: 'idle' });
    signal = init?.signal;
    return pending.promise;
  });
  const dispose = render();
  try {
    await vi.waitFor(() => expect(page.getByRole('button', { name: 'Download repository' }).query()).not.toBeNull());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signal?.aborted).toBe(false);
  } finally { await dispose(); }
  expect(signal?.aborted).toBe(true);
  if (outcome === 'response') {
    const response = Response.json({ generation: 1, state: 'preparing' });
    pending.resolve(response);
    await vi.waitFor(() => expect(response.bodyUsed).toBe(true));
  } else pending.reject(signal?.reason);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reads).toBe(2);
});

it('keeps the verified branch, commit and age visible while retrying a failed refresh', async () => {
  const verified = { branch: 'stable', sha: 'a'.repeat(40), verifiedAt: Date.now() - 5 * 86_400_000 };
  let refreshing = false;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (init?.method === 'POST') {
      refreshing = true;
      return Response.json({ generation: 1, state: 'preparing', verified });
    }
    return Response.json(refreshing
      ? { generation: 1, state: 'ready', verified: { ...verified, sha: 'b'.repeat(40), verifiedAt: Date.now() } }
      : { generation: 1, state: 'failed', problem: 'NETWORK', verified });
  });
  const dispose = render();
  try {
    const status = page.getByRole('status');
    await expect.element(status).toMatchTextContent(/stale.*network/i);
    await expect.element(page.getByText('stable')).toBeVisible();
    await expect.element(page.getByText('aaaaaaaa')).toHaveAttribute('aria-description', verified.sha);
    await expect.element(page.getByText(/5 days ago/)).toBeVisible();
    expect(document.querySelector('time')?.dateTime).toBe(new Date(verified.verifiedAt).toISOString());
    await page.getByRole('button', { name: 'Retry download' }).click();
    await expect.element(status).toMatchTextContent(/refreshing/i);
    await expect.element(page.getByText('aaaaaaaa')).toBeVisible();
    await expect.element(page.getByText('bbbbbbbb')).toHaveAttribute('aria-description', 'b'.repeat(40));
    await expect.element(status).toMatchTextContent(/ready/i);
    await expect.element(page.getByText('aaaaaaaa')).not.toBeInTheDocument();
  } finally { await dispose(); }
});

it('distinguishes source readiness from a failed index download and polls the retry locally', async () => {
  let started = false;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (!url.endsWith('/github-cache')) throw new Error('Not a cache request');
    if (init?.method === 'POST') {
      started = init.body === '{"generation":1}';
      return Response.json({ generation: 1, state: 'preparing', information: 'unknown' });
    }
    return Response.json({ generation: 1, state: 'ready', information: started ? 'ready' : 'failed' });
  });
  const dispose = render();
  try {
    await page.getByRole('button', { name: 'Retry download' }).click();
    await expect.element(page.getByText(/Downloading Git history/)).toBeVisible();
    await expect.element(page.getByText(/Ready with index branch/)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Refresh local copy' })).toBeVisible();
  } finally { await dispose(); }
});

it.each([
  [{ generation: 1, state: 'idle' }, 'Download repository'],
  [{ generation: 1, state: 'ready', information: 'absent' }, 'Refresh local copy'],
  [{ generation: 1, state: 'failed' }, 'Check Git, network'],
  [{ generation: 1, state: 'failed', problem: 'FETCH_FAILED' }, 'Check Git, network'],
  [{ generation: 1, state: 'failed', problem: 'CACHE_FULL' }, '2 GiB'],
  [{ generation: 1, state: 'failed', problem: 'RATE_LIMITED' }, 'rate limit'],
  [{ generation: 1, state: 'failed', problem: 'SOURCE_CHANGED' }, 'default branch'],
  [{ generation: 1, state: 'failed', problem: 'PROVIDER_UNAVAILABLE' }, 'GitHub is unavailable'],
  [{ generation: 1, state: 'idle' }, 'No local copy available'],
  [{ generation: 2, state: 'ready' }, 'Reload Settings'],
  [null, 'Could not check the local copy'],
] as const)('keeps recovery scoped to the active generation: %s', async (body, text) => {
  vi.stubGlobal('fetch', async () => Response.json(body, { status: body ? 200 : 503 }));
  const dispose = render();
  try { await expect.element(page.getByText(text, { exact: false })).toBeVisible(); } finally { await dispose(); }
});
