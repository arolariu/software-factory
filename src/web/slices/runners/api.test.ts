import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelRunnerCopilotGrant,
  cancelRunnerPairing,
  completeRunnerCopilotGrant,
  createRunnerPairing,
  readRunnerCopilotGrant,
  readRunnerPairing,
  readRunners,
  RunnerApiError,
  startRunnerCopilotGrant,
  unpairRunner,
  updateByocSettings,
  updateRunner,
} from './api.js';
import { RUNNERS_TELEMETRY_COMPONENT } from './constants.js';
import { getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import type { TelemetryConfigResponse } from '../../../shared/core/telemetry-schemas.js';

const RUNNER_ID = '11111111-1111-4111-8111-111111111111';
const PAIRING_ID = '22222222-2222-4222-8222-222222222222';
const FLOW_ID = '33333333-3333-4333-8333-333333333333';

const sampleRunner = {
  id: RUNNER_ID,
  name: 'build-box-1',
  publicKey: 'pk-abc',
  platform: 'windows' as const,
  arch: 'x64' as const,
  version: '0.1.0',
  state: 'paired' as const,
  isDefault: true,
  online: true,
  linkPath: 'direct' as const,
  capacity: 4,
  runningSessions: 1,
  parkedSessions: 0,
  copilotGrantState: 'active' as const,
  activeCopilotFlow: null,
  lastHeartbeatAt: 1_700_000_000_000,
  createdAt: 1_699_000_000_000,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runners slice api', () => {
  it('exports RUNNERS_TELEMETRY_COMPONENT from constants.ts', () => {
    expect(RUNNERS_TELEMETRY_COMPONENT).toBe('RunnersPage');
  });

  it('reads runners with GET /api/runners and passes abort signal', async () => {
    const payload = {
      gateway: { state: 'ready', reason: null, endpointId: 'abcdef0123456789', directAddresses: ['127.0.0.1:41234'], relayUrl: null },
      settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
      runners: [sampleRunner],
    };
    const fetchMock = vi.fn(async () => Response.json(payload));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    const result = await readRunners(controller.signal);

    expect(result).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledWith('/api/runners', { signal: controller.signal });
  });

  it('creates, reads, and cancels runner pairings with CSRF and empty JSON body on POST', async () => {
    const created = { pairingId: PAIRING_ID, ticket: 'sf-pair-1.abc', expiresAt: 1_700_000_600_000 };
    const status = { pairingId: PAIRING_ID, state: 'waiting', expiresAt: 1_700_000_600_000, runnerId: null };
    const calls: [string, RequestInit | undefined][] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-1' });
      if (url === '/api/runners/pairings' && init?.method === 'POST') return Response.json(created, { status: 201 });
      if (url === `/api/runners/pairings/${PAIRING_ID}` && !init?.method) return Response.json(status);
      if (url === `/api/runners/pairings/${PAIRING_ID}` && init?.method === 'DELETE') return new Response(null, { status: 204 });
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${url}`);
    }));

    expect(await createRunnerPairing()).toEqual(created);
    expect(await readRunnerPairing(PAIRING_ID)).toEqual(status);
    expect(await cancelRunnerPairing(PAIRING_ID)).toBeUndefined();

    expect(calls[0]?.[0]).toBe('/api/auth/csrf');
    expect(calls[1]).toEqual([
      '/api/runners/pairings',
      {
        method: 'POST',
        headers: { 'X-CSRF-Token': 'csrf-1', 'Content-Type': 'application/json' },
        body: '{}',
      },
    ]);
    expect(calls[2]?.[0]).toBe(`/api/runners/pairings/${PAIRING_ID}`);
    expect(calls[3]?.[0]).toBe('/api/auth/csrf');
    expect(calls[4]).toEqual([
      `/api/runners/pairings/${PAIRING_ID}`,
      {
        method: 'DELETE',
        headers: { 'X-CSRF-Token': 'csrf-1' },
      },
    ]);
  });

  it('starts, polls, completes, and cancels runner Copilot grant flows', async () => {
    const started = {
      flowId: FLOW_ID,
      expiresAt: 1_700_000_900_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'ABCD-1234' },
    };
    const calls: [string, RequestInit | undefined][] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-2' });
      if (url === `/api/runners/${RUNNER_ID}/copilot-grant` && init?.method === 'POST') return Response.json(started);
      if (url === `/api/runners/${RUNNER_ID}/copilot-grant/${FLOW_ID}` && !init?.method) return Response.json({ state: 'ready' });
      if (url === `/api/runners/${RUNNER_ID}/copilot-grant/${FLOW_ID}/complete` && init?.method === 'POST') return Response.json(sampleRunner);
      if (url === `/api/runners/${RUNNER_ID}/copilot-grant/${FLOW_ID}` && init?.method === 'DELETE') return new Response(null, { status: 204 });
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${url}`);
    }));

    expect(await startRunnerCopilotGrant(RUNNER_ID)).toEqual(started);
    expect(await readRunnerCopilotGrant(RUNNER_ID, FLOW_ID)).toEqual({ state: 'ready' });
    expect(await completeRunnerCopilotGrant(RUNNER_ID, FLOW_ID)).toEqual(sampleRunner);
    expect(await cancelRunnerCopilotGrant(RUNNER_ID, FLOW_ID)).toBeUndefined();

    expect(calls[1]).toEqual([
      `/api/runners/${RUNNER_ID}/copilot-grant`,
      {
        method: 'POST',
        headers: { 'X-CSRF-Token': 'csrf-2', 'Content-Type': 'application/json' },
        body: '{}',
      },
    ]);
    expect(calls[4]).toEqual([
      `/api/runners/${RUNNER_ID}/copilot-grant/${FLOW_ID}/complete`,
      {
        method: 'POST',
        headers: { 'X-CSRF-Token': 'csrf-2', 'Content-Type': 'application/json' },
        body: '{}',
      },
    ]);
    expect(calls[6]).toEqual([
      `/api/runners/${RUNNER_ID}/copilot-grant/${FLOW_ID}`,
      {
        method: 'DELETE',
        headers: { 'X-CSRF-Token': 'csrf-2' },
      },
    ]);
  });

  it('updates runner, unpairs runner, and updates BYOC settings with CSRF', async () => {
    const settingsReply = { version: 2, relayMode: 'url', relayUrl: 'https://relay.example.com', accountSessionLimit: 6 };
    const unpairedReply = { runnerId: RUNNER_ID, state: 'unpaired' };
    const calls: [string, RequestInit | undefined][] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-3' });
      if (url === `/api/runners/${RUNNER_ID}` && init?.method === 'PATCH') return Response.json({ ...sampleRunner, name: 'renamed' });
      if (url === `/api/runners/${RUNNER_ID}` && init?.method === 'DELETE') return Response.json(unpairedReply);
      if (url === '/api/settings/byoc' && init?.method === 'PATCH') return Response.json(settingsReply);
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${url}`);
    }));

    expect(await updateRunner(RUNNER_ID, { name: 'renamed' })).toEqual({ ...sampleRunner, name: 'renamed' });
    expect(await unpairRunner(RUNNER_ID)).toEqual(unpairedReply);
    expect(await updateByocSettings({ version: 1, relayMode: 'url', relayUrl: 'https://relay.example.com', accountSessionLimit: 6 }))
      .toEqual(settingsReply);

    expect(calls[1]).toEqual([
      `/api/runners/${RUNNER_ID}`,
      {
        method: 'PATCH',
        headers: { 'X-CSRF-Token': 'csrf-3', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'renamed' }),
      },
    ]);
    expect(calls[3]).toEqual([
      `/api/runners/${RUNNER_ID}`,
      {
        method: 'DELETE',
        headers: { 'X-CSRF-Token': 'csrf-3' },
      },
    ]);
    expect(calls[5]).toEqual([
      '/api/settings/byoc',
      {
        method: 'PATCH',
        headers: { 'X-CSRF-Token': 'csrf-3', 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: 1, relayMode: 'url', relayUrl: 'https://relay.example.com', accountSessionLimit: 6 }),
      },
    ]);
  });

  it('parses RFC 7807 problem payloads and non-JSON error responses into RunnerApiError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      type: 'about:blank',
      title: 'Instance settings have changed',
      status: 409,
      code: 'SETTINGS_CHANGED',
      requestId: 'req-1',
      fields: [{ field: 'relayUrl', code: 'URL_INVALID' }],
    }), { status: 409, headers: { 'Content-Type': 'application/problem+json' } })));

    await expect(readRunners()).rejects.toMatchObject({
      name: 'RunnerApiError',
      status: 409,
      code: 'SETTINGS_CHANGED',
      title: 'Instance settings have changed',
      fields: [{ field: 'relayUrl', code: 'URL_INVALID' }],
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('Bad Gateway', { status: 502, statusText: 'Bad Gateway' })));
    let caught: unknown;
    try {
      await createRunnerPairing();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RunnerApiError);
    expect(caught).toMatchObject({
      status: 502,
      code: '',
      title: 'Bad Gateway',
      fields: [],
    });

    const fallbackError = new RunnerApiError(500, '', '');
    expect(fallbackError.message).toBe('Request failed (500)');

    vi.stubGlobal('fetch', vi.fn(async () => new Response('plain', { status: 500, statusText: '' })));
    await expect(readRunners()).rejects.toMatchObject({
      status: 500,
      code: '',
      title: 'HTTP 500',
    });
  });
});


describe('runners api tracedFetch integration', () => {
  afterEach(async () => {
    const stray = getBrowserTelemetry();
    if (stray) await stray.shutdown();
    vi.unstubAllGlobals();
  });

  it('propagates W3C traceparent headers through readRunners and updateByocSettings', async () => {
    const enabledConfig: TelemetryConfigResponse = {
      enabled: true,
      serviceName: 'software-factory-web',
      serviceVersion: '0.1.0',
      deploymentEnvironment: 'test',
      samplingRatio: 1,
      ingestPath: '/api/telemetry/ingest',
      flushIntervalMs: 60_000,
    };
    const seen = new Map<string, string | null>();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(enabledConfig);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-runners-trace' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      seen.set(`${(init?.method ?? 'GET').toUpperCase()} ${url}`, new Headers(init?.headers).get('traceparent'));
      if (url === '/api/runners') {
        return Response.json({
          gateway: { state: 'ready', reason: null, endpointId: 'ep-1', directAddresses: [], relayUrl: null },
          settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
          runners: [],
        });
      }
      if (url === '/api/settings/byoc' && init?.method === 'PATCH') {
        return Response.json({ version: 2, relayMode: 'none', relayUrl: null, accountSessionLimit: 4 });
      }
      return Response.json({});
    }));

    const handle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await handle.ready;

    const controller = new AbortController();
    await readRunners(controller.signal);
    await updateByocSettings({ version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 4 }, controller.signal);

    expect(seen.get('GET /api/runners')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(seen.get('PATCH /api/settings/byoc')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    await handle.shutdown();
  });
});
