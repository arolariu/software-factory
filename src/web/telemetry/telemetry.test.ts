import { SpanStatusCode, trace } from '@opentelemetry/api';
import { mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { BrowserIngestRecord, TelemetryConfigResponse } from '../../shared/api/telemetry-schemas.js';
import AppShell from '../AppShell.svelte';
import { readPortal } from '../portal-read.js';
import { listJobs } from '../jobs/jobs-client.js';
import { loadFactoryCatalogs } from '../jobs/jobs-model.js';
import JobsPage from '../jobs/JobsPage.svelte';
import { openRunActivityStream } from '../runs/activity-client.js';
import RunLaunch from '../runs/RunLaunch.svelte';
import RunView from '../runs/RunView.svelte';
import { sendStore } from '../settings/capability-client.js';
import { readRunners, updateByocSettings } from '../settings/runners-client.js';
import RunnersPage from '../settings/RunnersPage.svelte';
import { shellContext } from '../shell/context.js';
import { createNavigation } from '../shell/navigation.svelte.js';
import Workbench from '../Workbench.svelte';
import InsightsPage from '../insights/InsightsPage.svelte';
import { trackAction } from './actions.js';
import { getBrowserTelemetry, initBrowserTelemetry, type BrowserTelemetryHandle } from './bootstrap.js';
import { normalizeApiRoute, tracedFetch } from './fetch.js';
import { logUiEvent, normalizeBrowserError } from './logger.js';

const ENABLED_CONFIG: TelemetryConfigResponse = {
  enabled: true,
  serviceName: 'software-factory-web',
  serviceVersion: '0.1.0',
  deploymentEnvironment: 'test',
  samplingRatio: 1,
  ingestPath: '/api/telemetry/ingest',
  flushIntervalMs: 60_000,
};

const DISABLED_CONFIG: TelemetryConfigResponse = {
  ...ENABLED_CONFIG,
  enabled: false,
};

let activeHandle: BrowserTelemetryHandle | null = null;

afterEach(async () => {
  if (activeHandle) {
    await activeHandle.shutdown();
    activeHandle = null;
  }
  const stray = getBrowserTelemetry();
  if (stray) {
    await stray.shutdown();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function parseIngestedBatches(
  calls: readonly (readonly unknown[])[],
): { records: BrowserIngestRecord[]; headers: Headers; init: RequestInit | undefined }[] {
  return calls
    .filter(([url, init]) => String(url) === '/api/telemetry/ingest' && (init as RequestInit | undefined)?.method === 'POST')
    .map(([, rawInit]) => {
      const init = rawInit as RequestInit | undefined;
      const body = JSON.parse(String(init?.body ?? '{}')) as { records?: BrowserIngestRecord[] };
      return {
        records: body.records ?? [],
        headers: new Headers(init?.headers),
        init,
      };
    });
}

function allIngestedRecords(
  calls: readonly (readonly unknown[])[],
): BrowserIngestRecord[] {
  return parseIngestedBatches(calls).flatMap((batch) => batch.records);
}

describe('browser telemetry bootstrap & lifecycle', () => {
  it('registers TracerProvider with StackContextManager, defers ui.document.load until config resolves, and buffers pre-config metrics', async () => {
    const configDeferred = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return configDeferred.promise;
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-boot' });
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') return new Response(null, { status: 204 });
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    expect(getBrowserTelemetry()).toBe(activeHandle);
    expect(activeHandle.enabled).toBe(true);
    expect(activeHandle.configResolved).toBe(false);

    // Run an action while config is still pending — metric buffers, nothing posts yet, and no sampled span is recorded before samplingRatio is known
    await trackAction('ui.boot.probe', { 'ui.component': 'AppShell' }, () => 'ok');
    expect(parseIngestedBatches(fetchMock.mock.calls)).toHaveLength(0);

    // Now resolve /api/telemetry/config and flush
    configDeferred.resolve(Response.json(ENABLED_CONFIG));
    await activeHandle.ready;
    expect(activeHandle.configResolved).toBe(true);

    // Post-config action is sampled with configured ratio
    await trackAction('ui.boot.ready', { 'ui.component': 'AppShell' }, () => 'ok');
    await activeHandle.flush();

    const records = allIngestedRecords(fetchMock.mock.calls);
    const docLoad = records.find((r) => r.signal === 'trace' && r.name === 'ui.document.load');
    expect(docLoad).toBeDefined();
    if (docLoad?.signal === 'trace') {
      expect(docLoad.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(docLoad.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(docLoad.startTimeUnixNano).toMatch(/^\d{1,22}$/);
      expect(docLoad.endTimeUnixNano).toMatch(/^\d{1,22}$/);
      expect(typeof docLoad.attrs['ui.load.total_ms']).toBe('number');
    }

    const preConfigMetric = records.find(
      (r) => r.signal === 'metric' && r.name === 'ui.actions.count' && r.attrs['ui.action'] === 'ui.boot.probe',
    );
    expect(preConfigMetric).toBeDefined();
    expect(records.find((r) => r.signal === 'trace' && r.name === 'ui.action.boot.probe')).toBeUndefined();
    expect(records.find((r) => r.signal === 'trace' && r.name === 'ui.action.boot.ready')).toBeDefined();
  });

  it('omits traceparent before /api/telemetry/config resolves and honors deferred ui.document.load for samplingRatio 1 and 0', async () => {
    // Part 1: config resolves with samplingRatio: 1
    const configDeferred1 = Promise.withResolvers<Response>();
    const preConfigTraceparents: (string | null)[] = [];
    const postConfigTraceparents: (string | null)[] = [];
    const fetchMock1 = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return configDeferred1.promise;
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-ratio-1' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/me') {
        const tp = new Headers(init?.headers).get('traceparent');
        if (activeHandle?.configResolved) postConfigTraceparents.push(tp);
        else preConfigTraceparents.push(tp);
        return Response.json({ user: { login: 'owner' } });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock1);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await tracedFetch('/api/me');
    expect(preConfigTraceparents).toEqual([null]);

    configDeferred1.resolve(Response.json({ ...ENABLED_CONFIG, samplingRatio: 1 }));
    await activeHandle.ready;

    await tracedFetch('/api/me');
    expect(postConfigTraceparents).toHaveLength(1);
    expect(postConfigTraceparents[0]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    await activeHandle.flush();
    const records1 = allIngestedRecords(fetchMock1.mock.calls);
    const docLoad1 = records1.find((r) => r.signal === 'trace' && r.name === 'ui.document.load');
    expect(docLoad1).toBeDefined();
    if (docLoad1?.signal === 'trace') {
      expect(typeof docLoad1.attrs['ui.load.total_ms']).toBe('number');
    }
    await activeHandle.shutdown();
    activeHandle = null;

    // Part 2: config resolves with samplingRatio: 0 -> no traceparent before config, no ui.document.load, no 01 traceparent after config
    const configDeferred0 = Promise.withResolvers<Response>();
    const preTp0: (string | null)[] = [];
    const postTp0: (string | null)[] = [];
    const fetchMock0 = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return configDeferred0.promise;
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-ratio-0' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/me') {
        const tp = new Headers(init?.headers).get('traceparent');
        if (activeHandle?.configResolved) postTp0.push(tp);
        else preTp0.push(tp);
        return Response.json({ user: { login: 'owner' } });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock0);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await tracedFetch('/api/me');
    expect(preTp0).toEqual([null]);

    configDeferred0.resolve(Response.json({ ...ENABLED_CONFIG, samplingRatio: 0 }));
    await activeHandle.ready;

    await tracedFetch('/api/me');
    expect(postTp0).toHaveLength(1);
    expect(postTp0[0]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);

    await activeHandle.flush();
    const records0 = allIngestedRecords(fetchMock0.mock.calls);
    expect(records0.filter((r) => r.signal === 'trace')).toHaveLength(0);
    expect(records0.some((r) => r.signal === 'trace' && r.name === 'ui.document.load')).toBe(false);
  });

  it('enters no-op mode and discards buffered records when /api/telemetry/config returns enabled: false', async () => {
    const configDeferred = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/telemetry/config') return configDeferred.promise;
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    logUiEvent('info', 'UI_PRE_CONFIG_EVENT', { 'ui.component': 'Test' });

    configDeferred.resolve(Response.json(DISABLED_CONFIG));
    await activeHandle.ready;
    expect(activeHandle.enabled).toBe(false);

    logUiEvent('info', 'UI_POST_DISABLE_EVENT', { 'ui.component': 'Test' });
    activeHandle.recordLog({ level: 'info', event: 'DIRECT_DISABLED_LOG' });
    activeHandle.recordMetric({ name: 'ui.disabled.metric', kind: 'counter', value: 1 });
    activeHandle.notifyAuthReady();
    await activeHandle.flush();

    expect(parseIngestedBatches(fetchMock.mock.calls)).toHaveLength(0);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/auth/csrf')).toBe(false);
  });

  it('enters no-op mode cleanly if /api/telemetry/config fetch rejects or returns 503', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;
    expect(activeHandle.enabled).toBe(false);
    await activeHandle.flush();
    expect(parseIngestedBatches(fetchMock.mock.calls)).toHaveLength(0);

    // Also verify network rejection on config fetch disables cleanly
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;
    expect(activeHandle.enabled).toBe(false);
  });

  it('honors samplingRatio: 0 by emitting zero browser trace spans and sending traceparent with 00 trace-flags', async () => {
    const seenTraceparents: (string | null)[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') {
        return Response.json({ ...ENABLED_CONFIG, samplingRatio: 0 });
      }
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-sampled-off' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/build') {
        seenTraceparents.push(new Headers(init?.headers).get('traceparent'));
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    await trackAction('ui.action.unsampled', { 'ui.component': 'AppShell' }, async () => {
      await tracedFetch('/api/build');
    });
    await activeHandle.flush();

    expect(seenTraceparents).toHaveLength(1);
    expect(seenTraceparents[0]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);

    const records = allIngestedRecords(fetchMock.mock.calls);
    const traceRecords = records.filter((r) => r.signal === 'trace');
    expect(traceRecords).toHaveLength(0);
    // Metrics are still emitted even when trace samplingRatio is 0
    expect(records.some((r) => r.signal === 'metric' && r.name === 'ui.http.request.duration')).toBe(true);
  });

  it('applies fractional samplingRatio via TraceIdRatioBasedSampler cleanly', async () => {
    const seenTraceparents: (string | null)[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') {
        return Response.json({ ...ENABLED_CONFIG, samplingRatio: 0.5 });
      }
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-ratio' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/build') {
        seenTraceparents.push(new Headers(init?.headers).get('traceparent'));
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    for (let i = 0; i < 6; i += 1) {
      await tracedFetch('/api/build');
    }
    await activeHandle.flush();

    expect(seenTraceparents).toHaveLength(6);
    for (const tp of seenTraceparents) {
      expect(tp).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
    }
  });
});

describe('tracedFetch and normalizeApiRoute', () => {
  it('normalizes parameterized API routes without leaking IDs or query strings', () => {
    expect(normalizeApiRoute('/api/runs/run-123?foo=bar&token=ghp_secret123456')).toBe('/api/runs/:id');
    expect(normalizeApiRoute('/api/connections/conn-1/jobs/job-9/runs/rk-1/drafts/d-2/publish')).toBe(
      '/api/connections/:id/jobs/:jobId/runs/:id/drafts/:draftId/publish',
    );
    expect(normalizeApiRoute('/api/connections/conn-1/issues/draft?x=1')).toBe('/api/connections/:id/issues/draft');
    expect(normalizeApiRoute('/api/connections/conn-1/issues/42/close')).toBe('/api/connections/:id/issues/:key/close');
    expect(normalizeApiRoute('/api/runners/pairings/pair-7')).toBe('/api/runners/pairings/:id');
    expect(normalizeApiRoute('/api/auth/github/start')).toBe('/api/auth/:provider/start');
    expect(normalizeApiRoute('/api/jobs/sync')).toBe('/api/jobs/sync');
    expect(normalizeApiRoute('/api/me')).toBe('/api/me');
    // Registered static segments under parameterized parents must not be rewritten to :id
    expect(normalizeApiRoute('/api/settings/skills/generate')).toBe('/api/settings/skills/generate');
    expect(normalizeApiRoute('/api/settings/skills/skill-42')).toBe('/api/settings/skills/:id');
    expect(normalizeApiRoute('/api/settings/agents/generate')).toBe('/api/settings/agents/generate');
    expect(normalizeApiRoute('/api/settings/agents/agent-42')).toBe('/api/settings/agents/:id');
    expect(normalizeApiRoute('/api/settings/plugins/import-zip')).toBe('/api/settings/plugins/import-zip');
    expect(normalizeApiRoute('/api/settings/plugins/plugin-42/export')).toBe('/api/settings/plugins/:id/export');
    expect(normalizeApiRoute('/api/settings/mcp-servers/import')).toBe('/api/settings/mcp-servers/import');
    expect(normalizeApiRoute('/api/settings/mcp-servers/srv-42/versions')).toBe('/api/settings/mcp-servers/:id/versions');
    expect(normalizeApiRoute('/api/copilot/accounts/default')).toBe('/api/copilot/accounts/default');
    expect(normalizeApiRoute('/api/copilot/accounts/acct-42/catalog')).toBe('/api/copilot/accounts/:id/catalog');
  });

  it('passes through untouched when browser telemetry is not initialized', async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    const signal = new AbortController().signal;
    await tracedFetch('/api/runs/run-123', { signal });
    expect(fetchMock).toHaveBeenCalledWith('/api/runs/run-123', { signal });
  });

  it('creates ui.http.request span with normalized route, injects W3C traceparent, records duration metric, and skips /api/telemetry/*', async () => {
    const seenTraceparents: (string | null)[] = [];
    let telemetryCallTraceparent: string | null | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-fetch' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url.startsWith('/api/telemetry/recent')) {
        telemetryCallTraceparent = new Headers(init?.headers).get('traceparent');
        return Response.json({ records: [], lastSeq: 0, dropped: 0 });
      }
      if (url.startsWith('/api/runs/run-123')) {
        seenTraceparents.push(new Headers(init?.headers).get('traceparent'));
        return Response.json({ id: 'run-123' });
      }
      if (url === '/api/jobs') {
        return Response.json({ items: [] });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    // 1. Standard tracedFetch with query string
    const res = await tracedFetch('/api/runs/run-123?foo=bar');
    expect(res.ok).toBe(true);
    expect(seenTraceparents[0]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    // 2. Self-exclusion on /api/telemetry/*
    await tracedFetch('/api/telemetry/recent?limit=10');
    expect(telemetryCallTraceparent).toBeNull();

    // 3. readPortal and jobs-client route through tracedFetch
    await readPortal('/api/runs/run-123?page=2', new AbortController().signal);
    await listJobs(new AbortController().signal);

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    const httpSpans = records.filter(
      (r) => r.signal === 'trace' && r.name === 'ui.http.request' && r.attrs['http.route'] === '/api/runs/:id',
    );
    expect(httpSpans).toHaveLength(2);
    const httpSpan = httpSpans[0];
    if (httpSpan?.signal === 'trace') {
      expect(httpSpan.kind).toBe('client');
      expect(httpSpan.status).toBe('ok');
      expect(httpSpan.attrs['http.request.method']).toBe('GET');
      expect(httpSpan.attrs['http.response.status_code']).toBe(200);
      expect(seenTraceparents[0]).toBe(`00-${httpSpan.traceId}-${httpSpan.spanId}-01`);
    }
    const secondSpan = httpSpans[1];
    if (secondSpan?.signal === 'trace') {
      expect(seenTraceparents[1]).toBe(`00-${secondSpan.traceId}-${secondSpan.spanId}-01`);
    }

    // Must not self-trace /api/telemetry/*
    expect(
      records.some((r) => r.signal === 'trace' && r.attrs['http.route'] === '/api/telemetry/recent'),
    ).toBe(false);

    // Must emit ui.http.request.duration metric in seconds
    const durationMetric = records.find(
      (r) => r.signal === 'metric' && r.name === 'ui.http.request.duration' && r.attrs['http.route'] === '/api/runs/:id',
    );
    expect(durationMetric).toBeDefined();
    if (durationMetric?.signal === 'metric') {
      expect(durationMetric.kind).toBe('histogram');
      expect(durationMetric.unit).toBe('s');
      expect(typeof durationMetric.value).toBe('number');
      expect(durationMetric.value).toBeGreaterThanOrEqual(0);
      expect(durationMetric.value).toBeLessThan(10);
      expect(durationMetric.count).toBe(1);
      expect(durationMetric.sum).toBe(durationMetric.value);
      expect(durationMetric.min).toBe(durationMetric.value);
      expect(durationMetric.max).toBe(durationMetric.value);
    }
  });

  it('handles AbortError cleanly without error status and records errors and second-unit durations for normal, aborted, and network-error fetches', async () => {
    const baseNow = performance.now();
    let offsetMs = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => baseNow + offsetMs);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-err' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/runs/abort-me') {
        offsetMs += 125;
        throw new DOMException('Aborted', 'AbortError');
      }
      if (url === '/api/runs/fail-500') {
        offsetMs += 250;
        return new Response(null, { status: 500 });
      }
      if (url === '/api/runs/net-fail') {
        offsetMs += 375;
        throw new TypeError('Failed to fetch secret=ghp_1234567890abcdef');
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    await expect(tracedFetch('/api/runs/abort-me')).rejects.toThrow();
    const res500 = await tracedFetch('/api/runs/fail-500');
    expect(res500.status).toBe(500);
    await expect(tracedFetch('/api/runs/net-fail')).rejects.toThrow();

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    const abortedSpan = records.find((r) => r.signal === 'trace' && r.attrs['http.aborted'] === true);
    expect(abortedSpan).toBeDefined();
    if (abortedSpan?.signal === 'trace') {
      expect(abortedSpan.status).not.toBe('error');
    }

    const durationMetrics = records.filter(
      (r) => r.signal === 'metric' && r.name === 'ui.http.request.duration',
    );
    expect(durationMetrics).toHaveLength(3);

    const abortedDuration = durationMetrics.find((r) => r.attrs['http.aborted'] === true);
    expect(abortedDuration).toBeDefined();
    if (abortedDuration?.signal === 'metric') {
      expect(abortedDuration.kind).toBe('histogram');
      expect(abortedDuration.unit).toBe('s');
      expect(abortedDuration.value).toBe(0.125);
      expect(abortedDuration.sum).toBe(0.125);
      expect(abortedDuration.min).toBe(0.125);
      expect(abortedDuration.max).toBe(0.125);
    }

    const normalDuration = durationMetrics.find((r) => r.attrs['http.response.status_class'] === '5xx');
    expect(normalDuration).toBeDefined();
    if (normalDuration?.signal === 'metric') {
      expect(normalDuration.kind).toBe('histogram');
      expect(normalDuration.unit).toBe('s');
      expect(normalDuration.value).toBe(0.25);
      expect(normalDuration.sum).toBe(0.25);
      expect(normalDuration.min).toBe(0.25);
      expect(normalDuration.max).toBe(0.25);
    }

    const netErrorDuration = durationMetrics.find((r) => r.attrs['error.code'] === 'FETCH_FAILED');
    expect(netErrorDuration).toBeDefined();
    if (netErrorDuration?.signal === 'metric') {
      expect(netErrorDuration.kind).toBe('histogram');
      expect(netErrorDuration.unit).toBe('s');
      expect(netErrorDuration.value).toBe(0.375);
      expect(netErrorDuration.sum).toBe(0.375);
      expect(netErrorDuration.min).toBe(0.375);
      expect(netErrorDuration.max).toBe(0.375);
    }

    const errorMetrics = records.filter((r) => r.signal === 'metric' && r.name === 'ui.http.request.errors');
    expect(errorMetrics).toHaveLength(2); // 500 + network error, NOT abort

    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain('ghp_1234567890abcdef');
  });
});

describe('trackAction context propagation', () => {
  it('propagates parent action traceId into tracedFetch traceparent header across sync and async awaits', async () => {
    const seenTraceparents: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') {
        const tp = new Headers(init?.headers).get('traceparent');
        if (tp) seenTraceparents.push(tp);
        return Response.json({ csrfToken: 'csrf-act' });
      }
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/connections/conn-1/runs') {
        const tp = new Headers(init?.headers).get('traceparent');
        if (tp) seenTraceparents.push(tp);
        return Response.json({ runId: 'run-new' }, { status: 201 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;
    seenTraceparents.length = 0;

    // Direct sync callback form from brief
    await trackAction('ui.run.launch', { 'connection.id': 'conn-1' }, () =>
      tracedFetch('/api/connections/conn-1/runs', { method: 'POST' }),
    );

    // Multi-step async callback (CSRF + POST after await) using explicit ctx propagation
    await trackAction('ui.run.launch_async', { 'connection.id': 'conn-1' }, async (ctx) => {
      await tracedFetch('/api/auth/csrf', undefined, ctx);
      return tracedFetch('/api/connections/conn-1/runs', { method: 'POST' }, ctx);
    });

    // Failing action records safe error and rethrows
    await expect(
      trackAction('ui.run.fail', { 'connection.id': 'conn-1' }, async () => {
        throw Object.assign(new Error('Bearer secret_token_value_123'), { code: 'RUN_START_BLOCKED' });
      }),
    ).rejects.toThrow();

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    const launchSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.run.launch');
    expect(launchSpan).toBeDefined();
    if (launchSpan?.signal === 'trace') {
      expect(seenTraceparents[0]).toMatch(new RegExp(`^00-${launchSpan.traceId}-[0-9a-f]{16}-01$`));
      const childHttp = records.find(
        (r) =>
          r.signal === 'trace' &&
          r.name === 'ui.http.request' &&
          r.traceId === launchSpan.traceId &&
          r.parentSpanId === launchSpan.spanId,
      );
      expect(childHttp).toBeDefined();
    }

    const asyncLaunchSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.run.launch_async');
    expect(asyncLaunchSpan).toBeDefined();
    if (asyncLaunchSpan?.signal === 'trace') {
      // Both the CSRF fetch and the POST after await carry the parent action's traceId!
      expect(seenTraceparents[1]).toMatch(new RegExp(`^00-${asyncLaunchSpan.traceId}-[0-9a-f]{16}-01$`));
      expect(seenTraceparents[2]).toMatch(new RegExp(`^00-${asyncLaunchSpan.traceId}-[0-9a-f]{16}-01$`));
    }

    const failedSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.run.fail');
    expect(failedSpan).toBeDefined();
    if (failedSpan?.signal === 'trace') {
      expect(failedSpan.status).toBe('error');
      expect(failedSpan.error?.code).toBe('RUN_START_BLOCKED');
    }
    expect(JSON.stringify(records)).not.toContain('secret_token_value_123');

    const actionCounts = records.filter((r) => r.signal === 'metric' && r.name === 'ui.actions.count');
    expect(actionCounts.length).toBeGreaterThanOrEqual(3);
  });

  it('records aborted trackAction with non-ERROR span status, outcome=aborted, and preserves the rejected AbortError', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-abort-act' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const domAbort = new DOMException('Cancelled by caller', 'AbortError');
    let caughtDom: unknown;
    try {
      await trackAction('ui.action.abort_dom', { 'ui.component': 'Test' }, async () => {
        throw domAbort;
      });
    } catch (err) {
      caughtDom = err;
    }
    expect(caughtDom).toBe(domAbort);

    const errAbort = new Error('Cancelled via Error');
    errAbort.name = 'AbortError';
    let caughtErr: unknown;
    try {
      await trackAction('ui.action.abort_err', { 'ui.component': 'Test' }, async () => {
        throw errAbort;
      });
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBe(errAbort);

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    for (const [spanName, actionName] of [
      ['ui.action.abort_dom', 'ui.action.abort_dom'],
      ['ui.action.abort_err', 'ui.action.abort_err'],
    ] as const) {
      const span = records.find((r) => r.signal === 'trace' && r.name === spanName);
      expect(span).toBeDefined();
      if (span?.signal === 'trace') {
        expect(span.status).not.toBe('error');
        expect(span.error).toBeUndefined();
        expect(span.attrs['http.aborted']).toBe(true);
        expect(span.attrs['outcome']).toBe('aborted');
        expect(span.attrs['error.code']).toBeUndefined();
      }
      const metric = records.find(
        (r) =>
          r.signal === 'metric' &&
          r.name === 'ui.actions.count' &&
          r.attrs['ui.action'] === actionName,
      );
      expect(metric).toBeDefined();
      if (metric?.signal === 'metric') {
        expect(metric.attrs).toEqual({ 'ui.action': actionName, outcome: 'aborted' });
      }
    }
  });

  it('isolates overlapping concurrent async trackAction calls and keeps background polls unattributed', async () => {
    const gateA = Promise.withResolvers<void>();
    const gateB = Promise.withResolvers<void>();
    const traceparentByUrl = new Map<string, string | null>();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-concurrent' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      traceparentByUrl.set(url, new Headers(init?.headers).get('traceparent'));
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const actionAPromise = trackAction('ui.action.concurrent_a', { 'ui.component': 'Test' }, async (ctx) => {
      await gateA.promise;
      await tracedFetch('/api/connections/conn-a/runs', { method: 'POST' }, ctx);
    });

    const actionBPromise = trackAction('ui.action.concurrent_b', { 'ui.component': 'Test' }, async (ctx) => {
      await gateB.promise;
      await tracedFetch('/api/connections/conn-b/runs', { method: 'POST' }, ctx);
    });

    // Unrelated background poll while both Action A and Action B are awaiting
    await tracedFetch('/api/runs');

    // Resume in interleaved order: B first, then A
    gateB.resolve();
    await actionBPromise;
    gateA.resolve();
    await actionAPromise;

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    const spanA = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.concurrent_a');
    const spanB = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.concurrent_b');
    expect(spanA?.signal === 'trace').toBe(true);
    expect(spanB?.signal === 'trace').toBe(true);
    if (spanA?.signal !== 'trace' || spanB?.signal !== 'trace') return;

    expect(spanA.traceId).not.toBe(spanB.traceId);

    const tpA = traceparentByUrl.get('/api/connections/conn-a/runs');
    const tpB = traceparentByUrl.get('/api/connections/conn-b/runs');
    const tpBg = traceparentByUrl.get('/api/runs');

    expect(tpA).toMatch(new RegExp(`^00-${spanA.traceId}-[0-9a-f]{16}-01$`));
    expect(tpB).toMatch(new RegExp(`^00-${spanB.traceId}-[0-9a-f]{16}-01$`));
    expect(tpBg).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(tpBg).not.toContain(spanA.traceId);
    expect(tpBg).not.toContain(spanB.traceId);

    const httpA = records.find(
      (r) => r.signal === 'trace' && r.name === 'ui.http.request' && r.traceId === spanA.traceId,
    );
    const httpB = records.find(
      (r) => r.signal === 'trace' && r.name === 'ui.http.request' && r.traceId === spanB.traceId,
    );
    const httpBg = records.find(
      (r) => r.signal === 'trace' && r.name === 'ui.http.request' && r.attrs['http.route'] === '/api/runs',
    );
    expect(httpA?.signal === 'trace' ? httpA.parentSpanId : undefined).toBe(spanA.spanId);
    expect(httpB?.signal === 'trace' ? httpB.parentSpanId : undefined).toBe(spanB.spanId);
    expect(httpBg?.signal === 'trace' ? httpBg.parentSpanId : undefined).toBeUndefined();
    expect(httpBg?.signal === 'trace' ? httpBg.traceId : undefined).not.toBe(spanA.traceId);
    expect(httpBg?.signal === 'trace' ? httpBg.traceId : undefined).not.toBe(spanB.traceId);
  });
});

describe('navigation and SSE console instrumentation', () => {
  it('emits ui.navigate spans and metrics with route templates on go() and popstate', async () => {
    const originalUrl = location.href;
    history.replaceState(null, '', '/overview');

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-nav' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const nav = createNavigation();
    try {
      nav.go('/runs/run-abc-123?tab=console');
      nav.go('/connections/conn-99/pull-requests?state=open', { replace: true });
      const popped = new Promise<void>((resolve) =>
        addEventListener('popstate', () => resolve(), { once: true }),
      );
      history.back();
      await popped;
    } finally {
      nav.dispose();
      history.replaceState(null, '', originalUrl);
    }

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);
    const navSpans = records.filter((r) => r.signal === 'trace' && r.name === 'ui.navigate');
    expect(navSpans).toHaveLength(3);

    expect(navSpans[0]?.attrs).toEqual({
      'ui.route.from': '/overview',
      'ui.route.to': '/runs/:runId',
      'ui.nav.trigger': 'push',
    });
    expect(navSpans[1]?.attrs).toEqual({
      'ui.route.from': '/runs/:runId',
      'ui.route.to': '/connections/:connectionId/pull-requests',
      'ui.nav.trigger': 'replace',
    });
    expect(navSpans[2]?.attrs).toEqual({
      'ui.route.from': '/connections/:connectionId/pull-requests',
      'ui.route.to': '/overview',
      'ui.nav.trigger': 'popstate',
    });

    const navMetrics = records.filter((r) => r.signal === 'metric' && r.name === 'ui.navigation.count');
    expect(navMetrics).toHaveLength(3);
  });

  it('emits ui.sse.activity lifecycle spans, malformed frame warning log, and reconnect/duration metrics', async () => {
    class FakeEventSource {
      static CLOSED = 2;
      static latest: FakeEventSource | null = null;
      readonly url: string;
      readonly listeners = new Map<string, Set<(ev: MessageEvent) => void>>();
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readyState = 1;
      constructor(url: string) {
        this.url = url;
        FakeEventSource.latest = this;
      }
      addEventListener(type: string, listener: (ev: MessageEvent) => void) {
        const set = this.listeners.get(type) ?? new Set();
        set.add(listener);
        this.listeners.set(type, set);
      }
      emit(type: string, data: unknown) {
        const ev = { data: typeof data === 'string' ? data : JSON.stringify(data) } as MessageEvent;
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
      close() {
        this.readyState = 2;
      }
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-sse' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', FakeEventSource);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const handle = openRunActivityStream('run-sse-1', {
      onEvent: () => {},
      onDone: () => {},
    });
    const es = FakeEventSource.latest!;
    es.onopen?.();
    es.onerror?.(); // reconnecting
    es.onopen?.(); // live again
    es.emit('activity', '{bad-json');
    es.emit('done', { state: 'completed' });
    handle.close();

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    const sseSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.sse.activity');
    expect(sseSpan).toBeDefined();
    if (sseSpan?.signal === 'trace') {
      expect(sseSpan.attrs['run.id']).toBe('run-sse-1');
      expect(sseSpan.attrs['ui.sse.state']).toBe('closed');
      expect(sseSpan.attrs['ui.sse.reconnects']).toBe(1);
      expect(sseSpan.attrs['run.state']).toBe('completed');
      const eventNames = (sseSpan.events ?? []).map((e) => e.name);
      expect(eventNames).toContain('ui.sse.connecting');
      expect(eventNames).toContain('ui.sse.live');
      expect(eventNames).toContain('ui.sse.reconnecting');
      expect(eventNames).toContain('ui.sse.done');
      expect(eventNames).toContain('ui.sse.closed');
    }

    const malformedLog = records.find((r) => r.signal === 'log' && r.event === 'UI_SSE_MALFORMED_FRAME');
    expect(malformedLog).toBeDefined();
    if (malformedLog?.signal === 'log') {
      expect(malformedLog.level).toBe('warn');
      expect(malformedLog.attrs['run.id']).toBe('run-sse-1');
    }

    const durationMetric = records.find((r) => r.signal === 'metric' && r.name === 'ui.sse.activity.duration');
    expect(durationMetric).toBeDefined();
  });
});

describe('global error handlers & SafeErrorInfo normalization', () => {
  it('captures window error and unhandledrejection with normalized SafeErrorInfo and strips raw secret messages', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-global' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const secretErr = new TypeError('Leaked ghp_abcdefghijklmnopqrstuvwxyz12345 and Bearer eyJhbGciOiJIUzI1NiJ9');
    window.dispatchEvent(new ErrorEvent('error', { error: secretErr, message: secretErr.message }));

    const rejErr = Object.assign(new Error('Secret github_pat_1234567890_secret'), { code: 'PROMISE_BOOM' });
    const rejEvent = new Event('unhandledrejection') as PromiseRejectionEvent;
    Object.defineProperty(rejEvent, 'reason', { value: rejErr });
    window.dispatchEvent(rejEvent);

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    const uncaught = records.find((r) => r.signal === 'log' && r.event === 'UI_UNCAUGHT_ERROR');
    expect(uncaught).toBeDefined();
    if (uncaught?.signal === 'log') {
      expect(uncaught.level).toBe('error');
      expect(uncaught.error?.type).toBe('TypeError');
      expect(uncaught.error?.code).toBe('UNCAUGHT_ERROR');
    }

    const rejection = records.find((r) => r.signal === 'log' && r.event === 'UI_UNHANDLED_REJECTION');
    expect(rejection).toBeDefined();
    if (rejection?.signal === 'log') {
      expect(rejection.level).toBe('error');
      expect(rejection.error?.code).toBe('PROMISE_BOOM');
    }

    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz12345');
    expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(serialized).not.toContain('github_pat_1234567890_secret');

    // Direct normalizeBrowserError frame sanitization check
    const framed = normalizeBrowserError({
      name: 'RangeError',
      status: 422,
      stack: [
        'RangeError: secret ghp_123456789012345',
        '    at boom (http://127.0.0.1:3000/assets/index-abc123.js:42:17)',
        '    at test (http://127.0.0.1:3000/src/web/main.ts:12:5)',
        '    at skip (http://127.0.0.1:3000/node_modules/svelte/index.js:1:1)',
      ].join('\n'),
    }, 'FALLBACK');
    expect(framed).toEqual({
      type: 'RangeError',
      code: 'HTTP_422',
      frames: ['assets/index-abc123.js:42:17', 'src/web/main.ts:12'],
    });
  });
});

describe('Review Focus #5: 401 retention/backoff, 403 CSRF_INVALID refresh, and pagehide keepalive flush', () => {
  it('retains up to 200 newest records on 401, backs off without tight loops, and flushes after auth recovers', async () => {
    let ingestStatus = 401;
    let ingestAttempts = 0;
    const deliveredEvents: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-401' });
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        ingestAttempts += 1;
        if (ingestStatus === 401) {
          return Response.json({ code: 'AUTH_REQUIRED' }, { status: 401 });
        }
        const body = JSON.parse(String(init.body)) as { records: BrowserIngestRecord[] };
        for (const rec of body.records) {
          if (rec.signal === 'log') deliveredEvents.push(rec.event);
        }
        return new Response(null, { status: 204 });
      }
      if (url === '/api/me') return Response.json({ user: { displayName: 'Owner' } });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({
      flushIntervalMs: 60_000,
      backoffBaseMs: 30_000,
      maxBatch: 50,
      maxQueue: 200,
    });
    await activeHandle.ready;

    // First trigger 401 on initial batch
    logUiEvent('info', 'EV_0');
    await activeHandle.flush();
    expect(ingestAttempts).toBe(1);

    // Enqueue 230 log records -> queue must retain only the newest 200 (EV_31..EV_230)
    for (let i = 1; i <= 230; i += 1) {
      logUiEvent('info', `EV_${i}`);
    }

    // Backoff prevents tight retry loops during repeated flush calls
    await activeHandle.flush();
    await activeHandle.flush();
    expect(ingestAttempts).toBe(1);

    // Once user signs in (a successful /api/* tracedFetch occurs), backoff clears and ingest succeeds
    ingestStatus = 204;
    await tracedFetch('/api/me');
    // Drain all retained records across batches
    for (let i = 0; i < 6; i += 1) {
      await activeHandle.flush();
    }

    // Oldest records (EV_0..EV_30) were dropped; newest retained records (up to 200 total incl. /api/me span+metric) were delivered!
    expect(deliveredEvents).not.toContain('EV_0');
    expect(deliveredEvents).not.toContain('EV_30');
    expect(deliveredEvents).toContain('EV_230');
    expect(deliveredEvents.length).toBeGreaterThanOrEqual(195);
    expect(deliveredEvents.length).toBeLessThanOrEqual(200);
  });

  it('refreshes /api/auth/csrf once on 403 CSRF_INVALID and retries the batch with the fresh token', async () => {
    let csrfCounter = 0;
    let ingestAttempts = 0;
    const ingestTokens: (string | null)[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') {
        csrfCounter += 1;
        return Response.json({ csrfToken: `csrf-v${csrfCounter}` });
      }
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        ingestAttempts += 1;
        const token = new Headers(init.headers).get('X-CSRF-Token');
        ingestTokens.push(token);
        if (ingestAttempts === 1) {
          return Response.json({ code: 'CSRF_INVALID' }, { status: 403 });
        }
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    logUiEvent('info', 'UI_CSRF_RETRY_EVENT', { 'ui.component': 'Test' });
    await activeHandle.flush();

    expect(csrfCounter).toBe(2); // initial warm + 1 refresh on 403 CSRF_INVALID
    expect(ingestAttempts).toBe(2);
    expect(ingestTokens).toEqual(['csrf-v1', 'csrf-v2']);
  });

  it('flushes on pagehide via fetch(..., { keepalive: true }) with JSON content-type and X-CSRF-Token', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-unload' });
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    // UI CSRF fetch passively warms telemetry's cached CSRF token
    await tracedFetch('/api/auth/csrf');
    logUiEvent('info', 'UI_PAGEHIDE_EVENT', { 'ui.component': 'Shell' });
    window.dispatchEvent(new Event('pagehide'));

    const batches = parseIngestedBatches(fetchMock.mock.calls);
    expect(batches.length).toBeGreaterThanOrEqual(1);
    const keepaliveBatch = batches.find((b) => b.init?.keepalive === true);
    expect(keepaliveBatch).toBeDefined();
    expect(keepaliveBatch?.headers.get('Content-Type')).toBe('application/json');
    expect(keepaliveBatch?.headers.get('X-CSRF-Token')).toBe('csrf-unload');
    expect(keepaliveBatch?.records.some((r) => r.signal === 'log' && r.event === 'UI_PAGEHIDE_EVENT')).toBe(true);
  });

  it('does not eagerly fetch /api/auth/csrf on boot, passively caches UI CSRF tokens, and serializes concurrent CSRF fetches', async () => {
    let csrfCalls = 0;
    let inFlightCsrf = 0;
    let maxConcurrentCsrf = 0;
    let csrfGate: PromiseWithResolvers<Response> | null = null;
    const ingestTokens: (string | null)[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') {
        csrfCalls += 1;
        inFlightCsrf += 1;
        maxConcurrentCsrf = Math.max(maxConcurrentCsrf, inFlightCsrf);
        try {
          if (csrfGate) {
            const pending = csrfGate;
            csrfGate = null;
            return await pending.promise;
          }
          return Response.json({ csrfToken: `csrf-tok-${csrfCalls}` });
        } finally {
          inFlightCsrf -= 1;
        }
      }
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        ingestTokens.push(new Headers(init.headers).get('X-CSRF-Token'));
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    // (a) Booting telemetry does NOT eagerly call /api/auth/csrf
    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;
    expect(csrfCalls).toBe(0);

    // (b) A UI /api/auth/csrf fetch passively populates telemetry's CSRF token
    const uiResp = await tracedFetch('/api/auth/csrf');
    expect(await uiResp.json()).toEqual({ csrfToken: 'csrf-tok-1' });
    expect(csrfCalls).toBe(1);

    logUiEvent('info', 'UI_USES_PASSIVE_CSRF');
    await activeHandle.flush();
    expect(csrfCalls).toBe(1);
    expect(ingestTokens).toEqual(['csrf-tok-1']);

    // (c1) Concurrent telemetry flush (first) + UI /api/auth/csrf are serialized with zero overlap
    await activeHandle.shutdown();
    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const gate1 = Promise.withResolvers<Response>();
    csrfGate = gate1;
    logUiEvent('info', 'UI_CONCURRENT_FLUSH_FIRST');
    const flushPromise = activeHandle.flush();
    await vi.waitFor(() => expect(csrfCalls).toBe(2));
    expect(inFlightCsrf).toBe(1);

    // Start UI /api/auth/csrf while telemetry's CSRF fetch is still in flight
    const uiConcurrentPromise = tracedFetch('/api/auth/csrf');
    // Also verify an aborted UI caller waiting on the lock rejects cleanly without releasing early
    const waitAbort = new AbortController();
    const abortedWaitPromise = tracedFetch('/api/auth/csrf', { signal: waitAbort.signal });
    await Promise.resolve();
    expect(csrfCalls).toBe(2); // UI call must wait; no overlap!
    waitAbort.abort();
    await expect(abortedWaitPromise).rejects.toThrow();

    gate1.resolve(Response.json({ csrfToken: 'csrf-tok-2' }));
    const [uiConcurrentResp] = await Promise.all([uiConcurrentPromise, flushPromise]);
    expect(await uiConcurrentResp.json()).toEqual({ csrfToken: 'csrf-tok-3' });
    expect(maxConcurrentCsrf).toBe(1);
    expect(ingestTokens).toContain('csrf-tok-2');

    // (c2) Concurrent UI /api/auth/csrf (first) + telemetry flush reuses UI's token without a second /api/auth/csrf
    await activeHandle.shutdown();
    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const beforeUiFirst = csrfCalls;
    const gate2 = Promise.withResolvers<Response>();
    csrfGate = gate2;
    const uiFirstPromise = tracedFetch('/api/auth/csrf');
    await vi.waitFor(() => expect(csrfCalls).toBe(beforeUiFirst + 1));

    logUiEvent('info', 'UI_CONCURRENT_UI_FIRST');
    const flushSecondPromise = activeHandle.flush();
    await Promise.resolve();
    expect(csrfCalls).toBe(beforeUiFirst + 1);

    gate2.resolve(Response.json({ csrfToken: 'csrf-shared-ui' }));
    const [uiFirstResp] = await Promise.all([uiFirstPromise, flushSecondPromise]);
    expect(await uiFirstResp.json()).toEqual({ csrfToken: 'csrf-shared-ui' });
    expect(csrfCalls).toBe(beforeUiFirst + 1); // Telemetry reused the UI's token!
    expect(maxConcurrentCsrf).toBe(1);
    expect(ingestTokens.at(-1)).toBe('csrf-shared-ui');
  });

  it('aborts a stalled telemetry CSRF fetch or response body after csrfTimeoutMs and unblocks queued UI /api/auth/csrf requests', async () => {
    vi.useFakeTimers();

    // (a) Stalled fetch (never resolves until aborted via signal)
    let csrfCall = 0;
    let firstSignalAborted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') {
        csrfCall += 1;
        if (csrfCall === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              firstSignalAborted = true;
              reject(init.signal?.reason);
            }, { once: true });
          });
        }
        return Response.json({ csrfToken: 'csrf-ui-unblocked-1' });
      }
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000, csrfTimeoutMs: 50 });
    await activeHandle.ready;

    logUiEvent('info', 'STALLED_CSRF_FETCH');
    const flush1 = activeHandle.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(csrfCall).toBe(1);

    const uiCsrf1 = tracedFetch('/api/auth/csrf');
    await vi.advanceTimersByTimeAsync(0);
    expect(csrfCall).toBe(1); // Queued behind telemetry's stalled CSRF fetch

    await vi.advanceTimersByTimeAsync(50);
    const [uiResp1] = await Promise.all([uiCsrf1, flush1]);
    expect(firstSignalAborted).toBe(true);
    expect(csrfCall).toBe(2);
    expect(await uiResp1.json()).toEqual({ csrfToken: 'csrf-ui-unblocked-1' });

    // (b) Stalled response.json() body
    await activeHandle.shutdown();
    let bodyCsrfCall = 0;
    const bodyFetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') {
        bodyCsrfCall += 1;
        if (bodyCsrfCall === 1) {
          return {
            ok: true,
            status: 200,
            json: () => new Promise<never>(() => {}),
          } as unknown as Response;
        }
        return Response.json({ csrfToken: 'csrf-ui-unblocked-2' });
      }
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      return Response.json({});
    });
    vi.stubGlobal('fetch', bodyFetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000, csrfTimeoutMs: 50 });
    await activeHandle.ready;

    logUiEvent('info', 'STALLED_CSRF_BODY');
    const flush2 = activeHandle.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(bodyCsrfCall).toBe(1);

    const uiCsrf2 = tracedFetch('/api/auth/csrf');
    await vi.advanceTimersByTimeAsync(0);
    expect(bodyCsrfCall).toBe(1); // Queued behind telemetry's stalled response.json()

    await vi.advanceTimersByTimeAsync(50);
    const [uiResp2] = await Promise.all([uiCsrf2, flush2]);
    expect(bodyCsrfCall).toBe(2);
    expect(await uiResp2.json()).toEqual({ csrfToken: 'csrf-ui-unblocked-2' });
  });

  it('serializes concurrent GET /api/setup/status and telemetry /api/auth/csrf fetches with zero overlap', async () => {
    // Also verify passthrough when telemetry is uninitialized
    const plainFetch = vi.fn(async () => Response.json({ state: 'needs_setup' }));
    vi.stubGlobal('fetch', plainFetch);
    const plainResp = await tracedFetch('/api/setup/status');
    expect(await plainResp.json()).toEqual({ state: 'needs_setup' });
    expect(plainFetch).toHaveBeenCalledWith('/api/setup/status', undefined);

    let inFlightSessionAcquire = 0;
    let maxConcurrentSessionAcquire = 0;
    let csrfCalls = 0;
    let setupCalls = 0;
    const order: string[] = [];
    let csrfGate: PromiseWithResolvers<Response> | null = null;
    let setupGate: PromiseWithResolvers<Response> | null = null;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') {
        csrfCalls += 1;
        order.push(`csrf:start:${csrfCalls}`);
        inFlightSessionAcquire += 1;
        maxConcurrentSessionAcquire = Math.max(maxConcurrentSessionAcquire, inFlightSessionAcquire);
        try {
          if (csrfGate) {
            const pending = csrfGate;
            csrfGate = null;
            return await pending.promise;
          }
          return Response.json({ csrfToken: `csrf-setup-${csrfCalls}` });
        } finally {
          inFlightSessionAcquire -= 1;
          order.push(`csrf:end:${csrfCalls}`);
        }
      }
      if (url === '/api/setup/status') {
        setupCalls += 1;
        order.push(`setup:start:${setupCalls}`);
        inFlightSessionAcquire += 1;
        maxConcurrentSessionAcquire = Math.max(maxConcurrentSessionAcquire, inFlightSessionAcquire);
        try {
          if (setupGate) {
            const pending = setupGate;
            setupGate = null;
            return await pending.promise;
          }
          return Response.json({ state: 'ready', csrfToken: 'must-not-be-cached' });
        } finally {
          inFlightSessionAcquire -= 1;
          order.push(`setup:end:${setupCalls}`);
        }
      }
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    // (a) Telemetry /api/auth/csrf starts first; concurrent GET /api/setup/status must wait
    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const gateCsrfFirst = Promise.withResolvers<Response>();
    csrfGate = gateCsrfFirst;
    logUiEvent('info', 'SETUP_SERIALIZE_CSRF_FIRST');
    const flushFirst = activeHandle.flush();
    await vi.waitFor(() => expect(csrfCalls).toBe(1));

    const setupWhileCsrf = tracedFetch('/api/setup/status');
    await Promise.resolve();
    expect(setupCalls).toBe(0); // Must wait behind telemetry /api/auth/csrf!

    gateCsrfFirst.resolve(Response.json({ csrfToken: 'csrf-setup-1' }));
    const [setupResp1] = await Promise.all([setupWhileCsrf, flushFirst]);
    expect(setupResp1.ok).toBe(true);
    expect(setupCalls).toBe(1);
    expect(maxConcurrentSessionAcquire).toBe(1);
    expect(order).toEqual(['csrf:start:1', 'csrf:end:1', 'setup:start:1', 'setup:end:1']);

    // (b) GET /api/setup/status starts first; concurrent telemetry flush waits and does NOT cache csrfToken from /api/setup/status
    await activeHandle.shutdown();
    order.length = 0;
    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const gateSetupFirst = Promise.withResolvers<Response>();
    setupGate = gateSetupFirst;
    const setupFirst = tracedFetch('/api/setup/status');
    await vi.waitFor(() => expect(setupCalls).toBe(2));

    logUiEvent('info', 'SETUP_SERIALIZE_SETUP_FIRST');
    const flushWhileSetup = activeHandle.flush();
    await Promise.resolve();
    expect(csrfCalls).toBe(1); // Telemetry /api/auth/csrf must wait behind GET /api/setup/status!

    gateSetupFirst.resolve(Response.json({ state: 'needs_owner', csrfToken: 'must-not-be-cached' }));
    const [setupResp2] = await Promise.all([setupFirst, flushWhileSetup]);
    expect(await setupResp2.json()).toEqual({ state: 'needs_owner', csrfToken: 'must-not-be-cached' });
    expect(csrfCalls).toBe(2); // Telemetry still fetched real /api/auth/csrf after /api/setup/status finished!
    expect(maxConcurrentSessionAcquire).toBe(1);
    expect(order).toEqual(['setup:start:2', 'setup:end:2', 'csrf:start:2', 'csrf:end:2']);

    const ingestBatches = parseIngestedBatches(fetchMock.mock.calls);
    expect(ingestBatches.at(-1)?.headers.get('X-CSRF-Token')).toBe('csrf-setup-2');
  });

  it('covers keepalive flush, invalid Retry-After 429, unsampled spans, attribute-less span events, null-proto errors, and disabled/empty flush guards', async () => {
    // 1. Null-prototype error (constructor is undefined)
    const nullProtoErr = Object.assign(Object.create(null), { code: 'CUSTOM_CODE' });
    expect(normalizeBrowserError(nullProtoErr, 'FB')).toEqual({ type: 'Error', code: 'CUSTOM_CODE' });

    // 2. Sampling ratio 0 drops unsampled spans; malformed CSRF JSON falls back cleanly; 429 with non-numeric Retry-After backs off
    let ingestCalls = 0;
    let csrfCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') {
        return Response.json({ ...ENABLED_CONFIG, samplingRatio: 0, flushIntervalMs: 30_000 });
      }
      if (url === '/api/auth/csrf') {
        csrfCalls += 1;
        return csrfCalls === 1
          ? new Response('{bad-json', { status: 200 })
          : Response.json({ csrfToken: 'csrf-429' });
      }
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        ingestCalls += 1;
        return new Response(null, { status: 429, headers: { 'Retry-After': 'not-a-number' } });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry();
    await activeHandle.ready;
    // Empty flush returns cleanly
    await activeHandle.flush();
    // Unsampled span + event without attributes
    const span = trace.getTracer('test').startSpan('ui.unsampled');
    span.addEvent('plain-event');
    span.end();
    // Passive CSRF with malformed JSON triggers .catch(() => undefined); 2nd call caches valid token for keepalive flush
    await tracedFetch('/api/auth/csrf');
    await tracedFetch('/api/auth/csrf');
    logUiEvent('info', 'RATE_LIMIT_TEST');
    await activeHandle.flush({ keepalive: true });
    expect(ingestCalls).toBe(1);
    // Metric without attrs/value exercises default branches
    activeHandle.recordMetric({ name: 'ui.custom.ping', kind: 'counter', unit: '1' });
    await activeHandle.shutdown();
    // Post-shutdown flush/log are no-ops
    logUiEvent('info', 'AFTER_CLOSE');
    await activeHandle.flush();
  });

  it('times out a stalled ingest POST, a stalled 403 response.json() body, and a stalled 403 retry POST after ingestTimeoutMs and recovers cleanly', async () => {
    vi.useFakeTimers();

    // (a) Stalled POST /api/telemetry/ingest
    let postCall = 0;
    let firstPostAborted = false;
    const postA1Started = Promise.withResolvers<void>();
    const deliveredA: string[] = [];
    const fetchMockA = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-ingest-a' });
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        postCall += 1;
        if (postCall === 1) {
          postA1Started.resolve();
          return await new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              firstPostAborted = true;
              reject(init.signal?.reason);
            }, { once: true });
          });
        }
        const body = JSON.parse(String(init.body)) as { records: BrowserIngestRecord[] };
        for (const rec of body.records) {
          if (rec.signal === 'log') deliveredA.push(rec.event);
        }
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMockA);

    activeHandle = initBrowserTelemetry({
      flushIntervalMs: 60_000,
      ingestTimeoutMs: 50,
      backoffBaseMs: 200,
    });
    await activeHandle.ready;

    logUiEvent('info', 'STALLED_INGEST_POST');
    const flushA1 = activeHandle.flush();
    await postA1Started.promise;
    expect(postCall).toBe(1);

    await vi.advanceTimersByTimeAsync(50);
    await flushA1;
    expect(firstPostAborted).toBe(true);

    // Backoff (server_error) is active and not cleared by notifyAuthReady()
    activeHandle.notifyAuthReady();
    await activeHandle.flush();
    expect(postCall).toBe(1);

    // After backoff expires, #inFlight was cleared and requeued batch delivers cleanly
    await vi.advanceTimersByTimeAsync(200);
    await activeHandle.flush();
    expect(postCall).toBe(2);
    expect(deliveredA).toContain('STALLED_INGEST_POST');

    // (b) 403 response whose .json() body stalls
    await activeHandle.shutdown();
    let postCallB = 0;
    const bodyB1Started = Promise.withResolvers<void>();
    const deliveredB: string[] = [];
    const fetchMockB = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-ingest-b' });
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        postCallB += 1;
        if (postCallB === 1) {
          return {
            ok: false,
            status: 403,
            headers: new Headers(),
            json: () => {
              bodyB1Started.resolve();
              return new Promise<never>(() => {});
            },
          } as unknown as Response;
        }
        const body = JSON.parse(String(init.body)) as { records: BrowserIngestRecord[] };
        for (const rec of body.records) {
          if (rec.signal === 'log') deliveredB.push(rec.event);
        }
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMockB);

    activeHandle = initBrowserTelemetry({
      flushIntervalMs: 60_000,
      ingestTimeoutMs: 50,
      backoffBaseMs: 200,
    });
    await activeHandle.ready;

    logUiEvent('info', 'STALLED_403_BODY');
    const flushB1 = activeHandle.flush();
    await bodyB1Started.promise;
    expect(postCallB).toBe(1);

    await vi.advanceTimersByTimeAsync(50);
    await flushB1;

    await vi.advanceTimersByTimeAsync(200);
    await activeHandle.flush();
    expect(postCallB).toBe(2);
    expect(deliveredB).toContain('STALLED_403_BODY');

    // (c) Stalled retry POST after 403 CSRF_INVALID token refresh
    await activeHandle.shutdown();
    let postCallC = 0;
    let csrfCallC = 0;
    let retryPostAborted = false;
    const retryPostCStarted = Promise.withResolvers<void>();
    const deliveredC: string[] = [];
    const fetchMockC = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') {
        csrfCallC += 1;
        return Response.json({ csrfToken: `csrf-ingest-c-${csrfCallC}` });
      }
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        postCallC += 1;
        if (postCallC === 1) {
          return Response.json({ code: 'CSRF_INVALID' }, { status: 403 });
        }
        if (postCallC === 2) {
          retryPostCStarted.resolve();
          return await new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              retryPostAborted = true;
              reject(init.signal?.reason);
            }, { once: true });
          });
        }
        const body = JSON.parse(String(init.body)) as { records: BrowserIngestRecord[] };
        for (const rec of body.records) {
          if (rec.signal === 'log') deliveredC.push(rec.event);
        }
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMockC);

    activeHandle = initBrowserTelemetry({
      flushIntervalMs: 60_000,
      ingestTimeoutMs: 50,
      backoffBaseMs: 200,
    });
    await activeHandle.ready;

    logUiEvent('info', 'STALLED_RETRY_POST');
    const flushC1 = activeHandle.flush();
    await retryPostCStarted.promise;
    expect(postCallC).toBe(2);

    await vi.advanceTimersByTimeAsync(50);
    await flushC1;
    expect(retryPostAborted).toBe(true);

    await vi.advanceTimersByTimeAsync(200);
    await activeHandle.flush();
    expect(postCallC).toBe(3);
    expect(deliveredC).toContain('STALLED_RETRY_POST');
  });

  it('notifyAuthReady clears 401 auth backoff, but preserves 429 Retry-After and 500 server-error backoff', async () => {
    vi.useFakeTimers();
    let ingestMode: '401' | '429' | '500' | '204' = '401';
    let ingestAttempts = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-pause-reason' });
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        ingestAttempts += 1;
        if (ingestMode === '401') return Response.json({ code: 'AUTH_REQUIRED' }, { status: 401 });
        if (ingestMode === '429') return new Response(null, { status: 429, headers: { 'Retry-After': '10' } });
        if (ingestMode === '500') return new Response(null, { status: 500 });
        return new Response(null, { status: 204 });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000, backoffBaseMs: 5_000 });
    await activeHandle.ready;

    // 1. 401 auth backoff IS cleared by notifyAuthReady()
    logUiEvent('info', 'PAUSE_401');
    await activeHandle.flush();
    expect(ingestAttempts).toBe(1);
    await activeHandle.flush();
    expect(ingestAttempts).toBe(1); // still paused

    ingestMode = '204';
    activeHandle.notifyAuthReady();
    await activeHandle.flush();
    expect(ingestAttempts).toBe(2); // cleared immediately!

    // 2. 429 Retry-After backoff is NOT cleared by notifyAuthReady() (even via successful /api/me)
    ingestMode = '429';
    logUiEvent('info', 'PAUSE_429');
    await activeHandle.flush();
    expect(ingestAttempts).toBe(3);

    ingestMode = '204';
    await tracedFetch('/api/me'); // triggers notifyAuthReady()
    activeHandle.notifyAuthReady();
    await activeHandle.flush();
    expect(ingestAttempts).toBe(3); // MUST remain paused until Retry-After elapses!

    await vi.advanceTimersByTimeAsync(10_000);
    await activeHandle.flush();
    expect(ingestAttempts).toBe(4); // flushes after Retry-After expires

    // 3. 500 server-error backoff is NOT cleared by notifyAuthReady()
    ingestMode = '500';
    logUiEvent('info', 'PAUSE_500');
    await activeHandle.flush();
    expect(ingestAttempts).toBe(5);

    ingestMode = '204';
    await tracedFetch('/api/me'); // triggers notifyAuthReady()
    activeHandle.notifyAuthReady();
    await activeHandle.flush();
    expect(ingestAttempts).toBe(5); // MUST remain paused!

    await vi.advanceTimersByTimeAsync(5_000);
    await activeHandle.flush();
    expect(ingestAttempts).toBe(6); // flushes after backoff expires
  });

  it('handles visibilitychange:hidden, 429/500/400/network errors, 403 CSRF refresh failure, auto-flush, and re-init cleanly', async () => {
    vi.useFakeTimers();
    let mode: '429' | '500' | 'net' | '400' | '403-other' | '403-csrf-fail' | 'ok' = '429';
    let csrfAvailable = true;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') {
        if (!csrfAvailable) return new Response(null, { status: 503 });
        return Response.json({ csrfToken: 'csrf-edge' });
      }
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        if (mode === '429') return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
        if (mode === '500') return new Response(null, { status: 500 });
        if (mode === 'net') throw new TypeError('offline');
        if (mode === '400') return Response.json({ code: 'INVALID_REQUEST' }, { status: 400 });
        if (mode === '403-other') return Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
        if (mode === '403-csrf-fail') {
          csrfAvailable = false;
          return Response.json({ code: 'CSRF_INVALID' }, { status: 403 });
        }
        return new Response(null, { status: 204 });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Calling trackAction and logUiEvent before init is a safe passthrough / no-op
    expect(await trackAction('plain.action', {}, () => 42)).toBe(42);
    logUiEvent('debug', 'NOOP_BEFORE_INIT');

    // First init, then re-init cleanly replaces previous handle
    const first = initBrowserTelemetry({ flushIntervalMs: 500, backoffBaseMs: 200, maxBatch: 2 });
    await first.ready;
    activeHandle = initBrowserTelemetry({ flushIntervalMs: 500, backoffBaseMs: 200, maxBatch: 2 });
    await activeHandle.ready;

    // 429 with Retry-After requeues and backs off; then periodic timer fires and hits 500
    logUiEvent('info', 'EDGE_RETRY', { 'ui.component': 'Edge', password: 'drop', 'ui.action': 'ghp_1234567890abcdef', empty: '   ', flag: true, count: 3 }, new Error('safe'));
    await activeHandle.flush();
    mode = '500';
    await vi.advanceTimersByTimeAsync(1_500);

    // Advance past 500 backoff -> network failure requeues and backs off
    mode = 'net';
    await vi.advanceTimersByTimeAsync(2_500);

    // Advance past network backoff -> 403 CSRF_INVALID where CSRF refresh fails requeues and backs off with auth reason
    mode = '403-csrf-fail';
    await vi.advanceTimersByTimeAsync(5_000);
    activeHandle.notifyAuthReady();

    // Restore CSRF, test 403 non-CSRF drops batch, then 400 drops batch
    csrfAvailable = true;
    mode = '403-other';
    await activeHandle.flush();
    mode = '400';
    logUiEvent('warn', 'EDGE_400');
    await activeHandle.flush();

    // Success + visibilitychange:hidden keepalive flush + explicit traceId/spanId on recordLog
    mode = 'ok';
    activeHandle.recordLog({
      level: 'info',
      event: 'EDGE_VISIBILITY',
      traceId: '11111111111111111111111111111111',
      spanId: '2222222222222222',
    });
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));

    // Oversized single record (>60KB) is dropped cleanly, and two ~35KB records split across batches
    const hugeAttrs: Record<string, string> = {};
    for (let i = 0; i < 160; i += 1) {
      hugeAttrs[`k_${i}`] = 'x'.repeat(450);
    }
    activeHandle.recordLog({ level: 'info', event: 'OVERSIZED', attrs: hugeAttrs });
    await activeHandle.flush();

    const halfAttrs: Record<string, string> = {};
    for (let i = 0; i < 80; i += 1) {
      halfAttrs[`h_${i}`] = 'y'.repeat(450);
    }
    activeHandle.recordLog({ level: 'info', event: 'HALF_1', attrs: halfAttrs });
    activeHandle.recordLog({ level: 'info', event: 'HALF_2', attrs: halfAttrs });
    logUiEvent('info', 'AFTER_OVERSIZED');
    await activeHandle.flush();
    await activeHandle.flush();

    // Flush when CSRF token is unavailable (network error / empty payload) backs off cleanly, and pagehide without CSRF is a no-op
    await activeHandle.shutdown();
    let csrfMode: 'throw' | 'empty' = 'throw';
    const noCsrfFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') {
        if (csrfMode === 'throw') throw new TypeError('csrf offline');
        return Response.json({});
      }
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', noCsrfFetch);
    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000, backoffBaseMs: 500 });
    await activeHandle.ready;
    logUiEvent('info', 'NO_CSRF_LOG');
    window.dispatchEvent(new Event('pagehide'));
    csrfMode = 'empty';
    await activeHandle.flush();
    expect(parseIngestedBatches(noCsrfFetch.mock.calls)).toHaveLength(0);
    await activeHandle.shutdown();
    vi.stubGlobal('fetch', fetchMock);
    // Also exercise deferred document load listener (readyState !== 'complete')
    const readyStateDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'readyState');
    Object.defineProperty(document, 'readyState', { value: 'interactive', configurable: true });
    activeHandle = initBrowserTelemetry({ flushIntervalMs: 500, backoffBaseMs: 200, maxBatch: 2 });
    window.dispatchEvent(new Event('load'));
    if (readyStateDesc) {
      Object.defineProperty(document, 'readyState', readyStateDesc);
    } else {
      Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
    }
    await activeHandle.ready;

    // Verify cross-origin fetch (no traceparent), existing traceparent preserved, aborted signal, and plain/prefixed action names
    let crossOriginTp: string | null = null;
    let preservedTp: string | null = null;
    const origImpl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://example.test/ext') {
        crossOriginTp = new Headers(init?.headers).get('traceparent');
        return Response.json({ ok: true });
      }
      if (url === '/api/me') {
        preservedTp = new Headers(init?.headers).get('traceparent');
        return Response.json({ ok: true });
      }
      if (url === '/api/aborted-signal') {
        throw new Error('aborted');
      }
      return origImpl(input, init);
    });
    await tracedFetch('https://example.test/ext');
    expect(crossOriginTp).toBeNull();
    await tracedFetch('/api/me', { headers: { traceparent: '00-11111111111111111111111111111111-2222222222222222-01' } });
    expect(preservedTp).toBe('00-11111111111111111111111111111111-2222222222222222-01');
    const abortedCtl = new AbortController();
    abortedCtl.abort();
    await expect(tracedFetch('/api/aborted-signal', { signal: abortedCtl.signal })).rejects.toThrow();
    expect(normalizeApiRoute('/')).toBe('/');
    expect(normalizeApiRoute('/overview?x=1')).toBe('/overview');
    expect(normalizeApiRoute('http://[::1')).toBe('/unknown');

    // Span with ERROR status without explicit SafeErrorInfo gets fallback UI_SPAN_ERROR
    const rawErrSpan = trace.getTracer('software-factory-web').startSpan('ui.raw.error');
    rawErrSpan.setStatus({ code: SpanStatusCode.ERROR });
    rawErrSpan.end();

    // Concurrent flush calls share inFlight promise cleanly
    await trackAction('sync.now', {}, () => 'a');
    await trackAction('ui.action.sync_prefixed', {}, () => 'b');
    await Promise.all([activeHandle.flush(), activeHandle.flush()]);
    for (let i = 0; i < 8; i += 1) {
      await activeHandle.flush();
    }

    // Direct normalizeBrowserError branches (string code, non-code string, cause cycle, primitive, >6 frames, assets without col)
    expect(normalizeBrowserError('CUSTOM_CODE')).toEqual({ type: 'Error', code: 'CUSTOM_CODE' });
    expect(normalizeBrowserError('not a safe code with spaces', 'SAFE_FALLBACK')).toEqual({ type: 'Error', code: 'SAFE_FALLBACK' });
    expect(normalizeBrowserError(null, 'bad fallback!')).toEqual({ type: 'Error', code: 'UI_ERROR' });
    const cyclic: Record<string, unknown> = {};
    cyclic['cause'] = cyclic;
    expect(normalizeBrowserError(cyclic, 'CYCLE_FALLBACK')).toEqual({ type: 'Error', code: 'CYCLE_FALLBACK' });
    expect(normalizeBrowserError({
      cause: { statusCode: 502 },
      stack: [
        '  at fn (http://x/assets/app.js:10)',
        '  at a (http://x/src/a.ts:1:1)',
        '  at b (http://x/src/b.ts:2:1)',
        '  at c (http://x/src/c.ts:3:1)',
        '  at d (http://x/src/d.ts:4:1)',
        '  at e (http://x/src/e.ts:5:1)',
        '  at f (http://x/src/f.ts:6:1)',
      ].join('\n'),
    })).toEqual({
      type: 'Error',
      code: 'HTTP_502',
      frames: ['assets/app.js:10', 'src/a.ts:1', 'src/b.ts:2', 'src/c.ts:3', 'src/d.ts:4', 'src/e.ts:5'],
    });

    const delivered = allIngestedRecords(fetchMock.mock.calls);
    expect(delivered.some((r) => r.signal === 'log' && r.event === 'EDGE_VISIBILITY')).toBe(true);
    expect(delivered.some((r) => r.signal === 'log' && r.event === 'AFTER_OVERSIZED')).toBe(true);
    expect(delivered.some((r) => r.signal === 'log' && r.event === 'OVERSIZED')).toBe(false);
    expect(delivered.some((r) => r.signal === 'trace' && r.name === 'ui.action.sync.now')).toBe(true);
    expect(delivered.some((r) => r.signal === 'trace' && r.name === 'ui.action.sync_prefixed')).toBe(true);
    expect(delivered.some((r) => r.signal === 'trace' && r.name === 'ui.raw.error' && r.error?.code === 'UI_SPAN_ERROR')).toBe(true);
  });
});

