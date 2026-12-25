import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookiePlugin from '@fastify/cookie';
import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import type SQLite from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuildSchema, HealthSchema } from '../../../shared/core/schemas.js';
import type { BrowserIngestRecord, TelemetryRecord } from '../../../shared/core/telemetry-schemas.js';
import { SESSION_COOKIE_NAME } from '../http/constants.js';
import { createSessionGuards, readSessionId } from '../http/guards.js';
import { problemHandler } from '../http/problems.js';
import { createSseSessionRegistry, type SseSessionRegistry } from '../http/sse-registry.js';
import { hasCurrentSchema } from '../persistence/migrations.js';
import { openDatabase } from '../persistence/open.js';
import { openMigratedFileTestDb } from '../persistence/test-db.test-helper.js';
import { sha256Hex } from '../security/digest.js';
import { parseBackendTelemetryConfig } from './config.js';
import { registerFastifyTelemetry } from './fastify.js';
import {
  registerTelemetryRoutes as registerRoutes,
  type TelemetryManagementPort,
  type TelemetryPortalPort,
} from './routes.js';
import { startBackendTelemetry, type BackendTelemetry } from './sdk.js';
import { createTelemetrySink } from './sink.js';

const BUILD = {
  version: '0.1.0',
  revision: 'a'.repeat(40),
  builtAt: '2026-12-13T10:00:00.000Z',
  runUrl: null,
};
const ORIGIN = 'https://factory.example';
const PORTAL_BINDING = 'github.com:portal:factory-client';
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

function createSqliteAuthPorts(db: SQLite.Database, origin = ORIGIN): {
  portal: TelemetryPortalPort;
  management: TelemetryManagementPort;
  issueAnonymousCsrf(existingSid?: string): { csrfToken: string; sessionId?: string };
} {
  const selectUserSession = db.prepare<[string, number], { user_id: string }>(
    'SELECT user_id FROM portal_sessions WHERE session_hash = ? AND user_id IS NOT NULL AND expires_at > ?',
  );
  const selectSessionCsrf = db.prepare<[string, number], { csrf_token: string }>(
    'SELECT csrf_token FROM portal_sessions WHERE session_hash = ? AND expires_at > ?',
  );
  const selectOwner = db.prepare<[], { ok: number }>('SELECT 1 AS ok FROM management_owner LIMIT 1');
  const selectAnon = db.prepare<[string, string, number], { ok: number }>(
    'SELECT 1 AS ok FROM portal_sessions WHERE session_hash = ? AND csrf_token = ? AND user_id IS NULL AND expires_at > ?',
  );

  function issueAnonymousCsrf(existingSid?: string): { csrfToken: string; sessionId?: string } {
    const now = Date.now();
    if (existingSid) {
      const found = db.prepare<[string, number], { csrf_token: string }>(
        'SELECT csrf_token FROM portal_sessions WHERE session_hash = ? AND user_id IS NULL AND expires_at > ?',
      ).get(sha256Hex(existingSid), now);
      if (found) return { csrfToken: found.csrf_token };
    }
    const sessionId = randomBytes(24).toString('base64url');
    const csrfToken = randomBytes(24).toString('base64url');
    db.prepare('INSERT INTO portal_sessions (session_hash, csrf_token, expires_at) VALUES (?, ?, ?)')
      .run(sha256Hex(sessionId), csrfToken, now + 900_000);
    return { csrfToken, sessionId };
  }

  return {
    portal: {
      publicOrigin: origin,
      slices: {
        identity: {
          resolveRequester(sid) {
            const row = selectUserSession.get(sha256Hex(sid), Date.now());
            return row ? { id: row.user_id } : null;
          },
          verifyCsrf(sid, token) {
            const row = selectSessionCsrf.get(sha256Hex(sid), Date.now());
            return row?.csrf_token === token;
          },
        },
      },
    },
    management: {
      origin,
      setup: {
        status: () => ({ state: selectOwner.get() ? 'claimed' : 'unclaimed' }),
        validateAnonymous: (sid, csrfToken) =>
          selectAnon.get(sha256Hex(sid), csrfToken, Date.now()) !== undefined,
      },
    },
    issueAnonymousCsrf,
  };
}

