import { expect, it, vi } from 'vitest';
import { handleError, init } from './hooks.client.js';
import { getBrowserTelemetry } from './shell/telemetry/bootstrap/bootstrap.js';

it('preserves safe error statuses without echoing request data or a failed chunk URL', async () => {
  const event = { params: {}, route: { id: null }, url: new URL('/missing?query=private', location.href) };
  const framework = await handleError({ event, kind: 'framework', error: { status: 404, message: 'private' } });
  const unknown = await handleError({ event, kind: 'unknown', error: new Error('private') });
  expect(framework).toMatchObject({ status: 404 });
  expect(unknown).toMatchObject({ status: 500 });
  expect(JSON.stringify([framework, unknown])).not.toContain('private');
});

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
