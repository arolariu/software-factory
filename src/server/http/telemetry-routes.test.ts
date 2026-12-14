import { get as httpGet } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserIngestRecord, TelemetryRecord } from '../../shared/api/telemetry-schemas.js';
import { buildApp } from '../build-app.js';
import { sha256Hex } from '../digest.js';
import { createRegistry } from '../identity/github-hosts.js';
import { openManagementRuntime } from '../management/runtime.js';
import { migrate } from '../persistence/migrations.js';
import { openDatabase } from '../persistence/open.js';
import { parseBackendTelemetryConfig } from '../telemetry/config.js';
import { createTelemetrySink } from '../telemetry/sink.js';
import { startBackendTelemetry, type BackendTelemetry } from '../telemetry/sdk.js';
import { registerTelemetryRoutes } from './telemetry-routes.js';

const BUILD = {
  revision: 'a'.repeat(40),
  builtAt: '2026-12-13T10:00:00.000Z',
  runUrl: null,
};
const ORIGIN = 'https://factory.example';
const OWNER_COOKIE = 'factory_session=owner-session';
const OWNER_CSRF = 'csrf-owner-fixture';

function sampleBrowserTrace(overrides: Partial<Extract<BrowserIngestRecord, { signal: 'trace' }>> = {}): Extract<BrowserIngestRecord, { signal: 'trace' }> {
  return {
    signal: 'trace',
    ts: '2026-12-13T12:00:00.000Z',
    startTimeUnixNano: '1765627200000000000',
    endTimeUnixNano: '1765627200050000000',
    traceId: '0123456789abcdef0123456789abcdef',
    spanId: '0123456789abcdef',
    name: 'ui.action.start_run',
    kind: 'internal',
    status: 'ok',
    durationMs: 50,
    attrs: { 'ui.route': '/runs/:id' },
    ...overrides,
  };
}

function sampleBrowserMetric(): Extract<BrowserIngestRecord, { signal: 'metric' }> {
  return {
    signal: 'metric',
    ts: '2026-12-13T12:00:01.000Z',
    name: 'ui.http.request.duration',
    kind: 'histogram',
    unit: 'ms',
    attrs: { 'ui.route': '/runs/:id', 'run.id': 'run-should-strip-from-metric', token: 'ghp_1234567890abcdefghij' },
    count: 1,
    sum: 42,
    min: 42,
    max: 42,
  };
}

function sampleBrowserLog(overrides: Partial<Extract<BrowserIngestRecord, { signal: 'log' }>> = {}): Extract<BrowserIngestRecord, { signal: 'log' }> {
  return {
    signal: 'log',
    ts: '2026-12-13T12:00:02.000Z',
    traceId: '0123456789abcdef0123456789abcdef',
    spanId: '0123456789abcdef',
    level: 'error',
    event: 'UI_UNHANDLED_ERROR',
    attrs: { 'ui.route': '/runs/:id' },
    ...overrides,
  };
}

function createFakeTelemetry(
  env: NodeJS.ProcessEnv = { NODE_ENV: 'production' },
  ringCapacity?: number,
): BackendTelemetry & {
  forwardSpy: ReturnType<typeof vi.fn>;
} {
  const sink = createTelemetrySink(ringCapacity !== undefined ? { ringCapacity } : undefined);
  const forwardSpy = vi.fn();
  return {
    config: parseBackendTelemetryConfig(env),
    sink,
    attachStdout: (stream) => sink.attachStdout(stream),
    attachFileSink: (dataDir) => sink.attachFileSink(dataDir),
    forwardBrowserRecords: forwardSpy,
    forceFlush: async () => undefined,
    shutdown: async () => {
      sink.closeAllStreams();
      await sink.flushAndClose();
    },
    forwardSpy,
  };
}

interface Fixture {
  app: FastifyInstance;
  telemetry: ReturnType<typeof createFakeTelemetry>;
  db: ReturnType<typeof openDatabase>;
  root: string;
  close(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  vi.restoreAllMocks();
});

async function createClaimedFixture(env: NodeJS.ProcessEnv = { NODE_ENV: 'production' }): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-routes-'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
  const db = openDatabase(join(root, 'factory.sqlite'));
  migrate(db);

  const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
    .registration('github.com', 'portal').binding;
  db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
  db.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
  db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
  db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
    .run(sha256Hex('owner-session'), OWNER_CSRF, binding, Date.now() + 300_000);

  const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN, githubClientId: 'factory-client' });
  if (!management.portal) throw new Error('Expected management portal');
  const telemetry = createFakeTelemetry(env);
  const app = await buildApp({
    db,
    staticRoot: root,
    build: BUILD,
    portal: management.portal,
    management,
    telemetry,
  });

  const close = async () => {
    await app.close();
    await management.close();
    await telemetry.shutdown();
    if (db.open) db.close();
    rmSync(root, { recursive: true, force: true });
  };
  cleanups.push(close);
  return { app, telemetry, db, root, close };
}

async function createUnclaimedFixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-unclaimed-'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
  const db = openDatabase(join(root, 'factory.sqlite'));
  migrate(db);
  const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN });
  const telemetry = createFakeTelemetry();
  const app = await buildApp({
    db,
    staticRoot: root,
    build: BUILD,
    management,
    telemetry,
  });

  const close = async () => {
    await app.close();
    await management.close();
    await telemetry.shutdown();
    if (db.open) db.close();
    rmSync(root, { recursive: true, force: true });
  };
  cleanups.push(close);
  return { app, telemetry, db, root, close };
}

