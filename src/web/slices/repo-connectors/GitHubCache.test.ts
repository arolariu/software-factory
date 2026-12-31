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
afterEach(() => vi.unstubAllGlobals());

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

it.each(['late reply', 'aborted fetch'])('retires a retry when the owner closes the panel: %s', async outcome => {
  const retry = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (init?.method === 'POST') {
      started.resolve(init.signal);
      return retry.promise;
    }
    return Response.json({ generation: 1, state: 'ready', information: 'failed' });
  });
  const close = render();
  const button = page.getByRole('button', { name: 'Retry download' });
  await button.click();
  const signal = await started.promise;
  await expect.element(button).toBeDisabled();
  await close();
  expect(signal?.aborted).toBe(true);
  const dispose = render();
  try {
    if (outcome === 'late reply') retry.resolve(Response.json({ generation: 1, state: 'preparing', information: 'unknown' }));
    else retry.reject(new DOMException('Interrupted', 'AbortError'));
    await expect.element(button).toBeEnabled();
    await expect.element(page.getByText(/Source ready/)).toBeVisible();
  } finally { await dispose(); }
});

it.each([
  [{ generation: 1, state: 'idle' }, 'Not verified'],
  [{ generation: 1, state: 'idle' }, 'Download repository'],
  [{ generation: 1, state: 'ready', information: 'absent' }, 'Refresh local copy'],
  [{ generation: 1, state: 'failed', problem: 'FETCH_FAILED' }, 'Check Git, network'],
  [{ generation: 2, state: 'ready' }, 'Reload Repositories'],
  [null, 'Could not check the local copy'],
] as const)('keeps recovery scoped to the active generation: %s', async (body, text) => {
  vi.stubGlobal('fetch', async () => Response.json(body, { status: body ? 200 : 503 }));
  const dispose = render();
  try { await expect.element(page.getByText(text, { exact: false })).toBeVisible(); } finally { await dispose(); }
});
