import { tick, unmount } from 'svelte';
import { expect, it, vi } from 'vitest';
import { mountPortal } from './main.js';

it('mounts the initial portal only where the static entry provides a root', async () => {
  expect(mountPortal(null)).toBeUndefined();
  const target = document.createElement('div');
  document.body.append(target);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ revision: null, builtAt: null, runUrl: null })));
  const app = mountPortal(target);
  try {
    expect(target.getAttribute('data-factory-app-ready')).toBeNull();
    await tick();
    expect(target.querySelector('nav[aria-label="Factory"]')).not.toBeNull();
    expect(target.getAttribute('data-factory-app-ready')).toBe('true');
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
