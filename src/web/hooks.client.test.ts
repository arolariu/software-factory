import { expect, it, vi } from 'vitest';
import { init } from './hooks.client.js';
import { getBrowserTelemetry } from './shell/telemetry/bootstrap/bootstrap.js';

it('starts browser telemetry before portal reads and honors disabled collection', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    enabled: false, serviceName: 'software-factory-web', serviceVersion: '0.1.0',
    deploymentEnvironment: 'test', samplingRatio: 1, ingestPath: '/api/telemetry/ingest', flushIntervalMs: 2_000,
  })));
  try {
    init();
    const handle = getBrowserTelemetry();
    expect(handle).not.toBeNull();
    await handle?.ready;
    expect(handle?.enabled).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    await getBrowserTelemetry()?.shutdown();
    vi.unstubAllGlobals();
  }
});
