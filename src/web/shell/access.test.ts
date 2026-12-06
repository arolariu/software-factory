import { afterEach, expect, it, vi } from 'vitest';
import { accessCheckInterval, requestAccessCheck, startAccessChecks } from './access.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('posts an empty body for an all-connections check with the CSRF token', async () => {
  const fetchSpy = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-1' });
    return Response.json({ items: [] });
  });
  vi.stubGlobal('fetch', fetchSpy);
  const controller = new AbortController();
  const answer = await requestAccessCheck(null, controller.signal);
  expect(answer).toEqual({ items: [] });
  expect(fetchSpy).toHaveBeenNthCalledWith(1, '/api/auth/csrf', { signal: controller.signal });
  expect(fetchSpy).toHaveBeenNthCalledWith(2, '/api/access-checks', {
    method: 'POST',
    headers: { 'X-CSRF-Token': 'tok-1', 'Content-Type': 'application/json' },
    body: '{}',
    signal: controller.signal,
  });
});

it('posts connectionId when checking one connection', async () => {
  const fetchSpy = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-2' });
    return Response.json({ items: [{ id: 'c' }] });
  });
  vi.stubGlobal('fetch', fetchSpy);
  const controller = new AbortController();
  const answer = await requestAccessCheck('c', controller.signal);
  expect(answer).toEqual({ items: [{ id: 'c' }] });
  expect(fetchSpy).toHaveBeenNthCalledWith(2, '/api/access-checks', expect.objectContaining({
    method: 'POST',
    body: '{"connectionId":"c"}',
  }));
});

it('runs at 0 and every 600,000 ms, skips while a run is pending, and stops after stop()', async () => {
  vi.useFakeTimers();
  let pending: (() => void) | null = null;
  const run = vi.fn(() => new Promise<void>((resolve) => { pending = resolve; }));
  const stop = startAccessChecks(run);
  expect(run).toHaveBeenCalledTimes(1);
  // Advancing while the first run is still pending must not overlap.
  await vi.advanceTimersByTimeAsync(accessCheckInterval);
  expect(run).toHaveBeenCalledTimes(1);
  // Finishing the first run lets the next interval tick run.
  pending!();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(accessCheckInterval);
  expect(run).toHaveBeenCalledTimes(2);
  pending!();
  await Promise.resolve();
  stop();
  await vi.advanceTimersByTimeAsync(accessCheckInterval * 3);
  expect(run).toHaveBeenCalledTimes(2);
});

it('recovers after a rejected run and continues polling on the next interval', async () => {
  vi.useFakeTimers();
  let calls = 0;
  const run = vi.fn(async () => {
    calls += 1;
    if (calls === 1) throw new Error('transient');
  });
  const stop = startAccessChecks(run);
  await Promise.resolve();
  await Promise.resolve();
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(accessCheckInterval);
  expect(run).toHaveBeenCalledTimes(2);
  stop();
});