describe('GET /api/telemetry/config', () => {
  it('returns non-secret browser telemetry config with Cache-Control: no-store', async () => {
    const { app } = await createClaimedFixture({
      NODE_ENV: 'production',
      OTEL_SERVICE_NAME: 'software-factory',
      OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
      OTEL_TRACES_SAMPLER_ARG: '0.25',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://secret-collector.example:4318',
      OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer secret-header-canary',
    });

    const response = await app.inject('/api/telemetry/config');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json();
    expect(body).toEqual({
      enabled: true,
      serviceName: 'software-factory-web',
      serviceVersion: expect.any(String),
      deploymentEnvironment: 'production',
      samplingRatio: 0.25,
      ingestPath: '/api/telemetry/ingest',
      flushIntervalMs: 2_000,
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('secret-collector');
    expect(serialized).not.toContain('secret-header-canary');
    expect(serialized).not.toContain('endpoint');
    expect(serialized).not.toContain('token');
    expect(serialized).not.toContain('headers');
  });

  it('returns enabled: false when OTEL_SDK_DISABLED=true and defaults ratio to 1 for always_on', async () => {
    const { app } = await createClaimedFixture({
      NODE_ENV: 'production',
      OTEL_SDK_DISABLED: 'true',
      OTEL_SERVICE_NAME: 'software-factory-web',
      OTEL_TRACES_SAMPLER: 'always_off',
    });

    const response = await app.inject('/api/telemetry/config');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({
      enabled: false,
      serviceName: 'software-factory-web',
      samplingRatio: 0,
      ingestPath: '/api/telemetry/ingest',
      flushIntervalMs: 2_000,
    });

    const ratioDefault = await createClaimedFixture({
      NODE_ENV: 'production',
      OTEL_TRACES_SAMPLER: 'traceidratio',
    });
    expect((await ratioDefault.app.inject('/api/telemetry/config')).json().samplingRatio).toBe(1);

    const alwaysOn = await createClaimedFixture({
      NODE_ENV: 'production',
      OTEL_TRACES_SAMPLER: 'always_on',
    });
    expect((await alwaysOn.app.inject('/api/telemetry/config')).json().samplingRatio).toBe(1);
  });

  it('redacts token-shaped or connection-string serviceName and deploymentEnvironment on unauthenticated /api/telemetry/config', async () => {
    const tokenService = 'ghp_configLeakCanary123456';
    const connEnv = 'Server=tcp:db.internal;Password=superSecretValue123';
    const { app } = await createClaimedFixture({
      NODE_ENV: 'production',
      OTEL_SERVICE_NAME: tokenService,
      OTEL_RESOURCE_ATTRIBUTES: `deployment.environment.name=${encodeURIComponent(connEnv)},service.namespace=ns-1,secret.key=Bearer%20rawSecret`,
    });

    const response = await app.inject('/api/telemetry/config');
    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(body['serviceName']).toBe('software-factory-web');
    expect(body['deploymentEnvironment']).toBe('development');
    expect(body['resourceAttributes']).toBeUndefined();
    const text = JSON.stringify(body);
    expect(text).not.toContain(tokenService);
    expect(text).not.toContain('superSecretValue123');
    expect(text).not.toContain('rawSecret');
  });
});

describe('POST /api/telemetry/ingest', () => {
  it('rejects missing/invalid CSRF, cross-origin Origin/Sec-Fetch-Site, and unauthenticated requests on a claimed instance', async () => {
    const { app } = await createClaimedFixture();
    const payload = { records: [sampleBrowserTrace()] };

    // Missing X-CSRF-Token on authenticated session -> 403 CSRF_INVALID
    const missingCsrf = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie: OWNER_COOKIE, origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
      payload,
    });
    expect(missingCsrf.statusCode).toBe(403);
    expect(missingCsrf.json().code).toBe('CSRF_INVALID');

    // Invalid X-CSRF-Token on authenticated session -> 403 CSRF_INVALID
    const badCsrf = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie: OWNER_COOKIE, origin: ORIGIN, 'x-csrf-token': 'wrong-token' },
      payload,
    });
    expect(badCsrf.statusCode).toBe(403);
    expect(badCsrf.json().code).toBe('CSRF_INVALID');

    // Cross-origin Origin -> 403
    const crossOrigin = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie: OWNER_COOKIE, origin: 'https://evil.example', 'x-csrf-token': OWNER_CSRF },
      payload,
    });
    expect(crossOrigin.statusCode).toBe(403);

    // Non-same-origin Sec-Fetch-Site -> 403
    const crossSite = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: {
        cookie: OWNER_COOKIE,
        origin: ORIGIN,
        'sec-fetch-site': 'cross-site',
        'x-csrf-token': OWNER_CSRF,
      },
      payload,
    });
    expect(crossSite.statusCode).toBe(403);

    // Unauthenticated request (no cookie) on claimed instance -> 401 AUTH_REQUIRED
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-csrf-token': OWNER_CSRF },
      payload,
    });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().code).toBe('AUTH_REQUIRED');

    // Signed-out anonymous CSRF pre-session on claimed instance -> 401 AUTH_REQUIRED
    const anonCsrf = await app.inject('/api/auth/csrf');
    const anonCookie = String(anonCsrf.headers['set-cookie']).split(';')[0] ?? '';
    const anonToken = anonCsrf.json().csrfToken as string;
    const anonOnClaimed = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie: anonCookie, origin: ORIGIN, 'x-csrf-token': anonToken },
      payload,
    });
    expect(anonOnClaimed.statusCode).toBe(401);
    expect(anonOnClaimed.json().code).toBe('AUTH_REQUIRED');
  });

  it('rejects batches over 50 records (400) and bodies over 64 KB (413)', async () => {
    const { app } = await createClaimedFixture();
    const headers = { cookie: OWNER_COOKIE, origin: ORIGIN, 'x-csrf-token': OWNER_CSRF };

    const over50 = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers,
      payload: { records: Array.from({ length: 51 }, () => sampleBrowserTrace()) },
    });
    expect(over50.statusCode).toBe(400);

    // Build a >64 KB JSON body
    const bigRecord = sampleBrowserLog({
      attrs: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, 'x'.repeat(400)])),
    });
    const over64Kb = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers,
      payload: { records: [bigRecord] },
    });
    expect([400, 413]).toContain(over64Kb.statusCode);
    expect(over64Kb.statusCode).toBe(413);
  });

  it('enforces a 600 records/min sliding-window rate limit returning 429 without error-log spam', async () => {
    let now = 1_700_000_000_000;
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-ratelimit-'));
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);
    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;
    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
      .run(sha256Hex('owner-session'), OWNER_CSRF, binding, Date.now() + 300_000);
    const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN, githubClientId: 'factory-client' });
    const telemetry = createFakeTelemetry();

    const Fastify = (await import('fastify')).default;
    const cookiePlugin = (await import('@fastify/cookie')).default;
    const app = Fastify();
    app.register(cookiePlugin);
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: management.portal,
      management,
      clock: () => now,
    });
    await app.ready();
    cleanups.push(async () => {
      await app.close();
      await management.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    const headers = { cookie: OWNER_COOKIE, origin: ORIGIN, 'x-csrf-token': OWNER_CSRF };
    const batch50 = { records: Array.from({ length: 50 }, () => sampleBrowserTrace()) };

    // 12 * 50 = 600 records allowed
    for (let i = 0; i < 12; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/api/telemetry/ingest', headers, payload: batch50 });
      expect(res.statusCode).toBe(204);
    }

    // Record 601 within 60s -> 429 RATE_LIMITED
    const limited = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers,
      payload: { records: [sampleBrowserTrace()] },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    // No error-log spam in sink from rate limiting
    expect(telemetry.sink.query({ signal: 'log', source: 'server' })).toHaveLength(0);

    // Advance clock past 60s window -> allowed again
    now += 60_001;
    const recovered = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers,
      payload: { records: [sampleBrowserTrace()] },
    });
    expect(recovered.statusCode).toBe(204);
  });

  it('sanitizes browser attrs/errors/frames, tags source=browser, stores in sink, and forwards sanitized records (Review Focus #4)', async () => {
    const { app, telemetry } = await createClaimedFixture();
    const headers = {
      cookie: OWNER_COOKIE,
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      'x-csrf-token': OWNER_CSRF,
    };

    const traceRec = sampleBrowserTrace({
      name: 'ui.action.save_settings',
      attrs: {
        'ui.route': '/settings/skills',
        'run.id': 'run-77',
        token: 'ghp_1234567890abcdefghij',
        authorization: 'Bearer secret-jwt-canary',
        prompt: 'private user prompt canary',
        'ui.component': 'Bearer leaked-token-in-allowed-key',
      },
      events: [
        {
          ts: '2026-12-13T12:00:00.010Z',
          name: 'click?secret=query-canary',
          attrs: { 'ui.action': 'save', secret: 'event-secret-canary' },
        },
      ],
      error: {
        type: 'TypeError',
        code: 'UI_RENDER_FAILED',
        frames: [
          'assets/index-abc123.js:42:15',
          'C:\\Users\\alice\\secret-project\\src\\private.ts:99:1',
          '../escape/src/bad.ts:10:2',
          'assets/ok.js:12?token=ghp_1234567890abcdefghij',
        ],
      },
    });
    const metricRec = sampleBrowserMetric();
    const logRec = sampleBrowserLog({
      attrs: {
        'ui.route': '/runs/:id?token=secret-query',
        'ui.action': 'open_console',
        cookie: 'factory_session=stolen',
      },
      error: {
        type: 'Error',
        code: 'UI_CRASH',
        frames: ['src/web/App.svelte:18', '/etc/passwd:1'],
      },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers,
      payload: { records: [traceRec, metricRec, logRec] },
    });
    expect(response.statusCode).toBe(204);

    const stored = telemetry.sink.query();
    expect(stored).toHaveLength(3);
    expect(stored.every((r) => r.source === 'browser')).toBe(true);
    expect(stored.every((r) => r.service === 'software-factory-web')).toBe(true);

    const storedTrace = stored[0]!;
    if (storedTrace.signal !== 'trace') throw new Error('expected trace');
    expect(storedTrace.attrs).toEqual({
      'ui.route': '/settings/skills',
      'run.id': 'run-77',
      'ui.component': '[REDACTED]',
    });
    expect(storedTrace.error).toEqual({
      type: 'TypeError',
      code: 'UI_RENDER_FAILED',
      frames: ['assets/index-abc123.js:42:15'],
    });
    expect(storedTrace.events?.[0]?.name).toBe('[REDACTED]');

    const storedMetric = stored[1]!;
    if (storedMetric.signal !== 'metric') throw new Error('expected metric');
    expect(storedMetric.attrs).toEqual({ 'ui.route': '/runs/:id' });

    const storedLog = stored[2]!;
    if (storedLog.signal !== 'log') throw new Error('expected log');
    expect(storedLog.attrs).toEqual({ 'ui.route': '[REDACTED]', 'ui.action': 'open_console' });
    expect(storedLog.error).toEqual({
      type: 'Error',
      code: 'UI_CRASH',
      frames: ['src/web/App.svelte:18'],
    });

    // Verify forwardBrowserRecords was called with sanitized records containing zero secrets
    expect(telemetry.forwardSpy).toHaveBeenCalledOnce();
    const allSerialized = JSON.stringify({ stored, forwarded: telemetry.forwardSpy.mock.calls });
    for (const secret of [
      'ghp_1234567890abcdefghij',
      'secret-jwt-canary',
      'private user prompt canary',
      'leaked-token-in-allowed-key',
      'event-secret-canary',
      'query-canary',
      'secret-project',
      '/etc/passwd',
      'factory_session=stolen',
      'secret-query',
      'run-should-strip-from-metric',
    ]) {
      expect(allSerialized).not.toContain(secret);
    }
  });

  it('accepts a valid unclaimed setup pre-session with X-CSRF-Token and rejects bad CSRF on unclaimed instance', async () => {
    const { app, telemetry } = await createUnclaimedFixture();
    const pre = await app.inject('/api/auth/csrf');
    const cookie = String(pre.headers['set-cookie']).split(';')[0] ?? '';
    const csrfToken = pre.json().csrfToken as string;

    const bad = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie, origin: ORIGIN, 'x-csrf-token': 'wrong' },
      payload: { records: [sampleBrowserTrace()] },
    });
    expect(bad.statusCode).toBe(403);

    const ok = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie, origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-csrf-token': csrfToken },
      payload: {
        records: [
          sampleBrowserTrace({ parentSpanId: 'fedcba9876543210' }),
          {
            signal: 'metric',
            timeUnixNano: '1765627201000000000',
            name: 'ui.actions.count',
            kind: 'counter',
            attrs: { 'ui.action': 'pair' },
            value: 1,
          },
          sampleBrowserLog({ timeUnixNano: '1765627202000000000' }),
        ],
      },
    });
    expect(ok.statusCode).toBe(204);
    expect(telemetry.sink.query({ source: 'browser' })).toHaveLength(3);
  });

  it('drops ingest records without writing when telemetry is disabled and checks host origin fallback', async () => {
    const { app, telemetry } = await createClaimedFixture({ OTEL_SDK_DISABLED: 'true' });
    const res = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie: OWNER_COOKIE, origin: ORIGIN, 'x-csrf-token': OWNER_CSRF },
      payload: { records: [sampleBrowserTrace()] },
    });
    expect(res.statusCode).toBe(204);
    expect(telemetry.sink.query()).toHaveLength(0);
    expect(telemetry.forwardSpy).not.toHaveBeenCalled();

    // Minimal Fastify instance with no portal/management falls back to Host origin check
    const Fastify = (await import('fastify')).default;
    const cookiePlugin = (await import('@fastify/cookie')).default;
    const minimal = Fastify();
    minimal.register(cookiePlugin);
    registerTelemetryRoutes(minimal, { telemetry });
    await minimal.ready();
    cleanups.push(() => minimal.close());

    const wrongOrigin = await minimal.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { host: '127.0.0.1:3000', origin: 'https://evil.example' },
      payload: { records: [sampleBrowserTrace()] },
    });
    expect(wrongOrigin.statusCode).toBe(403);

    const matchingOrigin = await minimal.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
      payload: { records: [sampleBrowserTrace()] },
    });
    expect(matchingOrigin.statusCode).toBe(401);
  });
});