function seedClaimedOwner(db: SQLite.Database, session = 'owner-session', csrf = OWNER_CSRF): void {
  db.prepare("INSERT OR IGNORE INTO management_owner VALUES (1,'github','github.com','42',?)").run(PORTAL_BINDING);
  db.exec(`INSERT OR IGNORE INTO users VALUES ('owner');
    INSERT OR IGNORE INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
  db.prepare(`INSERT OR IGNORE INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(PORTAL_BINDING);
  db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','identity','github.com',?,?)")
    .run(sha256Hex(session), csrf, PORTAL_BINDING, Date.now() + 300_000);
}

/** Registers the routes with the portal's guards, as `buildApp` does. */
function registerTelemetryRoutes(app: FastifyInstance, options: Omit<Parameters<typeof registerRoutes>[1], 'guards'>): void {
  const identity = options.portal?.slices.identity;
  const guards = createSessionGuards({
    origin: ORIGIN,
    resolveRequester: (sid) => identity?.resolveRequester(sid) ?? null,
    verifyCsrf: (sid, token) => identity?.verifyCsrf(sid, token) ?? false,
  });
  registerRoutes(app, { ...options, guards });
}

async function buildTelemetryTestServer(options: {
  db: SQLite.Database;
  telemetry: BackendTelemetry;
  claimed: boolean;
  sseRegistry?: SseSessionRegistry;
}): Promise<FastifyInstance> {
  const { db, telemetry, claimed } = options;
  const sseRegistry = options.sseRegistry ?? createSseSessionRegistry();
  const ports = createSqliteAuthPorts(db, ORIGIN);
  const app = Fastify({ logger: false, frameworkErrors: problemHandler });
  await app.register(cookiePlugin);
  registerFastifyTelemetry(app);
  app.addHook('preClose', async () => {
    sseRegistry.closeAll();
    telemetry.sink.closeAllStreams();
  });
  app.addHook('onClose', async () => {
    sseRegistry.closeAll();
    telemetry.sink.closeAllStreams();
  });
  app.get('/healthz', { schema: { response: { 200: HealthSchema, 503: HealthSchema } } }, (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return hasCurrentSchema(db) ? { status: 'ok' } : reply.code(503).send({ status: 'unavailable' });
  });
  app.get('/api/build', { schema: { response: { 200: BuildSchema } } }, (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return BUILD;
  });
  app.get('/api/auth/csrf', (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const created = ports.issueAnonymousCsrf(readSessionId(req));
    if (created.sessionId) {
      reply.setCookie(SESSION_COOKIE_NAME, created.sessionId, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
      });
    }
    return { csrfToken: created.csrfToken };
  });
  registerTelemetryRoutes(app, {
    telemetry,
    db,
    sseRegistry,
    ...(claimed ? { portal: ports.portal } : {}),
    management: ports.management,
  });
  await app.ready();
  return app;
}

interface Fixture {
  app: FastifyInstance;
  telemetry: ReturnType<typeof createFakeTelemetry>;
  db: ReturnType<typeof openDatabase>;
  sseRegistry: SseSessionRegistry;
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
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  seedClaimedOwner(db);

  const sseRegistry = createSseSessionRegistry();
  const telemetry = createFakeTelemetry(env);
  const app = await buildTelemetryTestServer({ db, telemetry, claimed: true, sseRegistry });

  const close = async () => {
    await app.close();
    await telemetry.shutdown();
    if (db.open) db.close();
    rmSync(root, { recursive: true, force: true });
  };
  cleanups.push(close);
  return { app, telemetry, db, sseRegistry, root, close };
}

