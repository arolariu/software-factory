import { tick, unmount } from 'svelte';
import { expect, it, vi } from 'vitest';
import { mountPortal, publishMountedReadiness } from './main.js';

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
    String(input) === '/__factory_desktop_ready'
      ? new Response(null, { status: 204 })
      : Response.json({ error: 'unavailable' }, { status: 503 })
  )));
}

it('mounts the initial portal only where the static entry provides a root', async () => {
  expect(mountPortal(null)).toBeUndefined();
  const target = document.createElement('div');
  document.body.append(target);
  stubFetch();
  const app = mountPortal(target);
  try {
    expect(target.getAttribute('data-factory-app-ready')).toBeNull();
    await tick();
    expect(target.querySelector('nav[aria-label="Factory"]')).not.toBeNull();
    await vi.waitFor(() => {
      expect(target.getAttribute('data-factory-app-ready')).toBe('true');
    });
    expect(fetch).toHaveBeenCalledWith('/__factory_desktop_ready', expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining('factory-dom-ready'),
    }));
  } finally {
    if (app) await unmount(app);
    vi.unstubAllGlobals();
    target.remove();
  }
});

it('waits for mounted portal content before publishing desktop readiness', async () => {
  const target = document.createElement('div');
  document.body.append(target);
  stubFetch();
  try {
    const readiness = publishMountedReadiness(target);
    await tick();
    target.append(document.createElement('main'));
    await readiness;
    await vi.waitFor(() => {
      expect(target.getAttribute('data-factory-app-ready')).toBe('true');
    });
    expect(fetch).toHaveBeenCalledWith('/__factory_desktop_ready', expect.objectContaining({
      method: 'POST',
    }));
  } finally {
    vi.unstubAllGlobals();
    target.remove();
  }
});

it('retries transient desktop readiness publication failures', async () => {
  const target = document.createElement('main');
  target.append(document.createElement('div'));
  const response = new Response(null, { status: 204 });
  vi.stubGlobal('fetch', vi.fn()
    .mockRejectedValueOnce(new TypeError('connection not ready'))
    .mockImplementationOnce(async (_input, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return response;
    }));
  try {
    await publishMountedReadiness(target);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(target.getAttribute('data-factory-app-ready')).toBe('true');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('publishes desktop readiness without AbortSignal.timeout support', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('AbortSignal', class LegacyAbortSignal {});
  const target = document.createElement('main');
  target.append(document.createElement('div'));
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
  try {
    const readiness = publishMountedReadiness(target);
    await vi.runAllTimersAsync();
    await readiness;
    expect(fetch).toHaveBeenCalledOnce();
    expect(target.getAttribute('data-factory-app-ready')).toBe('true');
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('stops when the desktop readiness endpoint is absent', async () => {
  const target = document.createElement('main');
  target.append(document.createElement('div'));
  vi.stubGlobal('fetch', vi.fn(async () => (
    new Response(null, { status: 404 })
  )));
  try {
    await publishMountedReadiness(target);
    expect(fetch).toHaveBeenCalledOnce();
    expect(target.getAttribute('data-factory-app-ready')).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});