describe('GET /api/telemetry/recent', () => {
  it('requires owner auth and filters by signal, source, traceId, level, namePrefix, afterSeq, and limit<=500', async () => {
    const { app, telemetry } = await createClaimedFixture();

    const unauth = await app.inject('/api/telemetry/recent');
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().code).toBe('AUTH_REQUIRED');

    const traceA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const traceB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    telemetry.sink.write({
      signal: 'trace',
      ts: '2026-12-13T12:00:00.000Z',
      source: 'server',
      service: 'software-factory',
      traceId: traceA,
      spanId: '1111111111111111',
      name: 'sqlite.select.runs',
      kind: 'internal',
      status: 'ok',
      durationMs: 3,
      attrs: {},
    });
    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:01.000Z',
      source: 'browser',
      service: 'software-factory-web',
      traceId: traceA,
      level: 'warn',
      event: 'UI_SLOW_RENDER',
      attrs: {},
    });
    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:02.000Z',
      source: 'server',
      service: 'software-factory',
      traceId: traceB,
      level: 'error',
      event: 'RUN_FAILED',
      attrs: {},
    });
    telemetry.sink.write({
      signal: 'metric',
      ts: '2026-12-13T12:00:03.000Z',
      source: 'server',
      service: 'software-factory',
      name: 'sqlite.query.duration',
      kind: 'histogram',
      attrs: {},
      count: 1,
      sum: 3,
    });

    const headers = { cookie: OWNER_COOKIE };

    const all = await app.inject({ url: '/api/telemetry/recent', headers });
    expect(all.statusCode).toBe(200);
    expect(all.headers['cache-control']).toBe('no-store');
    expect(all.json()).toMatchObject({ lastSeq: 4, dropped: 0 });
    expect(all.json().records).toHaveLength(4);

    const bySignalAndLevel = await app.inject({
      url: '/api/telemetry/recent?signal=log&level=warn&source=browser',
      headers,
    });
    expect(bySignalAndLevel.statusCode).toBe(200);
    expect(bySignalAndLevel.json().records.map((r: TelemetryRecord) => r.seq)).toEqual([2]);

    const byTraceId = await app.inject({
      url: `/api/telemetry/recent?traceId=${traceA}`,
      headers,
    });
    expect(byTraceId.json().records.map((r: TelemetryRecord) => r.seq)).toEqual([1, 2]);

    const byPrefixAndAfterSeq = await app.inject({
      url: '/api/telemetry/recent?namePrefix=sqlite.&afterSeq=1&limit=1',
      headers,
    });
    expect(byPrefixAndAfterSeq.json().records.map((r: TelemetryRecord) => r.seq)).toEqual([4]);

    const overLimit = await app.inject({
      url: '/api/telemetry/recent?limit=501',
      headers,
    });
    expect(overLimit.statusCode).toBe(400);
  });
});