describe('portal workflow action coverage & standalone fetch audit', () => {
  const mounted: { app: ReturnType<typeof mount>; target: HTMLDivElement }[] = [];

  function mountComponent<P extends Record<string, unknown>>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Component: any,
    props: P,
    ctx?: Map<unknown, unknown>,
  ) {
    const target = document.createElement('div');
    document.body.append(target);
    const app = mount(Component, { target, props, ...(ctx ? { context: ctx } : {}) });
    mounted.push({ app, target });
    return { app, target };
  }

  afterEach(async () => {
    while (mounted.length > 0) {
      const entry = mounted.pop()!;
      await unmount(entry.app);
      entry.target.remove();
    }
  });

  it('routes standalone client fetches (capability-client, runners-client, jobs-model) through tracedFetch with traceparent', async () => {
    const seen = new Map<string, string | null>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-clients' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      seen.set(`${(init?.method ?? 'GET').toUpperCase()} ${url}`, new Headers(init?.headers).get('traceparent'));
      if (url === '/api/settings/skills') return Response.json({ items: [{ name: 'audit-skill' }] });
      if (url === '/api/settings/mcp-servers') return Response.json({ items: [{ name: 'docs-mcp' }] });
      if (url === '/api/copilot/accounts') return Response.json({ defaultAccountId: null, items: [] });
      if (url === '/api/runners') {
        return Response.json({
          gateway: { state: 'ready', endpointId: 'ep-1', error: null },
          settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
          runners: [],
        });
      }
      if (url === '/api/settings/byoc' && init?.method === 'PATCH') {
        return Response.json({ version: 2, relayMode: 'none', relayUrl: null, accountSessionLimit: 4 });
      }
      if (url === '/api/settings/skills/s-1' && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const controller = new AbortController();
    await sendStore('/api/settings/skills/s-1', 'DELETE', undefined, controller.signal);
    await readRunners(controller.signal);
    await updateByocSettings({ version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 4 }, controller.signal);
    await loadFactoryCatalogs(async () => ({ models: [] }), controller.signal);

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    expect(seen.get('DELETE /api/settings/skills/s-1')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(seen.get('GET /api/runners')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(seen.get('PATCH /api/settings/byoc')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(seen.get('GET /api/settings/skills')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(seen.get('GET /api/copilot/accounts')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    const httpRoutes = records
      .filter((r) => r.signal === 'trace' && r.name === 'ui.http.request')
      .map((r) => `${String(r.attrs['http.request.method'])} ${String(r.attrs['http.route'])}`);
    expect(httpRoutes).toContain('DELETE /api/settings/skills/:id');
    expect(httpRoutes).toContain('GET /api/runners');
    expect(httpRoutes).toContain('PATCH /api/settings/byoc');
    expect(httpRoutes).toContain('GET /api/copilot/accounts');
  });

  it('wraps RunLaunch start in ui.action.run.launch linked to child POST /api/connections/:id/runs', async () => {
    let runPostTraceparent: string | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-run' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/connections/conn-1/run-options') {
        return Response.json({
          copilotAccountId: 'copilot-1',
          start: { available: true },
          workModes: { github_managed: { available: true }, factory_managed: { available: true } },
          models: {
            availability: { available: true },
            items: [
              { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: [], workModes: ['github_managed', 'factory_managed'] },
              { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', family: 'anthropic', supportedEfforts: [], workModes: ['github_managed', 'factory_managed'] },
            ],
          },
          defaults: {
            workMode: 'factory_managed',
            planner: { model: 'gpt-5' },
            implementer: { model: 'gpt-5' },
            reviewer: { model: 'claude-sonnet-4.5' },
            merger: { model: 'claude-sonnet-4.5' },
          },
          limits: { maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2, maxConflictAttempts: 3, conflictStageMs: 1_800_000 },
        });
      }
      if (url === '/api/connections/conn-1/runs' && init?.method === 'POST') {
        runPostTraceparent = new Headers(init.headers).get('traceparent');
        return Response.json({ state: 'planning', runId: 'run-42' }, { status: 202 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const issue: ApiDto<'issue'>['issue'] = {
      key: '42', title: 'Secret internal title should not leak', url: 'https://github.com/org/repo/issues/42',
      state: 'open', author: null, createdAt: '2026-11-28T10:00:00.000Z', assignees: [],
      revision: null, taskId: null, linkedPr: null, launch: { available: true }, run: null,
    };
    const onStarted = vi.fn();
    mountComponent(
      RunLaunch,
      { issue, connectionId: 'conn-1', lifetime: new AbortController().signal, onStarted, onAccessLost: () => false },
      shellContext({ showToast: vi.fn(), navigate: vi.fn() }),
    );

    const startBtn = page.getByRole('button', { name: 'Start run', exact: true });
    await expect.element(startBtn).toBeEnabled();
    await startBtn.click();
    await vi.waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-42'));

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    const actionSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.run.launch');
    expect(actionSpan).toBeDefined();
    if (actionSpan?.signal === 'trace') {
      expect(actionSpan.attrs['connection.id']).toBe('conn-1');
      expect(actionSpan.attrs['run.mode']).toBe('factory_managed');
      expect(runPostTraceparent).toMatch(new RegExp(`^00-${actionSpan.traceId}-[0-9a-f]{16}-01$`));
      const childPost = records.find(
        (r) =>
          r.signal === 'trace' &&
          r.name === 'ui.http.request' &&
          r.attrs['http.request.method'] === 'POST' &&
          r.attrs['http.route'] === '/api/connections/:id/runs' &&
          r.traceId === actionSpan.traceId &&
          r.parentSpanId === actionSpan.spanId,
      );
      expect(childPost).toBeDefined();
    }
    expect(records.filter((r) => r.signal === 'metric' && r.name === 'ui.actions.count')).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain('Secret internal title should not leak');
  });

  it('wraps RunnersPage BYOC settings save in ui.action.settings.save_byoc linked to PATCH /api/settings/byoc', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-byoc' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/runners') {
        return Response.json({
          gateway: { state: 'ready', reason: null, endpointId: 'ep-1', directAddresses: ['127.0.0.1:41234'], relayUrl: null },
          settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
          runners: [],
        });
      }
      if (url === '/api/settings/byoc' && init?.method === 'PATCH') {
        return Response.json({ version: 2, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const showToast = vi.fn();
    mountComponent(RunnersPage, {}, shellContext({ showToast, navigate: vi.fn() }));
    const saveBtn = page.getByRole('button', { name: 'Save', exact: true });
    await expect.element(saveBtn).toBeVisible();
    await saveBtn.click();
    await vi.waitFor(() => {
      expect(showToast).toHaveBeenCalledWith('BYOC settings saved.');
      expect(fetchMock.mock.calls.filter(([u]) => String(u) === '/api/runners').length).toBeGreaterThanOrEqual(2);
    });
    // Wait for saveSettings' trackAction finally block to finish ending the span
    await vi.waitFor(() => expect(saveBtn.element()).not.toBeDisabled());

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    const actionSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.settings.save_byoc');
    expect(actionSpan).toBeDefined();
    if (actionSpan?.signal === 'trace') {
      const childPatch = records.find(
        (r) =>
          r.signal === 'trace' &&
          r.name === 'ui.http.request' &&
          r.attrs['http.request.method'] === 'PATCH' &&
          r.attrs['http.route'] === '/api/settings/byoc' &&
          r.traceId === actionSpan.traceId &&
          r.parentSpanId === actionSpan.spanId,
      );
      expect(childPatch).toBeDefined();
    }
  });

  it('wraps Workbench repo sync in ui.action.work.repo_sync linked to POST /api/connections/:id/sync', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-sync' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/connections') {
        return Response.json({
          items: [{
            id: 'conn-1', repoId: 'repo-1', name: 'secret-owner/secret-repo', provider: 'github',
            host: 'github.com', repositoryUrl: 'https://github.com/secret-owner/secret-repo',
            accountLabel: 'owner', state: 'connected', access: 'checked',
          }],
        });
      }
      if (url.startsWith('/api/connections/conn-1/runs')) return Response.json({ items: [], nextCursor: null });
      if (url.startsWith('/api/connections/conn-1/issues')) {
        return Response.json({ items: [], nextCursor: null, freshness: 'fresh', fetchedAt: '2026-12-13T10:00:00.000Z' });
      }
      if (url === '/api/connections/conn-1/sync' && init?.method === 'POST') {
        return Response.json({ operationId: 'op-1' }, { status: 202 });
      }
      if (url === '/api/operations/op-1') {
        return Response.json({ operationId: 'op-1', state: 'completed' });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    mountComponent(Workbench, {}, shellContext({ scope: null, scopeName: null }));
    const syncBtn = page.getByRole('button', { name: 'Sync', exact: true });
    await expect.element(syncBtn).toBeEnabled();
    await syncBtn.click();
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(([u]) => String(u) === '/api/operations/op-1')).toBe(true);
    });
    // Wait for sync()'s trackAction finally block to finish ending the span
    await expect.element(syncBtn).toBeEnabled();

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    const actionSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.work.repo_sync');
    expect(actionSpan).toBeDefined();
    if (actionSpan?.signal === 'trace') {
      expect(actionSpan.attrs['connection.id']).toBe('conn-1');
      const childSync = records.find(
        (r) =>
          r.signal === 'trace' &&
          r.name === 'ui.http.request' &&
          r.attrs['http.request.method'] === 'POST' &&
          r.attrs['http.route'] === '/api/connections/:id/sync' &&
          r.traceId === actionSpan.traceId &&
          r.parentSpanId === actionSpan.spanId,
      );
      expect(childSync).toBeDefined();
    }
    expect(JSON.stringify(records)).not.toContain('secret-repo');
  });

  it('wraps JobsPage job pause toggle in ui.action.job.toggle linked to POST /api/connections/:id/jobs/:jobId/status', async () => {
    const jobFixture = {
      id: 'job-1',
      connectionId: 'conn-1',
      targetRepo: 'org/repo',
      name: 'nightly-triage',
      description: 'Daily triage',
      status: 'active',
      currentVersion: 1,
      updatedAt: '2026-12-13T10:00:00.000Z',
      contract: {
        cron: '30 7 * * 1-5', timezone: 'UTC', targetBranch: 'main', model: 'gpt-5',
        reasoningEffort: 'medium', runtime: 'factory_managed', skills: [], mcpServers: [], outputPolicy: 'report_only',
      },
      versions: [{ version: 1, createdAt: '2026-12-13T10:00:00.000Z', note: 'Initial', instructions: '# Check' }],
      executions: [],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-job' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/jobs') {
        return Response.json({
          items: [jobFixture],
          repositories: [{
            connectionId: 'conn-1', name: 'org/repo', provider: 'github',
            artifactBranch: { state: 'ready', branchName: 'factory/artifacts', reasonCode: null },
          }],
        });
      }
      if (url === '/api/settings/skills' || url === '/api/settings/mcp-servers') return Response.json({ items: [] });
      if (url === '/api/copilot/accounts') return Response.json({ defaultAccountId: null, items: [] });
      if (url === '/api/connections/conn-1/jobs/job-1/status' && init?.method === 'POST') {
        return Response.json({ ...jobFixture, status: 'paused', updatedAt: '2026-12-13T10:05:00.000Z' });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    mountComponent(JobsPage, {});
    const pauseBtn = page.getByRole('button', { name: 'Pause' });
    await expect.element(pauseBtn).toBeVisible();
    await pauseBtn.click();
    await expect.element(page.getByRole('button', { name: 'Resume' })).toBeVisible();

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    const actionSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.job.toggle');
    expect(actionSpan).toBeDefined();
    if (actionSpan?.signal === 'trace') {
      expect(actionSpan.attrs['job.id']).toBe('job-1');
      expect(actionSpan.attrs['connection.id']).toBe('conn-1');
      const childPost = records.find(
        (r) =>
          r.signal === 'trace' &&
          r.name === 'ui.http.request' &&
          r.attrs['http.request.method'] === 'POST' &&
          r.attrs['http.route'] === '/api/connections/:id/jobs/:jobId/status' &&
          r.traceId === actionSpan.traceId &&
          r.parentSpanId === actionSpan.spanId,
      );
      expect(childPost).toBeDefined();
    }
    expect(records.filter((r) => r.signal === 'metric' && r.name === 'ui.actions.count')).toHaveLength(1);
  });

  it('tracks AppShell ScopePicker selection and InsightsRunsDrawer filter reload without double-counting', async () => {
    const agg = {
      runs: 1, measuredRuns: 1, sessions: 1, credits: 2.5, averageCreditsPerRun: 2.5,
      premiumRequests: 1, unmeasuredRuns: 0, unmeasuredSessions: 0,
    };
    const insightsSummary = {
      range: '7d',
      repositories: [{ id: 'repo-1', connectionId: 'conn-1', name: 'org/private-repo', provider: 'github' }],
      unchecked: [],
      totals: agg,
      models: [{ model: 'gpt-5', ...agg }],
      stages: [{ stage: 'review', ...agg }],
      modelStages: [{ model: 'gpt-5', stage: 'review', ...agg }],
      costBuckets: [],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-ins' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/build') return Response.json({ revision: null, builtAt: null, runUrl: null });
      if (url === '/api/me') return Response.json({ user: { login: 'owner', displayName: 'Owner', avatarUrl: null } });
      if (url === '/api/connections') {
        return Response.json({
          items: [{
            id: 'conn-1', repoId: 'repo-1', name: 'org/private-repo', provider: 'github', host: 'github.com',
            repositoryUrl: 'https://github.com/org/private-repo', accountLabel: 'me', state: 'connected', access: 'checked',
          }],
        });
      }
      if (url === '/api/copilot/accounts') return Response.json({ defaultAccountId: null, items: [] });
      if (url === '/api/runners') {
        return Response.json({
          gateway: { state: 'ready', reason: null, endpointId: 'ep-1', directAddresses: [], relayUrl: null },
          settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
          runners: [],
        });
      }
      if (url.startsWith('/api/runs?')) return Response.json({ items: [], nextCursor: null });
      if (url.startsWith('/api/settings/') || url === '/api/skills' || url === '/api/mcp-servers') {
        return Response.json({ items: [] });
      }
      if (url.startsWith('/api/insights?')) return Response.json(insightsSummary);
      if (url.startsWith('/api/insights/runs?')) return Response.json({ items: [], nextCursor: null });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    const originalUrl = location.href;
    const originalTitle = document.title;
    try {
      // 1. ScopePicker selection inside AppShell — single ui.action.scope.change span & metric
      history.replaceState(null, '', '/insights');
      sessionStorage.removeItem('factory.scope');
      const shellMount = mountComponent(AppShell, {});
      const scopeTrigger = page.getByRole('button', { name: 'All repositories' });
      await expect.element(scopeTrigger).toBeVisible();
      await vi.waitFor(() => {
        expect(fetchMock.mock.calls.some(([u]) => String(u) === '/api/connections')).toBe(true);
      });
      await scopeTrigger.click();
      const repoOption = page.getByRole('button', { name: /private-repo/ });
      await expect.element(repoOption).toBeVisible();
      await repoOption.click();

      // Unmount AppShell before testing standalone InsightsPage drawer & range controls
      await unmount(shellMount.app);
      shellMount.target.remove();
      mounted.pop();

      // 2. InsightsPage drawer open, InsightsRunsDrawer awaited filter change, and range change
      mountComponent(InsightsPage, {}, shellContext({ scope: null, scopeName: null }));
      const inspectBtn = page.getByRole('button', { name: /Inspect runs/ });
      await expect.element(inspectBtn).toBeVisible();
      await inspectBtn.click();
      await expect.element(page.getByRole('heading', { name: /Matching runs/ })).toBeVisible();

      // Change model filter inside InsightsRunsDrawer — must await /api/insights/runs & emit once
      await page.getByLabelText('Filter model').selectOptions('gpt-5');
      await vi.waitFor(() => {
        expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/insights/runs?') && String(u).includes('model=gpt-5'))).toBe(true);
      });

      await page.getByLabelText('Date range').selectOptions('30d');
      await vi.waitFor(() => {
        expect(fetchMock.mock.calls.some(([u]) => String(u).includes('range=30d'))).toBe(true);
      });
      await vi.waitFor(() => {
        expect(page.getByLabelText('Date range').element()).toHaveValue('30d');
      });

      await activeHandle.flush();
      const records = allIngestedRecords(fetchMock.mock.calls);

      // Scope click: exactly 1 ui.action.scope.change span, 0 scope.select spans, 1 metric
      const scopeSpans = records.filter(
        (r): r is Extract<BrowserIngestRecord, { signal: 'trace' }> =>
          r.signal === 'trace' && r.name.startsWith('ui.action.scope.'),
      );
      expect(scopeSpans).toHaveLength(1);
      expect(scopeSpans[0]!.name).toBe('ui.action.scope.change');
      expect(scopeSpans[0]!.attrs['ui.scope_kind']).toBe('repository');

      const scopeMetrics = records.filter(
        (r) => r.signal === 'metric' && r.name === 'ui.actions.count' && String(r.attrs['ui.action']).startsWith('ui.action.scope.'),
      );
      expect(scopeMetrics).toHaveLength(1);

      // Drawer open: child GET /api/insights/runs linked to drawer_open span
      const drawerSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.insights.drawer_open');
      expect(drawerSpan).toBeDefined();
      if (drawerSpan?.signal === 'trace') {
        const childRunsGet = records.find(
          (r) =>
            r.signal === 'trace' &&
            r.name === 'ui.http.request' &&
            r.attrs['http.route'] === '/api/insights/runs' &&
            r.traceId === drawerSpan.traceId &&
            r.parentSpanId === drawerSpan.spanId,
        );
        expect(childRunsGet).toBeDefined();
      }

      // InsightsRunsDrawer filter change: exactly 1 span & 1 metric, and awaits child GET /api/insights/runs
      const filterSpans = records.filter((r) => r.signal === 'trace' && r.name === 'ui.action.insights.filter_change');
      expect(filterSpans).toHaveLength(1);
      const filterSpan = filterSpans[0]!;
      if (filterSpan.signal === 'trace') {
        const childFilteredRunsGet = records.find(
          (r) =>
            r.signal === 'trace' &&
            r.name === 'ui.http.request' &&
            r.attrs['http.route'] === '/api/insights/runs' &&
            r.traceId === filterSpan.traceId &&
            r.parentSpanId === filterSpan.spanId,
        );
        expect(childFilteredRunsGet).toBeDefined();
      }
      const filterMetrics = records.filter(
        (r) => r.signal === 'metric' && r.name === 'ui.actions.count' && r.attrs['ui.action'] === 'ui.action.insights.filter_change',
      );
      expect(filterMetrics).toHaveLength(1);

      // Range change: 1 span & 1 metric
      const rangeSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.insights.range_change');
      expect(rangeSpan).toBeDefined();
      const totalActionMetrics = records.filter((r) => r.signal === 'metric' && r.name === 'ui.actions.count');
      expect(totalActionMetrics).toHaveLength(4); // scope.change + drawer_open + filter_change + range_change
      expect(JSON.stringify(records)).not.toContain('private-repo');
    } finally {
      history.replaceState(null, '', originalUrl);
      document.title = originalTitle;
      sessionStorage.removeItem('factory.scope');
    }
  });

  it('emits exactly one ui.action and ui.actions.count metric for ConflictRecovery submit inside RunView', async () => {
    const ok = { available: true as const };
    const off = { available: false as const, reasonCode: 'ACTION_UNAVAILABLE' };
    const detail: ApiDto<'runDetail'> = {
      run: {
        runId: 'run-99', workItemKey: '42', title: 'Resolve merge conflicts',
        issueUrl: 'https://github.com/contoso/repo/issues/42',
        state: 'needs_attention', workMode: 'github_managed', pieceCounts: {},
        liveSessions: 0, usage: { measured: 1, unmeasuredSessions: 0 },
        updatedAt: '2026-12-03T12:00:00.000Z',
      },
      pull: { number: 84, url: 'https://github.com/contoso/repo/pull/84' },
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'gpt-5', reasoningEffort: null },
      reviewer: { model: 'claude-sonnet-5', reasoningEffort: null, sameFamily: true },
      attention: { code: 'CONFLICT_RESOLUTION_FAILED', note: null },
      plan: null, previousPlan: null, revisionsLeft: 1, pieces: [], sessions: [],
      actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, stop: ok, retryConflicts: ok },
      activity: [], observedAt: '2026-12-03T12:00:00.000Z',
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-conflict' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/runs/run-99') return Response.json(detail);
      if (url === '/api/runs/run-99/actions' && init?.method === 'POST') {
        return Response.json({ accepted: true }, { status: 202 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await activeHandle.ready;

    mountComponent(RunView, {
      runId: 'run-99',
      lifetime: new AbortController().signal,
      onAccessLost: () => false,
    });

    const openBtn = page.getByRole('button', { name: 'Re-launch with instructions' });
    await expect.element(openBtn).toBeVisible();
    await openBtn.click();
    await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(([u, init]) => String(u) === '/api/runs/run-99/actions' && init?.method === 'POST')).toBe(true);
    });
    await expect.element(page.getByText('Re-launching conflict resolution.')).toBeVisible();

    await activeHandle.flush();
    const records = allIngestedRecords(fetchMock.mock.calls);

    const actionSpans = records.filter(
      (r): r is Extract<BrowserIngestRecord, { signal: 'trace' }> =>
        r.signal === 'trace' && r.name.startsWith('ui.action.'),
    );
    expect(actionSpans).toHaveLength(1);
    const actionSpan = actionSpans[0]!;
    expect(actionSpan.name).toBe('ui.action.run.conflict_recovery');
    const childActionPost = records.find(
      (r) =>
        r.signal === 'trace' &&
        r.name === 'ui.http.request' &&
        r.attrs['http.request.method'] === 'POST' &&
        r.attrs['http.route'] === '/api/runs/:id/actions' &&
        r.traceId === actionSpan.traceId &&
        r.parentSpanId === actionSpan.spanId,
    );
    expect(childActionPost).toBeDefined();
    const actionMetrics = records.filter((r) => r.signal === 'metric' && r.name === 'ui.actions.count');
    expect(actionMetrics).toHaveLength(1);
  });

  it('covers deferred load event, domComplete fallback, explicit log trace ids, and visible visibilitychange', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-edge' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const readyDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'readyState');
    const visDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'interactive' });
    const navSpy = vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{
      startTime: 0,
      domainLookupStart: 1,
      domainLookupEnd: 2,
      connectStart: 2,
      connectEnd: 4,
      requestStart: 4,
      responseStart: 10,
      domInteractive: 20,
      domComplete: 45,
      loadEventEnd: 0,
    } as unknown as PerformanceEntry]);
    try {
      activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
      await activeHandle.ready;

      window.dispatchEvent(new Event('load'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));

      activeHandle.recordLog({
        level: 'info',
        event: 'EXPLICIT_TRACE_LOG',
        traceId: '1'.repeat(32),
        spanId: '2'.repeat(16),
      });

      await activeHandle.flush();
      const records = allIngestedRecords(fetchMock.mock.calls);
      const docSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.document.load');
      expect(docSpan).toBeDefined();
      if (docSpan?.signal === 'trace') {
        expect(docSpan.attrs['ui.load.total_ms']).toBe(45);
      }
      const explicitLog = records.find((r) => r.signal === 'log' && r.event === 'EXPLICIT_TRACE_LOG');
      expect(explicitLog).toMatchObject({ traceId: '1'.repeat(32), spanId: '2'.repeat(16) });
    } finally {
      navSpy.mockRestore();
      if (readyDescriptor) Object.defineProperty(document, 'readyState', readyDescriptor);
      else delete (document as unknown as Record<string, unknown>)['readyState'];
      if (visDescriptor) Object.defineProperty(document, 'visibilityState', visDescriptor);
      else delete (document as unknown as Record<string, unknown>)['visibilityState'];
    }
  });

  it('requeues failed flushes triggered by visibilitychange:hidden instead of dropping them via keepalive', async () => {
    let ingestAttempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(ENABLED_CONFIG);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-vis' });
      if (url === '/api/telemetry/ingest') {
        ingestAttempts += 1;
        expect(init?.keepalive).toBeUndefined();
        if (ingestAttempts === 1) return new Response(null, { status: 500 });
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const visDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
    try {
      activeHandle = initBrowserTelemetry({ flushIntervalMs: 60_000, backoffBaseMs: 100 });
      await activeHandle.ready;

      activeHandle.recordLog({ level: 'info', event: 'TAB_HIDE_SURVIVES_500' });

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));

      await vi.waitFor(() => expect(ingestAttempts).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 130));
      await activeHandle.flush();
      expect(ingestAttempts).toBe(2);

      const records = allIngestedRecords(fetchMock.mock.calls.filter(([u]) => String(u) === '/api/telemetry/ingest').slice(1));
      expect(records.some((r) => r.signal === 'log' && r.event === 'TAB_HIDE_SURVIVES_500')).toBe(true);
    } finally {
      if (visDescriptor) Object.defineProperty(document, 'visibilityState', visDescriptor);
      else delete (document as unknown as Record<string, unknown>)['visibilityState'];
    }
  });
});
