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