describe('GET /api/telemetry/stream', () => {
  it('requires owner auth, replays after Last-Event-ID, streams live records, and closes on sink.closeAllStreams()', async () => {
    const { app, telemetry } = await createClaimedFixture();

    const unauth = await app.inject('/api/telemetry/stream');
    expect(unauth.statusCode).toBe(401);

    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:00.000Z',
      source: 'server',
      service: 'software-factory',
      level: 'info',
      event: 'EVT_ONE',
      attrs: {},
    });
    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:01.000Z',
      source: 'server',
      service: 'software-factory',
      level: 'warn',
      event: 'EVT_TWO',
      attrs: {},
    });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const receivedChunks: string[] = [];

    const streamDone = new Promise<{ statusCode: number | undefined; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream?signal=log`, {
        headers: {
          cookie: OWNER_COOKIE,
          'last-event-id': '1',
        },
      }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          receivedChunks.push(chunk);
          const combined = receivedChunks.join('');
          if (combined.includes('EVT_TWO') && !combined.includes('EVT_THREE')) {
            // Write a non-matching trace (should be filtered out) and a matching live log
            telemetry.sink.write({
              signal: 'trace',
              ts: '2026-12-13T12:00:02.000Z',
              source: 'server',
              service: 'software-factory',
              traceId: 'cccccccccccccccccccccccccccccccc',
              spanId: '2222222222222222',
              name: 'server.startup',
              kind: 'internal',
              status: 'ok',
              durationMs: 1,
              attrs: {},
            });
            telemetry.sink.write({
              signal: 'log',
              ts: '2026-12-13T12:00:03.000Z',
              source: 'browser',
              service: 'software-factory-web',
              level: 'error',
              event: 'EVT_THREE',
              attrs: {},
            });
          } else if (combined.includes('EVT_THREE')) {
            telemetry.sink.closeAllStreams();
          }
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: receivedChunks.join(''),
          });
        });
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    const result = await streamDone;
    expect(result.statusCode).toBe(200);
    expect(String(result.headers['content-type'])).toContain('text/event-stream');
    expect(String(result.headers['cache-control'])).toContain('no-store');
    expect(result.body).not.toContain('EVT_ONE');
    expect(result.body).toContain('id: 2\nevent: telemetry\ndata: ');
    expect(result.body).toContain('"event":"EVT_TWO"');
    expect(result.body).not.toContain('server.startup');
    expect(result.body).toContain('id: 4\nevent: telemetry\ndata: ');
    expect(result.body).toContain('"event":"EVT_THREE"');
  });

  it('sends SSE keepalives, replays by limit/filters, and closes stream when owner session is revoked', async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-sse-keepalive-'));
    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);
    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;
    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
      .run(sha256Hex('owner-session'), OWNER_CSRF, binding, Date.now() + 300_000);
    const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN, githubClientId: 'factory-client' });
    const telemetry = createFakeTelemetry();

    const Fastify = (await import('fastify')).default;
    const cookiePlugin = (await import('@fastify/cookie')).default;
    const app = Fastify();
    app.register(cookiePlugin);
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: management.portal,
      management,
      keepaliveMs: 25,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
      await management.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    const traceId = 'dddddddddddddddddddddddddddddddd';
    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:00.000Z',
      source: 'server',
      service: 'software-factory',
      traceId,
      level: 'warn',
      event: 'FILTERED_REPLAY',
      attrs: {},
    });

    const chunks: string[] = [];
    let revoked = false;
    const body = await new Promise<string>((resolve, reject) => {
      const req = httpGet(
        `${address}/api/telemetry/stream?signal=log&source=server&traceId=${traceId}&level=warn&namePrefix=FILTERED_&limit=1`,
        { headers: { cookie: OWNER_COOKIE } },
        (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            chunks.push(chunk);
            const combined = chunks.join('');
            if (!revoked && combined.includes(': keepalive')) {
              revoked = true;
              // Revoke session so next live write or keepalive closes the stream cleanly
              db.exec('DELETE FROM portal_sessions');
              telemetry.sink.write({
                signal: 'log',
                ts: '2026-12-13T12:00:05.000Z',
                source: 'server',
                service: 'software-factory',
                traceId,
                level: 'warn',
                event: 'FILTERED_AFTER_LOGOUT',
                attrs: {},
              });
            }
          });
          res.on('end', () => resolve(chunks.join('')));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
    });

    expect(body).toContain('"event":"FILTERED_REPLAY"');
    expect(body).toContain(': keepalive\n\n');
    expect(body).not.toContain('FILTERED_AFTER_LOGOUT');
  });

  it('closes stream on keepalive when session is revoked and handles socket write backpressure drain', async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-sse-drain-'));
    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);
    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;
    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
      .run(sha256Hex('owner-session'), OWNER_CSRF, binding, Date.now() + 300_000);
    const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN, githubClientId: 'factory-client' });
    const telemetry = createFakeTelemetry();

    const Fastify = (await import('fastify')).default;
    const cookiePlugin = (await import('@fastify/cookie')).default;
    const app = Fastify();
    app.register(cookiePlugin);
    let simulatedBackpressure = false;
    app.addHook('onRequest', async (_request, reply) => {
      const origWrite = reply.raw.write.bind(reply.raw);
      reply.raw.write = ((chunk: unknown, ...rest: unknown[]) => {
        const result = (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
        if (!simulatedBackpressure && typeof chunk === 'string' && chunk.includes('DRAIN_EVENT')) {
          simulatedBackpressure = true;
          setTimeout(() => reply.raw.emit('drain'), 5);
          return false;
        }
        return result;
      }) as typeof reply.raw.write;
    });
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: management.portal,
      management,
      keepaliveMs: 25,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
      await management.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:00.000Z',
      source: 'server',
      service: 'software-factory',
      level: 'info',
      event: 'DRAIN_EVENT',
      attrs: {},
    });

    const chunks: string[] = [];
    let revoked = false;
    const body = await new Promise<string>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream?afterSeq=0`, {
        headers: { cookie: OWNER_COOKIE },
      }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          chunks.push(chunk);
          if (!revoked && chunks.join('').includes('DRAIN_EVENT')) {
            revoked = true;
            // Revoke session without writing another event; keepalive tick must close stream
            db.exec('DELETE FROM portal_sessions');
          }
        });
        res.on('end', () => resolve(chunks.join('')));
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    expect(simulatedBackpressure).toBe(true);
    expect(body).toContain('"event":"DRAIN_EVENT"');
  });

  it('drains active SSE clients promptly via preClose when app.close() is called without manual closeAllStreams()', { timeout: 15_000 }, async () => {
    const { app, telemetry } = await createClaimedFixture();
    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:00.000Z',
      source: 'server',
      service: 'software-factory',
      level: 'info',
      event: 'PRECLOSE_CONNECTED',
      attrs: {},
    });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });

    let markConnected!: () => void;
    const connected = new Promise<void>((resolve) => {
      markConnected = resolve;
    });
    const chunks: string[] = [];

    const streamEnded = new Promise<void>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream?afterSeq=0`, {
        headers: { cookie: OWNER_COOKIE },
      }, (res) => {
        expect(res.statusCode).toBe(200);
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          chunks.push(chunk);
          if (chunks.join('').includes('PRECLOSE_CONNECTED')) {
            markConnected();
          }
        });
        res.on('end', () => resolve());
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    await connected;
    await Promise.all([app.close(), streamEnded]);
    expect(chunks.join('')).toContain('"event":"PRECLOSE_CONNECTED"');
  });
});

describe('Review Focus #2: Self-exclusion of /api/telemetry/* and /healthz', () => {
  it('produces zero server HTTP spans, HTTP metrics, or log events for all telemetry endpoints and /healthz', async () => {
    const spanExporter = new InMemorySpanExporter();
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const metricReader = new PeriodicExportingMetricReader({
      exporter: metricExporter,
      exportIntervalMillis: 60_000,
    });

    const telemetry = startBackendTelemetry({
      NODE_ENV: 'test',
      OTEL_TRACES_SAMPLER: 'always_on',
    }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
      metricReaders: [metricReader],
    });

    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-self-excl-'));
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);

    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;
    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
      .run(sha256Hex('owner-session'), OWNER_CSRF, binding, Date.now() + 300_000);

    const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN, githubClientId: 'factory-client' });
    if (!management.portal) throw new Error('Expected management portal');
    const app = await buildApp({
      db,
      staticRoot: root,
      build: BUILD,
      portal: management.portal,
      management,
      telemetry,
    });
    cleanups.push(async () => {
      await app.close();
      await management.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    // Discard SQLite/setup spans and slow-query logs recorded while initializing the fixture before HTTP requests begin.
    await telemetry.forceFlush();
    spanExporter.reset();
    await metricReader.forceFlush();
    metricExporter.reset();
    const beforeSeq = telemetry.sink.lastSeq();

    // Call every excluded endpoint over real HTTP
    expect((await fetch(`${address}/healthz`)).status).toBe(200);
    expect((await fetch(`${address}/api/telemetry/config`)).status).toBe(200);
    expect((await fetch(`${address}/api/telemetry/recent`, { headers: { cookie: OWNER_COOKIE } })).status).toBe(200);
    expect((await fetch(`${address}/api/telemetry/recent`)).status).toBe(401);
    expect((await fetch(`${address}/api/telemetry/ingest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: OWNER_COOKIE,
        origin: ORIGIN,
        'x-csrf-token': OWNER_CSRF,
      },
      body: JSON.stringify({ records: [sampleBrowserTrace()] }),
    })).status).toBe(204);

    // Open and close /api/telemetry/stream
    await new Promise<void>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream`, { headers: { cookie: OWNER_COOKIE } }, (res) => {
        expect(res.statusCode).toBe(200);
        res.on('end', () => resolve());
        res.on('error', reject);
        res.resume();
        setTimeout(() => telemetry.sink.closeAllStreams(), 20);
      });
      req.on('error', reject);
    });

    await new Promise((r) => setTimeout(r, 30));
    await telemetry.forceFlush();
    await metricReader.forceFlush();

    // ZERO server spans, ZERO server logs, ZERO HTTP metrics for excluded paths
    expect(spanExporter.getFinishedSpans()).toHaveLength(0);
    expect(telemetry.sink.query({ source: 'server', afterSeq: beforeSeq })).toHaveLength(0);
    const collectedMetrics = metricExporter.getMetrics().flatMap((rm) =>
      rm.scopeMetrics.flatMap((sm) => sm.metrics));
    const httpMetrics = collectedMetrics.filter((m) => m.descriptor.name.startsWith('http.'));
    expect(httpMetrics).toHaveLength(0);

    // Sanity check: calling a normal route DOES generate a span and HTTP metrics
    expect((await fetch(`${address}/api/build`)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 30));
    await telemetry.forceFlush();
    await metricReader.forceFlush();
    expect(spanExporter.getFinishedSpans().length).toBeGreaterThan(0);
    const afterNormal = metricExporter.getMetrics().flatMap((rm) =>
      rm.scopeMetrics.flatMap((sm) => sm.metrics));
    expect(afterNormal.some((m) => m.descriptor.name === 'http.server.request.count')).toBe(true);
    expect(afterNormal.some((m) => m.descriptor.name === 'http.server.request.active')).toBe(true);
  });

  it('delivers live spans on unfiltered GET /api/telemetry/stream with zero recursive sqlite.select.portal_sessions feedback spans', { timeout: 15_000 }, async () => {
    const telemetry = startBackendTelemetry({
      NODE_ENV: 'production',
      OTEL_TRACES_SAMPLER: 'always_on',
    });

    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-sse-no-loop-'));
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);

    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;
    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
      .run(sha256Hex('owner-session'), OWNER_CSRF, binding, Date.now() + 300_000);

    const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN, githubClientId: 'factory-client' });
    if (!management.portal) throw new Error('Expected management portal');
    const app = await buildApp({
      db,
      staticRoot: root,
      build: BUILD,
      portal: management.portal,
      management,
      telemetry,
    });
    cleanups.push(async () => {
      await app.close();
      await management.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    await telemetry.forceFlush();
    const beforeSeq = telemetry.sink.lastSeq();

    let markHeaders!: () => void;
    const streamReady = new Promise<void>((resolve) => {
      markHeaders = resolve;
    });
    const chunks: string[] = [];
    let closedByTest = false;

    const streamDone = new Promise<string>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream`, {
        headers: { cookie: OWNER_COOKIE },
      }, (res) => {
        expect(res.statusCode).toBe(200);
        res.setEncoding('utf8');
        markHeaders();
        res.on('data', (chunk: string) => {
          chunks.push(chunk);
          if (!closedByTest && chunks.join('').includes('GET /api/build')) {
            closedByTest = true;
            setTimeout(() => telemetry.sink.closeAllStreams(), 40);
          }
        });
        res.on('end', () => resolve(chunks.join('')));
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    await streamReady;
    expect((await fetch(`${address}/api/build`)).status).toBe(200);
    await telemetry.forceFlush();
    const body = await streamDone;

    expect(body).toContain('GET /api/build');
    const recordedAfter = telemetry.sink.query({ afterSeq: beforeSeq });
    const portalSessionSpans = recordedAfter.filter(
      (r) => r.signal === 'trace' && r.name === 'sqlite.select.portal_sessions',
    );
    expect(portalSessionSpans).toHaveLength(0);
    expect(recordedAfter.some((r) => r.signal === 'trace' && r.name === 'GET /api/build')).toBe(true);
    expect(recordedAfter.length).toBeLessThan(20);
  });

  it('closes SSE stream cleanly without unhandled rejection when raw.write throws', async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-sse-throw-'));
    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);
    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;
    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
      .run(sha256Hex('owner-session'), OWNER_CSRF, binding, Date.now() + 300_000);
    const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN, githubClientId: 'factory-client' });
    const telemetry = createFakeTelemetry();

    const Fastify = (await import('fastify')).default;
    const cookiePlugin = (await import('@fastify/cookie')).default;
    const app = Fastify();
    app.register(cookiePlugin);
    app.addHook('onRequest', async (_request, reply) => {
      const origWrite = reply.raw.write.bind(reply.raw);
      reply.raw.write = ((chunk: unknown, ...rest: unknown[]) => {
        if (typeof chunk === 'string' && chunk.includes('BROKEN_PIPE_EVENT')) {
          throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        }
        return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof reply.raw.write;
    });
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: management.portal,
      management,
      keepaliveMs: 60_000,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(async () => {
      process.off('unhandledRejection', onUnhandled);
      await app.close();
      await management.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    let markHeaders!: () => void;
    const streamReady = new Promise<void>((resolve) => {
      markHeaders = resolve;
    });
    const streamEnded = new Promise<void>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream`, {
        headers: { cookie: OWNER_COOKIE },
      }, (res) => {
        expect(res.statusCode).toBe(200);
        markHeaders();
        res.resume();
        res.on('end', () => resolve());
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    await streamReady;
    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:00.000Z',
      source: 'server',
      service: 'software-factory',
      level: 'info',
      event: 'BROKEN_PIPE_EVENT',
      attrs: {},
    });

    await streamEnded;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(unhandled).toHaveLength(0);
  });

  it('skips browser ingest sink writes and OTLP forwarding for signals with OTEL_*_EXPORTER=none', async () => {
    const headers = {
      cookie: OWNER_COOKIE,
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      'x-csrf-token': OWNER_CSRF,
    };
    const payload = {
      records: [sampleBrowserTrace(), sampleBrowserMetric(), sampleBrowserLog()],
    };

    const noTraces = await createClaimedFixture({ NODE_ENV: 'production', OTEL_TRACES_EXPORTER: 'none' });
    expect((await noTraces.app.inject({ method: 'POST', url: '/api/telemetry/ingest', headers, payload })).statusCode).toBe(204);
    expect(noTraces.telemetry.sink.query().map((r) => r.signal)).toEqual(['metric', 'log']);
    expect(noTraces.telemetry.forwardSpy).toHaveBeenCalledOnce();
    expect((noTraces.telemetry.forwardSpy.mock.calls[0]![0] as BrowserIngestRecord[]).map((r) => r.signal)).toEqual(['metric', 'log']);

    const noMetrics = await createClaimedFixture({ NODE_ENV: 'production', OTEL_METRICS_EXPORTER: 'none' });
    expect((await noMetrics.app.inject({ method: 'POST', url: '/api/telemetry/ingest', headers, payload })).statusCode).toBe(204);
    expect(noMetrics.telemetry.sink.query().map((r) => r.signal)).toEqual(['trace', 'log']);
    expect((noMetrics.telemetry.forwardSpy.mock.calls[0]![0] as BrowserIngestRecord[]).map((r) => r.signal)).toEqual(['trace', 'log']);

    const noLogs = await createClaimedFixture({ NODE_ENV: 'production', OTEL_LOGS_EXPORTER: 'none' });
    expect((await noLogs.app.inject({ method: 'POST', url: '/api/telemetry/ingest', headers, payload })).statusCode).toBe(204);
    expect(noLogs.telemetry.sink.query().map((r) => r.signal)).toEqual(['trace', 'metric']);
    expect((noLogs.telemetry.forwardSpy.mock.calls[0]![0] as BrowserIngestRecord[]).map((r) => r.signal)).toEqual(['trace', 'metric']);

    const noneAll = await createClaimedFixture({
      NODE_ENV: 'production',
      OTEL_TRACES_EXPORTER: 'none',
      OTEL_METRICS_EXPORTER: 'none',
      OTEL_LOGS_EXPORTER: 'none',
    });
    expect((await noneAll.app.inject({ method: 'POST', url: '/api/telemetry/ingest', headers, payload })).statusCode).toBe(204);
    expect(noneAll.telemetry.sink.query()).toHaveLength(0);
    expect(noneAll.telemetry.forwardSpy).not.toHaveBeenCalled();
  });
});

describe('PR #147 review thread regressions', () => {
  it('denies a valid non-owner legacy session with 403 ACCESS_DENIED on recent, stream, and ingest without consuming rate limit, and closes stream when owner grant is revoked', async () => {
    const { app, db, telemetry } = await createClaimedFixture();
    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;
    const guestCsrf = 'csrf-guest-fixture';
    const guestCookie = 'factory_session=guest-session';

    db.exec(`INSERT INTO users VALUES ('guest');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('guest-identity','guest','github','portal:github.com','99')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('guest-grant','guest','guest-identity','github.com','portal',?,'guest-vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'guest','guest-identity','github.com',?,?)")
      .run(sha256Hex('guest-session'), guestCsrf, binding, Date.now() + 300_000);

    // Non-owner rejected on /api/telemetry/recent -> 403 ACCESS_DENIED
    const recentRes = await app.inject({ url: '/api/telemetry/recent', headers: { cookie: guestCookie } });
    expect(recentRes.statusCode).toBe(403);
    expect(recentRes.json().code).toBe('ACCESS_DENIED');

    // Non-owner rejected on /api/telemetry/stream -> 403 ACCESS_DENIED
    const streamRes = await app.inject({ url: '/api/telemetry/stream', headers: { cookie: guestCookie } });
    expect(streamRes.statusCode).toBe(403);
    expect(streamRes.json().code).toBe('ACCESS_DENIED');

    // Non-owner rejected on /api/telemetry/ingest BEFORE CSRF check -> 403 ACCESS_DENIED
    const ingestNoCsrf = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie: guestCookie, origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
      payload: { records: [sampleBrowserTrace()] },
    });
    expect(ingestNoCsrf.statusCode).toBe(403);
    expect(ingestNoCsrf.json().code).toBe('ACCESS_DENIED');

    // Non-owner rejected with valid CSRF and does NOT consume the 600 records/min rate limit
    const batch50 = { records: Array.from({ length: 50 }, () => sampleBrowserTrace()) };
    for (let i = 0; i < 13; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/telemetry/ingest',
        headers: { cookie: guestCookie, origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-csrf-token': guestCsrf },
        payload: batch50,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('ACCESS_DENIED');
    }
    expect(telemetry.sink.query()).toHaveLength(0);

    // Owner still has the full 600-record window intact
    const ownerHeaders = { cookie: OWNER_COOKIE, origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-csrf-token': OWNER_CSRF };
    for (let i = 0; i < 12; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/api/telemetry/ingest', headers: ownerHeaders, payload: batch50 });
      expect(res.statusCode).toBe(204);
    }

    // Stream recheck closes active stream when owner's portal grant is revoked (even if portal_sessions row still exists)
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    const chunks: string[] = [];
    const bodyPromise = new Promise<string>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream`, { headers: { cookie: OWNER_COOKIE } }, (res) => {
        expect(res.statusCode).toBe(200);
        res.setEncoding('utf8');
        markReady();
        res.on('data', (chunk: string) => chunks.push(chunk));
        res.on('end', () => resolve(chunks.join('')));
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    await ready;
    db.exec("UPDATE delegated_grants SET revoked_at = 1 WHERE id = 'grant'");
    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:10.000Z',
      source: 'server',
      service: 'software-factory',
      level: 'warn',
      event: 'AFTER_GRANT_REVOKED',
      attrs: {},
    });
    const streamBody = await bodyPromise;
    expect(streamBody).not.toContain('AFTER_GRANT_REVOKED');

    // Direct registration with fake portal supports custom assertOwner and fails closed without db or assertOwner
    const Fastify = (await import('fastify')).default;
    const cookiePlugin = (await import('@fastify/cookie')).default;
    const fakePortal = {
      publicOrigin: ORIGIN,
      modules: {
        identity: {
          resolveRequester: async (sid: string) => (sid === 'fake-owner' ? { id: 'owner' } : null),
          verifyCsrf: async () => true,
        },
      },
    } as unknown as NonNullable<Parameters<typeof registerTelemetryRoutes>[1]['portal']>;

    const appWithOverride = Fastify();
    appWithOverride.register(cookiePlugin);
    registerTelemetryRoutes(appWithOverride, {
      telemetry: createFakeTelemetry(),
      portal: fakePortal,
      assertOwner: (requester) => {
        if (requester.id !== 'owner') throw new Error('unexpected');
      },
    });
    await appWithOverride.ready();
    cleanups.push(() => appWithOverride.close());
    expect((await appWithOverride.inject({ url: '/api/telemetry/recent', headers: { cookie: 'factory_session=fake-owner' } })).statusCode).toBe(200);

    const appFailClosed = Fastify();
    appFailClosed.register(cookiePlugin);
    registerTelemetryRoutes(appFailClosed, {
      telemetry: createFakeTelemetry(),
      portal: fakePortal,
    });
    await appFailClosed.ready();
    cleanups.push(() => appFailClosed.close());
    const denied = await appFailClosed.inject({ url: '/api/telemetry/recent', headers: { cookie: 'factory_session=fake-owner' } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe('ACCESS_DENIED');
  });

  it('revalidates authorization before each replayed SSE record so revocation mid-stalled-replay drops remaining buffered records', { timeout: 15_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-replay-revoke-'));
    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);
    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;
    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
      .run(sha256Hex('owner-session'), OWNER_CSRF, binding, Date.now() + 300_000);
    const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN, githubClientId: 'factory-client' });
    const telemetry = createFakeTelemetry();

    const Fastify = (await import('fastify')).default;
    const cookiePlugin = (await import('@fastify/cookie')).default;
    const app = Fastify();
    app.register(cookiePlugin);
    let stalledFirstReplay = false;
    app.addHook('onRequest', async (_request, reply) => {
      const origWrite = reply.raw.write.bind(reply.raw);
      reply.raw.write = ((chunk: unknown, ...rest: unknown[]) => {
        const result = (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
        if (!stalledFirstReplay && typeof chunk === 'string' && chunk.includes('REPLAY_STALL_1')) {
          stalledFirstReplay = true;
          // Revoke authorization while the socket is stalled waiting for 'drain'
          db.exec('DELETE FROM portal_sessions');
          setTimeout(() => reply.raw.emit('drain'), 5);
          return false;
        }
        return result;
      }) as typeof reply.raw.write;
    });
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: management.portal,
      management,
      keepaliveMs: 60_000,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
      await management.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    for (const event of ['REPLAY_STALL_1', 'REPLAY_STALL_2', 'REPLAY_STALL_3']) {
      telemetry.sink.write({
        signal: 'log',
        ts: '2026-12-13T12:00:00.000Z',
        source: 'server',
        service: 'software-factory',
        level: 'info',
        event,
        attrs: {},
      });
    }

    const chunks: string[] = [];
    const body = await new Promise<string>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream?afterSeq=0`, {
        headers: { cookie: OWNER_COOKIE },
      }, (res) => {
        expect(res.statusCode).toBe(200);
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => chunks.push(chunk));
        res.on('end', () => resolve(chunks.join('')));
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    expect(stalledFirstReplay).toBe(true);
    expect(body).toContain('"event":"REPLAY_STALL_1"');
    expect(body).not.toContain('REPLAY_STALL_2');
    expect(body).not.toContain('REPLAY_STALL_3');
  });

  it('delivers a synchronous burst of 350 records completely on a fast SSE stream without closing', { timeout: 15_000 }, async () => {
    const { app, telemetry } = await createClaimedFixture();
    const address = await app.listen({ host: '127.0.0.1', port: 0 });

    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    const chunks: string[] = [];
    const bodyPromise = new Promise<string>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream`, {
        headers: { cookie: OWNER_COOKIE },
      }, (res) => {
        expect(res.statusCode).toBe(200);
        res.setEncoding('utf8');
        markReady();
        res.on('data', (chunk: string) => {
          chunks.push(chunk);
          if (chunks.join('').includes('"event":"BURST_350"')) {
            telemetry.sink.closeAllStreams();
          }
        });
        res.on('end', () => resolve(chunks.join('')));
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    await ready;
    for (let i = 1; i <= 350; i += 1) {
      telemetry.sink.write({
        signal: 'log',
        ts: '2026-12-13T12:00:00.000Z',
        source: 'server',
        service: 'software-factory',
        level: 'info',
        event: `BURST_${i}`,
        attrs: {},
      });
    }

    const body = await bodyPromise;
    const ids = [...body.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids).toHaveLength(350);
    expect(ids[0]).toBe(1);
    expect(ids[349]).toBe(350);
    expect(body).toContain('"event":"BURST_1"');
    expect(body).toContain('"event":"BURST_350"');
  });

  it('closes a genuinely stalled SSE client cleanly once ring eviction overtakes lastSentSeq', { timeout: 15_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-ring-lag-'));
    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);
    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;
    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
      .run(sha256Hex('owner-session'), OWNER_CSRF, binding, Date.now() + 300_000);
    const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN, githubClientId: 'factory-client' });
    // Small ring capacity (4) so writing seq 2..6 evicts seq 2 past lastSentSeq=1 (oldestSeq=3 > lastSentSeq+1)
    const telemetry = createFakeTelemetry({ NODE_ENV: 'production' }, 4);

    const Fastify = (await import('fastify')).default;
    const cookiePlugin = (await import('@fastify/cookie')).default;
    const app = Fastify();
    app.register(cookiePlugin);
    let stalled = false;
    let markStalled!: () => void;
    const stalledPromise = new Promise<void>((resolve) => { markStalled = resolve; });
    app.addHook('onRequest', async (_request, reply) => {
      const origWrite = reply.raw.write.bind(reply.raw);
      reply.raw.write = ((chunk: unknown, ...rest: unknown[]) => {
        const result = (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
        if (!stalled && typeof chunk === 'string' && chunk.includes('LAG_EVENT_1')) {
          stalled = true;
          markStalled();
          // Simulate a completely stalled socket that never emits 'drain'
          return false;
        }
        return result;
      }) as typeof reply.raw.write;
    });
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: management.portal,
      management,
      keepaliveMs: 60_000,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
      await management.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    const chunks: string[] = [];
    const bodyPromise = new Promise<string>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream`, {
        headers: { cookie: OWNER_COOKIE },
      }, (res) => {
        expect(res.statusCode).toBe(200);
        res.setEncoding('utf8');
        markReady();
        res.on('data', (chunk: string) => chunks.push(chunk));
        res.on('end', () => resolve(chunks.join('')));
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    await ready;
    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:00.000Z',
      source: 'server',
      service: 'software-factory',
      level: 'info',
      event: 'LAG_EVENT_1',
      attrs: {},
    });
    await stalledPromise;
    for (const event of ['LAG_EVENT_2', 'LAG_EVENT_3', 'LAG_EVENT_4', 'LAG_EVENT_5', 'LAG_EVENT_6']) {
      telemetry.sink.write({
        signal: 'log',
        ts: '2026-12-13T12:00:00.000Z',
        source: 'server',
        service: 'software-factory',
        level: 'info',
        event,
        attrs: {},
      });
    }

    const body = await bodyPromise;
    expect(stalled).toBe(true);
    expect(body).toContain('"event":"LAG_EVENT_1"');
    expect(body).not.toContain('LAG_EVENT_2');
    expect(body).not.toContain('LAG_EVENT_6');
  });

  it('resets effectiveAfterSeq to 0 when Last-Event-ID exceeds sink.lastSeq() after a server restart', { timeout: 15_000 }, async () => {
    const { app, telemetry } = await createClaimedFixture();
    for (const event of ['RESTART_1', 'RESTART_2', 'RESTART_3']) {
      telemetry.sink.write({
        signal: 'log',
        ts: '2026-12-13T12:00:00.000Z',
        source: 'server',
        service: 'software-factory',
        level: 'info',
        event,
        attrs: {},
      });
    }
    expect(telemetry.sink.lastSeq()).toBe(3);

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const chunks: string[] = [];
    let sentLive = false;
    const body = await new Promise<string>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream`, {
        headers: {
          cookie: OWNER_COOKIE,
          'last-event-id': '9999',
        },
      }, (res) => {
        expect(res.statusCode).toBe(200);
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          chunks.push(chunk);
          const combined = chunks.join('');
          if (!sentLive && combined.includes('"event":"RESTART_3"')) {
            sentLive = true;
            telemetry.sink.write({
              signal: 'log',
              ts: '2026-12-13T12:00:01.000Z',
              source: 'server',
              service: 'software-factory',
              level: 'info',
              event: 'RESTART_4',
              attrs: {},
            });
          } else if (combined.includes('"event":"RESTART_4"')) {
            telemetry.sink.closeAllStreams();
          }
        });
        res.on('end', () => resolve(chunks.join('')));
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    expect(body).toContain('id: 1\nevent: telemetry\ndata: ');
    expect(body).toContain('"event":"RESTART_1"');
    expect(body).toContain('id: 2\nevent: telemetry\ndata: ');
    expect(body).toContain('"event":"RESTART_2"');
    expect(body).toContain('id: 3\nevent: telemetry\ndata: ');
    expect(body).toContain('"event":"RESTART_3"');
    expect(body).toContain('id: 4\nevent: telemetry\ndata: ');
    expect(body).toContain('"event":"RESTART_4"');
  });

  it('replays all >500 matching ring-buffer records seamlessly before live tail when ?limit is omitted', { timeout: 10_000 }, async () => {
    const { app, telemetry } = await createClaimedFixture();
    for (let i = 1; i <= 600; i += 1) {
      telemetry.sink.write({
        signal: 'log',
        ts: '2026-12-13T12:00:00.000Z',
        source: 'server',
        service: 'software-factory',
        level: 'info',
        event: `BULK_${i}`,
        attrs: {},
      });
    }
    expect(telemetry.sink.lastSeq()).toBe(600);

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const chunks: string[] = [];
    let sentLive = false;
    const body = await new Promise<string>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream`, {
        headers: {
          cookie: OWNER_COOKIE,
          'last-event-id': '1',
        },
      }, (res) => {
        expect(res.statusCode).toBe(200);
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          chunks.push(chunk);
          const combined = chunks.join('');
          if (!sentLive && combined.includes('"event":"BULK_600"')) {
            sentLive = true;
            telemetry.sink.write({
              signal: 'log',
              ts: '2026-12-13T12:00:01.000Z',
              source: 'server',
              service: 'software-factory',
              level: 'info',
              event: 'BULK_601',
              attrs: {},
            });
          } else if (combined.includes('"event":"BULK_601"')) {
            telemetry.sink.closeAllStreams();
          }
        });
        res.on('end', () => resolve(chunks.join('')));
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    const ids = [...body.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids).toHaveLength(600);
    expect(ids[0]).toBe(2);
    expect(ids[598]).toBe(600);
    expect(ids[599]).toBe(601);
    expect(body).not.toContain('"event":"BULK_1"');
    expect(body).toContain('"event":"BULK_2"');
    expect(body).toContain('"event":"BULK_502"');
    expect(body).toContain('"event":"BULK_600"');
    expect(body).toContain('"event":"BULK_601"');
  });

  it('detects lag and closes cleanly when a live stream on an empty ring receives an initial synchronous burst exceeding ring capacity', { timeout: 15_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-empty-ring-lag-'));
    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);
    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;
    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
      .run(sha256Hex('owner-session'), OWNER_CSRF, binding, Date.now() + 300_000);
    const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN, githubClientId: 'factory-client' });
    const telemetry = createFakeTelemetry({ NODE_ENV: 'production' }, 5);

    const Fastify = (await import('fastify')).default;
    const cookiePlugin = (await import('@fastify/cookie')).default;
    const app = Fastify();
    app.register(cookiePlugin);
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: management.portal,
      management,
      keepaliveMs: 60_000,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
      await management.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    expect(telemetry.sink.lastSeq()).toBe(0);
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    const chunks: string[] = [];
    const bodyPromise = new Promise<string>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream`, {
        headers: { cookie: OWNER_COOKIE },
      }, (res) => {
        expect(res.statusCode).toBe(200);
        res.setEncoding('utf8');
        markReady();
        res.on('data', (chunk: string) => chunks.push(chunk));
        res.on('end', () => resolve(chunks.join('')));
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    await ready;
    for (let i = 1; i <= 10; i += 1) {
      telemetry.sink.write({
        signal: 'log',
        ts: '2026-12-13T12:00:00.000Z',
        source: 'server',
        service: 'software-factory',
        level: 'info',
        event: `EMPTY_BURST_${i}`,
        attrs: {},
      });
    }

    const body = await bodyPromise;
    expect(body).not.toContain('EMPTY_BURST_10');
  });

  it('keeps a filtered live stream (?signal=log) open and delivers new matching logs after more than ringCapacity unrelated trace records', { timeout: 15_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-filtered-ring-'));
    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);
    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;
    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
      .run(sha256Hex('owner-session'), OWNER_CSRF, binding, Date.now() + 300_000);
    const management = openManagementRuntime(db, root, { publicOrigin: ORIGIN, githubClientId: 'factory-client' });
    const telemetry = createFakeTelemetry({ NODE_ENV: 'production' }, 10);

    const Fastify = (await import('fastify')).default;
    const cookiePlugin = (await import('@fastify/cookie')).default;
    const app = Fastify();
    app.register(cookiePlugin);
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: management.portal,
      management,
      keepaliveMs: 60_000,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
      await management.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    const chunks: string[] = [];
    let sentSecondLog = false;
    const bodyPromise = new Promise<string>((resolve, reject) => {
      const req = httpGet(`${address}/api/telemetry/stream?signal=log`, {
        headers: { cookie: OWNER_COOKIE },
      }, (res) => {
        expect(res.statusCode).toBe(200);
        res.setEncoding('utf8');
        markReady();
        res.on('data', (chunk: string) => {
          chunks.push(chunk);
          const combined = chunks.join('');
          if (!sentSecondLog && combined.includes('"event":"FILTERED_LOG_1"')) {
            sentSecondLog = true;
            for (let i = 1; i <= 25; i += 1) {
              telemetry.sink.write({
                signal: 'trace',
                ts: '2026-12-13T12:00:01.000Z',
                source: 'server',
                service: 'software-factory',
                traceId: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
                spanId: String(i).padStart(16, '0'),
                name: `unrelated.span.${i}`,
                kind: 'internal',
                status: 'ok',
                durationMs: 1,
                attrs: {},
              });
            }
            telemetry.sink.write({
              signal: 'log',
              ts: '2026-12-13T12:00:02.000Z',
              source: 'server',
              service: 'software-factory',
              level: 'warn',
              event: 'FILTERED_LOG_2',
              attrs: {},
            });
          } else if (combined.includes('"event":"FILTERED_LOG_2"')) {
            telemetry.sink.closeAllStreams();
          }
        });
        res.on('end', () => resolve(chunks.join('')));
        res.on('error', reject);
      });
      req.on('error', reject);
    });

    await ready;
    for (let i = 1; i <= 25; i += 1) {
      telemetry.sink.write({
        signal: 'trace',
        ts: '2026-12-13T12:00:00.000Z',
        source: 'server',
        service: 'software-factory',
        traceId: 'ffffffffffffffffffffffffffffffff',
        spanId: String(i).padStart(16, '0'),
        name: `initial.unrelated.${i}`,
        kind: 'internal',
        status: 'ok',
        durationMs: 1,
        attrs: {},
      });
    }
    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:00.500Z',
      source: 'server',
      service: 'software-factory',
      level: 'info',
      event: 'FILTERED_LOG_1',
      attrs: {},
    });

    const body = await bodyPromise;
    expect(body).toContain('"event":"FILTERED_LOG_1"');
    expect(body).toContain('"event":"FILTERED_LOG_2"');
    expect(body).not.toContain('unrelated.span');
    expect(body).not.toContain('initial.unrelated');
  });
});