async function createUnclaimedFixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-unclaimed-'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  const sseRegistry = createSseSessionRegistry();
  const telemetry = createFakeTelemetry();
  const app = await buildTelemetryTestServer({ db, telemetry, claimed: false, sseRegistry });

  const close = async () => {
    await app.close();
    await telemetry.shutdown();
    if (db.open) db.close();
    rmSync(root, { recursive: true, force: true });
  };
  cleanups.push(close);
  return { app, telemetry, db, sseRegistry, root, close };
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

    const missingCsrf = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie: OWNER_COOKIE, origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
      payload,
    });
    expect(missingCsrf.statusCode).toBe(403);
    expect(missingCsrf.json().code).toBe('CSRF_INVALID');

    const badCsrf = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie: OWNER_COOKIE, origin: ORIGIN, 'x-csrf-token': 'wrong-token' },
      payload,
    });
    expect(badCsrf.statusCode).toBe(403);
    expect(badCsrf.json().code).toBe('CSRF_INVALID');

    const crossOrigin = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie: OWNER_COOKIE, origin: 'https://evil.example', 'x-csrf-token': OWNER_CSRF },
      payload,
    });
    expect(crossOrigin.statusCode).toBe(403);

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

    const unauth = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-csrf-token': OWNER_CSRF },
      payload,
    });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().code).toBe('AUTH_REQUIRED');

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

    const bigRecord = sampleBrowserLog({
      attrs: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, 'x'.repeat(400)])),
    });
    const over64Kb = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers,
      payload: { records: [bigRecord] },
    });
    expect(over64Kb.statusCode).toBe(413);
  });

  it('enforces a 600 records/min sliding-window rate limit returning 429 without error-log spam', async () => {
    let now = 1_700_000_000_000;
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-ratelimit-'));
    const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
    seedClaimedOwner(db);
    const ports = createSqliteAuthPorts(db, ORIGIN);
    const telemetry = createFakeTelemetry();

    const app = Fastify();
    app.register(cookiePlugin);
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: ports.portal,
      management: ports.management,
      clock: () => now,
    });
    await app.ready();
    cleanups.push(async () => {
      await app.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    const headers = { cookie: OWNER_COOKIE, origin: ORIGIN, 'x-csrf-token': OWNER_CSRF };
    const batch50 = { records: Array.from({ length: 50 }, () => sampleBrowserTrace()) };

    for (let i = 0; i < 12; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/api/telemetry/ingest', headers, payload: batch50 });
      expect(res.statusCode).toBe(204);
    }

    const limited = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers,
      payload: { records: [sampleBrowserTrace()] },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    expect(telemetry.sink.query({ signal: 'log', source: 'server' })).toHaveLength(0);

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

    const minimal = Fastify();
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

  it('tracks active /api/telemetry/stream connections in sseRegistry so closeForSession closes only the targeted session stream and closeAll closes remaining streams', async () => {
    const { app, db, telemetry, sseRegistry } = await createClaimedFixture();
    seedClaimedOwner(db, 'owner-session-2', 'csrf-owner-2');

    const address = await app.listen({ host: '127.0.0.1', port: 0 });

    const openSse = (cookie: string) => {
      let markReady!: () => void;
      const ready = new Promise<void>((resolve) => { markReady = resolve; });
      const chunks: string[] = [];
      let ended = false;
      const done = new Promise<string>((resolve, reject) => {
        const req = httpGet(`${address}/api/telemetry/stream`, { headers: { cookie } }, (res) => {
          expect(res.statusCode).toBe(200);
          res.setEncoding('utf8');
          markReady();
          res.on('data', (chunk: string) => chunks.push(chunk));
          res.on('end', () => {
            ended = true;
            resolve(chunks.join(''));
          });
          res.on('error', reject);
        });
        req.on('error', reject);
      });
      return { ready, done, isEnded: () => ended, readSoFar: () => chunks.join('') };
    };

    const s1 = openSse('factory_session=owner-session');
    const s2 = openSse('factory_session=owner-session-2');
    await Promise.all([s1.ready, s2.ready]);

    sseRegistry.closeForSession('owner-session');
    const body1 = await s1.done;
    expect(s1.isEnded()).toBe(true);
    expect(s2.isEnded()).toBe(false);

    telemetry.sink.write({
      signal: 'log',
      ts: '2026-12-13T12:00:05.000Z',
      source: 'server',
      service: 'software-factory',
      level: 'info',
      event: 'ONLY_FOR_SESSION_2',
      attrs: {},
    });

    await vi.waitFor(() => {
      expect(s2.readSoFar()).toContain('ONLY_FOR_SESSION_2');
    });
    expect(body1).not.toContain('ONLY_FOR_SESSION_2');

    sseRegistry.closeAll();
    const body2 = await s2.done;
    expect(body2).toContain('ONLY_FOR_SESSION_2');
  });

  it('sends SSE keepalives, replays by limit/filters, and closes stream when owner session is revoked', async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-sse-keepalive-'));
    const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
    seedClaimedOwner(db);
    const ports = createSqliteAuthPorts(db, ORIGIN);
    const telemetry = createFakeTelemetry();

    const app = Fastify();
    app.register(cookiePlugin);
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: ports.portal,
      management: ports.management,
      keepaliveMs: 25,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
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
    const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
    seedClaimedOwner(db);
    const ports = createSqliteAuthPorts(db, ORIGIN);
    const telemetry = createFakeTelemetry();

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
      portal: ports.portal,
      management: ports.management,
      keepaliveMs: 25,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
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

  it('drains active SSE clients promptly via preClose when app.close() is called without manual closeAllStreams()', async () => {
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
    const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
    seedClaimedOwner(db);

    const app = await buildTelemetryTestServer({ db, telemetry, claimed: true });
    cleanups.push(async () => {
      await app.close();
      await telemetry.shutdown();
      if (db.open) db.close();
      rmSync(root, { recursive: true, force: true });
    });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    await telemetry.forceFlush();
    spanExporter.reset();
    await metricReader.forceFlush();
    metricExporter.reset();
    const beforeSeq = telemetry.sink.lastSeq();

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

    expect(spanExporter.getFinishedSpans()).toHaveLength(0);
    expect(telemetry.sink.query({ source: 'server', afterSeq: beforeSeq })).toHaveLength(0);
    const collectedMetrics = metricExporter.getMetrics().flatMap((rm) =>
      rm.scopeMetrics.flatMap((sm) => sm.metrics));
    const httpMetrics = collectedMetrics.filter((m) => m.descriptor.name.startsWith('http.'));
    expect(httpMetrics).toHaveLength(0);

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

  it('delivers live spans on unfiltered GET /api/telemetry/stream with zero recursive sqlite.select.portal_sessions feedback spans', async () => {
    const telemetry = startBackendTelemetry({
      NODE_ENV: 'production',
      OTEL_TRACES_SAMPLER: 'always_on',
    });

    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-sse-no-loop-'));
    const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
    seedClaimedOwner(db);

    const app = await buildTelemetryTestServer({ db, telemetry, claimed: true });
    cleanups.push(async () => {
      await app.close();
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
    const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
    seedClaimedOwner(db);
    const ports = createSqliteAuthPorts(db, ORIGIN);
    const telemetry = createFakeTelemetry();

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
      portal: ports.portal,
      management: ports.management,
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
    const guestCsrf = 'csrf-guest-fixture';
    const guestCookie = 'factory_session=guest-session';

    db.exec(`INSERT INTO users VALUES ('guest');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('guest-identity','guest','github','portal:github.com','99')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('guest-grant','guest','guest-identity','github.com','portal',?,'guest-vault-ref')`).run(PORTAL_BINDING);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'guest','guest-identity','github.com',?,?)")
      .run(sha256Hex('guest-session'), guestCsrf, PORTAL_BINDING, Date.now() + 300_000);

    const recentRes = await app.inject({ url: '/api/telemetry/recent', headers: { cookie: guestCookie } });
    expect(recentRes.statusCode).toBe(403);
    expect(recentRes.json().code).toBe('ACCESS_DENIED');

    const streamRes = await app.inject({ url: '/api/telemetry/stream', headers: { cookie: guestCookie } });
    expect(streamRes.statusCode).toBe(403);
    expect(streamRes.json().code).toBe('ACCESS_DENIED');

    const ingestNoCsrf = await app.inject({
      method: 'POST',
      url: '/api/telemetry/ingest',
      headers: { cookie: guestCookie, origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
      payload: { records: [sampleBrowserTrace()] },
    });
    expect(ingestNoCsrf.statusCode).toBe(403);
    expect(ingestNoCsrf.json().code).toBe('ACCESS_DENIED');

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

    const ownerHeaders = { cookie: OWNER_COOKIE, origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-csrf-token': OWNER_CSRF };
    for (let i = 0; i < 12; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/api/telemetry/ingest', headers: ownerHeaders, payload: batch50 });
      expect(res.statusCode).toBe(204);
    }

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

    const fakePortal: TelemetryPortalPort = {
      publicOrigin: ORIGIN,
      slices: {
        identity: {
          resolveRequester: async (sid: string) => (sid === 'fake-owner' ? { id: 'owner' } : null),
          verifyCsrf: async () => true,
        },
      },
    };

    const appWithOverride = Fastify();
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

  it('revalidates authorization before each replayed SSE record so revocation mid-stalled-replay drops remaining buffered records', async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-replay-revoke-'));
    const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
    seedClaimedOwner(db);
    const ports = createSqliteAuthPorts(db, ORIGIN);
    const telemetry = createFakeTelemetry();

    const app = Fastify();
    app.register(cookiePlugin);
    let stalledFirstReplay = false;
    app.addHook('onRequest', async (_request, reply) => {
      const origWrite = reply.raw.write.bind(reply.raw);
      reply.raw.write = ((chunk: unknown, ...rest: unknown[]) => {
        const result = (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
        if (!stalledFirstReplay && typeof chunk === 'string' && chunk.includes('REPLAY_STALL_1')) {
          stalledFirstReplay = true;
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
      portal: ports.portal,
      management: ports.management,
      keepaliveMs: 60_000,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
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

  it('delivers a synchronous burst of 350 records completely on a fast SSE stream without closing', async () => {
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

  it('closes a genuinely stalled SSE client cleanly once ring eviction overtakes lastSentSeq', async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-ring-lag-'));
    const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
    seedClaimedOwner(db);
    const ports = createSqliteAuthPorts(db, ORIGIN);
    const telemetry = createFakeTelemetry({ NODE_ENV: 'production' }, 4);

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
          return false;
        }
        return result;
      }) as typeof reply.raw.write;
    });
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: ports.portal,
      management: ports.management,
      keepaliveMs: 60_000,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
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
        event: 'LAG_EVENT_1'.replace('1', event.slice(-1)),
        attrs: {},
      });
    }

    const body = await bodyPromise;
    expect(stalled).toBe(true);
    expect(body).toContain('"event":"LAG_EVENT_1"');
    expect(body).not.toContain('LAG_EVENT_2');
    expect(body).not.toContain('LAG_EVENT_6');
  });

  it('resets effectiveAfterSeq to 0 when Last-Event-ID exceeds sink.lastSeq() after a server restart', async () => {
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

  it('replays all >500 matching ring-buffer records seamlessly before live tail when ?limit is omitted', async () => {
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

  it('detects lag and closes cleanly when a live stream on an empty ring receives an initial synchronous burst exceeding ring capacity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-empty-ring-lag-'));
    const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
    seedClaimedOwner(db);
    const ports = createSqliteAuthPorts(db, ORIGIN);
    const telemetry = createFakeTelemetry({ NODE_ENV: 'production' }, 5);

    const app = Fastify();
    app.register(cookiePlugin);
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: ports.portal,
      management: ports.management,
      keepaliveMs: 60_000,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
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

  it('keeps a filtered live stream (?signal=log) open and delivers new matching logs after more than ringCapacity unrelated trace records', async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-telemetry-filtered-ring-'));
    const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
    seedClaimedOwner(db);
    const ports = createSqliteAuthPorts(db, ORIGIN);
    const telemetry = createFakeTelemetry({ NODE_ENV: 'production' }, 10);

    const app = Fastify();
    app.register(cookiePlugin);
    registerTelemetryRoutes(app, {
      telemetry,
      db,
      portal: ports.portal,
      management: ports.management,
      keepaliveMs: 60_000,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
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
        name: `initial.span.${i}`,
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
  });
});
