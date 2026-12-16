import { tick, unmount } from 'svelte';
import { expect, it, vi } from 'vitest';
import { mountPortal } from './main.js';
import { getBrowserTelemetry } from './shell/telemetry/bootstrap/bootstrap.js';

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/__factory_desktop_ready') return new Response(null, { status: 204 });
    if (url === '/api/telemetry/config') {
      return Response.json({
        enabled: false,
        serviceName: 'software-factory-web',
        serviceVersion: '0.1.0',
        deploymentEnvironment: 'test',
        samplingRatio: 1,
        ingestPath: '/api/telemetry/ingest',
        flushIntervalMs: 2_000,
      });
    }
    return Response.json({ error: 'unavailable' }, { status: 503 });
  }));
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

it('bootstraps browser telemetry before mounting AppShell when enabled', async () => {
  const target = document.createElement('div');
  document.body.append(target);
  stubFetch();
  const app = mountPortal(target, { telemetry: true });
  try {
    const handle = getBrowserTelemetry();
    expect(handle).not.toBeNull();
    await handle?.ready;
    await tick();
    expect(target.querySelector('nav[aria-label="Factory"]')).not.toBeNull();
  } finally {
    if (app) await unmount(app);
    await getBrowserTelemetry()?.shutdown();
    vi.unstubAllGlobals();
    target.remove();
  }
});

it('forwards custom telemetry options when mounting the portal', async () => {
  const target = document.createElement('div');
  document.body.append(target);
  stubFetch();
  const app = mountPortal(target, { telemetry: { flushIntervalMs: 10_000 } });
  try {
    const handle = getBrowserTelemetry();
    expect(handle).not.toBeNull();
    await handle?.ready;
  } finally {
    if (app) await unmount(app);
    await getBrowserTelemetry()?.shutdown();
    vi.unstubAllGlobals();
    target.remove();
  }
});
