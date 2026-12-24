import { afterEach, expect, it, vi } from 'vitest';
import { tracedFetch } from '../telemetry/fetch.js';
import { readPortal } from './client.js';
import { retireReads, supersedeGet } from './shared-get.js';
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

it.each(['last subscriber', 'session'] as const)('cancels a stalled response body on loss of the %s', async (reason) => {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(stream.readable));
  vi.stubGlobal('fetch', fetch);
  const read = (signal: AbortSignal) => readPortal('/api/connections', signal);
  const first = beginRead(read);
  const second = beginRead(read);
  await writer.write(new TextEncoder().encode('{"items":'));
  const transport = fetch.mock.calls[0]![1].signal!;
  first.cancel();
  expect(transport.aborted).toBe(false);
  if (reason === 'session') retireReads();
  else second.cancel();
  expect(transport.aborted).toBe(true);
  await expect(Promise.all([first.result, second.result])).resolves.toMatchObject([
    { ok: false, error: { name: 'AbortError' } }, { ok: false, error: { name: 'AbortError' } },
  ]);
  await writer.close();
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

it('retires both pre-write and post-write transports on session loss', async () => {
  const requests: AbortSignal[] = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    requests.push(init.signal!);
    return new Promise<Response>((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  });
  const read = (signal: AbortSignal) => tracedFetch('/api/settings/plugins', { signal });
  const before = beginRead(read);
  supersedeGet('/api/settings/plugins');
  const after = beginRead(read);
  expect(requests.map((signal) => signal.aborted)).toEqual([false, false]);
  retireReads();
  expect(requests.map((signal) => signal.aborted)).toEqual([true, true]);
  await expect(Promise.all([before.result, after.result])).resolves.toMatchObject([{ ok: false }, { ok: false }]);
});

it('never shares different filters, CSRF, setup, commands, cross-origin or custom-header requests', async () => {
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  const pair = (url: string, init = {}) => [1, 2].map(() => tracedFetch(url, { signal, ...init }));
  await Promise.all([
    ...pair('/api/settings/skills?archived=false'), ...pair('/api/settings/skills?archived=true'),
    ...pair('/api/auth/csrf'), ...pair('/api/setup/status'), ...pair('/api/settings/plugins', { method: 'POST' }),
    ...pair('/api/me', { headers: { Accept: 'application/json' } }), ...pair('https://elsewhere.invalid/api/me'),
  ]);
  expect(fetch).toHaveBeenCalledTimes(12);
});
