import { afterEach, expect, it, vi } from 'vitest';
import { tracedFetch } from '../telemetry/fetch.js';
import { retireReads } from './shared-get.js';
import { beginRead } from './pending.js';

afterEach(() => {
  retireReads();
  vi.unstubAllGlobals();
});

it('lets one subscriber leave without cancelling another or sharing a consumed body', async () => {
  const response = Promise.withResolvers<Response>();
  const fetch = vi.fn((_input: string, _init: RequestInit) => response.promise);
  vi.stubGlobal('fetch', fetch);
  const read = (signal: AbortSignal) => tracedFetch('/api/connections', { signal });
  const leaving = beginRead(read);
  const first = beginRead(read);
  const second = beginRead(read);
  leaving.cancel();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(false);
  expect(await leaving.result).toMatchObject({ ok: false, error: { name: 'AbortError' } });
  response.resolve(Response.json({ items: [] }));
  for (const request of [first, second]) {
    const result = await request.result;
    if (!result.ok) throw result.error;
    expect(await result.value.json()).toEqual({ items: [] });
  }
  fetch.mockResolvedValueOnce(Response.json({ items: ['new'] }));
  await expect(read(new AbortController().signal).then((r) => r.json())).resolves.toEqual({ items: ['new'] });
});

it('cancels the last subscriber and prevents an old 401 from clearing the new owner', async () => {
  const old = Promise.withResolvers<Response>();
  const next = Promise.withResolvers<Response>();
  const fetch = vi.fn((_input: string, _init: RequestInit) => next.promise).mockReturnValueOnce(old.promise);
  vi.stubGlobal('fetch', fetch);
  const read = (signal: AbortSignal) => tracedFetch('/api/me', { signal });
  const first = beginRead(read);
  retireReads();
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true);
  const second = beginRead(read);
  old.resolve(new Response(null, { status: 401 }));
  expect(await first.result).toMatchObject({ ok: false, error: { name: 'AbortError' } });
  const third = beginRead(read);
  expect(fetch).toHaveBeenCalledTimes(2);
  second.cancel();
  third.cancel();
  expect(fetch.mock.calls[1]![1].signal?.aborted).toBe(true);
  await Promise.all([second.result, third.result]);
  next.resolve(Response.json({}));
});

it('never shares different filters, CSRF, setup, commands, cross-origin or custom-header requests', async () => {
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  const pair = (url: string, init = {}) => [1, 2].map(() => tracedFetch(url, { signal, ...init }));
  await Promise.all([
    ...pair('/api/settings/skills?archived=false'), ...pair('/api/settings/skills?archived=true'),
    ...pair('/api/auth/csrf'), ...pair('/api/setup/status'), ...pair('/api/runners', { method: 'POST' }),
    ...pair('/api/me', { headers: { Accept: 'application/json' } }), ...pair('https://elsewhere.invalid/api/me'),
  ]);
  expect(fetch).toHaveBeenCalledTimes(12);
});
