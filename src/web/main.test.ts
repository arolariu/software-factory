import { tick, unmount } from 'svelte';
import { expect, it, vi } from 'vitest';
import { mountPortal } from './main.js';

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
    await tick();
    await new Promise((resolve) => window.setTimeout(resolve, 50));
    expect(target.querySelector('nav[aria-label="Factory"]')).not.toBeNull();
    expect(fetch).not.toHaveBeenCalledWith(
      '/__factory_desktop_ready',
      expect.anything(),
    );
  } finally {
    if (app) await unmount(app);
    vi.unstubAllGlobals();
    target.remove();
  }
});
