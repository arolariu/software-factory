import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../core/app.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { ApiFailure, sendProblem } from '../../core/http/problems.js';
import { migrate } from '../../core/persistence/migrations.js';
import { openDatabase } from '../../core/persistence/open.js';
import { sha256Hex } from '../../core/security/digest.js';
import { openManagementRuntime } from '../../core/composition/management-runtime.js';
import { createRegistry } from '../identity/github-hosts.js';
import type { ChildProcessLike, GatewaySpawnFn } from './gateway-supervisor.js';
import type { RunnersModule } from './module.js';
import { decodePairingTicket } from './protocol/protocol.js';
import { registerRunnersRoutes } from './routes.js';

const ORIGIN = 'https://factory.example';
const VALID_UUID_1 = '11111111-1111-4111-8111-111111111111';
const VALID_UUID_2 = '22222222-2222-4222-8222-222222222222';

interface MockChild extends ChildProcessLike {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  commands: Array<Record<string, unknown>>;
  emitStdout(event: Record<string, unknown>): void;
  emitExit(code?: number | null): void;
}

function createMockChild(): MockChild {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const commands: Array<Record<string, unknown>> = [];
  let buffer = '';
  let exitCode: number | null = null;
  let closed = false;

  const emitExit = (code: number | null = 0) => {
    if (exitCode === null) {
      exitCode = code;
      emitter.emit('exit', code, null);
    }
    if (!closed) {
      closed = true;
      stdout.end();
      stderr.end();
      emitter.emit('close', code, null);
    }
  };

  stdin.on('data', (chunk: Buffer | string) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        commands.push(parsed);
        if (parsed['type'] === 'shutdown') {
          queueMicrotask(() => emitExit(0));
        }
      }
      idx = buffer.indexOf('\n');
    }
  });

  return {
    stdin,
    stdout,
    stderr,
    commands,
    get exitCode() {
      return exitCode;
    },
    kill: vi.fn(() => {
      queueMicrotask(() => emitExit(null));
      return true;
    }),
    on(event, listener) {
      emitter.on(event, listener);
      return this;
    },
    emitStdout(event) {
      stdout.write(`${JSON.stringify(event)}\n`);
    },
    emitExit,
  };
}

function sampleRunner(overrides: Record<string, unknown> = {}) {
  return {
    id: VALID_UUID_1,
    name: 'Build Box',
    publicKey: 'runner-pub-key-1',
    platform: 'linux' as const,
    arch: 'x64' as const,
    version: '0.1.0',
    state: 'needs_copilot' as const,
    isDefault: true,
    online: true,
    linkPath: 'direct' as const,
    capacity: 4,
    runningSessions: 0,
    parkedSessions: 0,
    copilotGrantState: null,
    activeCopilotFlow: null,
    lastHeartbeatAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function createMockRunners(): RunnersModule {
  const recordToolAudit = vi.fn();
  return {
    start: vi.fn(),
    stop: vi.fn(),
    close: vi.fn(async () => {}),
    list: vi.fn(() => ({
      gateway: {
        state: 'ready' as const,
        reason: null,
        endpointId: 'gw-endpoint-1',
        directAddresses: ['127.0.0.1:41234'],
        relayUrl: null,
      },
      settings: {
        version: 1,
        relayMode: 'none' as const,
        relayUrl: null,
        accountSessionLimit: 3,
      },
      runners: [sampleRunner()],
    })),
    createPairing: vi.fn(() => ({
      pairingId: VALID_UUID_2,
      ticket: 'sfpair1_test_ticket',
      expiresAt: 1_700_000_600_000,
    })),
    getPairing: vi.fn(() => ({
      pairingId: VALID_UUID_2,
      state: 'waiting' as const,
      expiresAt: 1_700_000_600_000,
      runnerId: null,
    })),
    cancelPairing: vi.fn(),
    updateRunner: vi.fn(() => sampleRunner({ name: 'Renamed Box', isDefault: false })),
    unpairRunner: vi.fn(() => ({ runnerId: VALID_UUID_1, state: 'unpaired' as const })),
    updateSettings: vi.fn(async () => ({
      version: 2,
      relayMode: 'n0' as const,
      relayUrl: null,
      accountSessionLimit: 4,
    })),
    startCopilotGrant: vi.fn(async () => ({
      flowId: VALID_UUID_2,
      expiresAt: 1_700_000_900_000,
      browserInstructions: {
        url: 'https://github.com/login/device' as const,
        userCode: 'ABCD-1234',
      },
    })),
    getCopilotGrantStatus: vi.fn(() => ({ state: 'pending' as const })),
    completeCopilotGrant: vi.fn(() =>
      sampleRunner({ state: 'paired', copilotGrantState: 'active' }),
    ),
    cancelCopilotGrant: vi.fn(),
    sweepExpiredPairings: vi.fn(),
    pollCopilotFlows: vi.fn(async () => {}),
    runSchedulerPass: vi.fn(),
    enqueueLease: vi.fn(),
    getLease: vi.fn(() => null),
    getActiveLeaseForSession: vi.fn(() => null),
    revokeRunLeases: vi.fn(async () => {}),
    listOpenQuestions: vi.fn(() => []),
    answerQuestion: vi.fn(),
    availableRunnersForRun: vi.fn(() => []),
    recordToolAudit,
    listToolAuditForRun: vi.fn(() => []),
    toolAuditSink: { record: recordToolAudit },
  };
}

async function createRouteApp(runners: RunnersModule) {
  const app = Fastify({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    frameworkErrors: sendProblem,
  });
  const guards = createSessionGuards({
    origin: ORIGIN,
    resolveRequester: async (sid) => (sid === 'owner-session' ? { id: 'owner-1' } : null),
    verifyCsrf: async (sid, token) =>
      (sid === 'owner-session' || sid === 'anon-session') && token === 'valid-csrf',
  });
  registerRunnersRoutes(app, { runners, guards });
  await app.ready();
  return app;
}

describe('registerRunnersRoutes', () => {
  const authHeaders = {
    cookie: 'factory_session=owner-session',
    origin: ORIGIN,
    'x-csrf-token': 'valid-csrf',
  };

  it('enforces session auth (401) and Cache-Control: no-store across all 11 routes', async () => {
    const runners = createMockRunners();
    const app = await createRouteApp(runners);
    try {
      const requests = [
        { method: 'GET' as const, url: '/api/runners' },
        { method: 'POST' as const, url: '/api/runners/pairings' },
        { method: 'GET' as const, url: `/api/runners/pairings/${VALID_UUID_2}` },
        { method: 'DELETE' as const, url: `/api/runners/pairings/${VALID_UUID_2}` },
        { method: 'POST' as const, url: `/api/runners/${VALID_UUID_1}/copilot-grant` },
        { method: 'GET' as const, url: `/api/runners/${VALID_UUID_1}/copilot-grant/${VALID_UUID_2}` },
        { method: 'POST' as const, url: `/api/runners/${VALID_UUID_1}/copilot-grant/${VALID_UUID_2}/complete` },
        { method: 'DELETE' as const, url: `/api/runners/${VALID_UUID_1}/copilot-grant/${VALID_UUID_2}` },
        { method: 'PATCH' as const, url: `/api/runners/${VALID_UUID_1}`, payload: { name: 'Box' } },
        { method: 'DELETE' as const, url: `/api/runners/${VALID_UUID_1}` },
        { method: 'PATCH' as const, url: '/api/settings/byoc', payload: { version: 1, relayMode: 'none' } },
      ];

      for (const req of requests) {
        const noCookie = await app.inject(req);
        expect(noCookie.statusCode).toBe(401);
        expect(noCookie.json().code).toBe('AUTH_REQUIRED');
        expect(noCookie.headers['cache-control']).toBe('no-store');

        const unknownSession = await app.inject({
          ...req,
          headers: { cookie: 'factory_session=expired-session', origin: ORIGIN, 'x-csrf-token': 'valid-csrf' },
        });
        expect([401, 403]).toContain(unknownSession.statusCode);
        expect(unknownSession.headers['cache-control']).toBe('no-store');
      }

      const staleGet = await app.inject({
        method: 'GET',
        url: '/api/runners',
        headers: { cookie: 'factory_session=unknown-session' },
      });
      expect(staleGet.statusCode).toBe(401);
      expect(staleGet.json().code).toBe('AUTH_REQUIRED');

      const anonWrite = await app.inject({
        method: 'POST',
        url: '/api/runners/pairings',
        headers: { cookie: 'factory_session=anon-session', origin: ORIGIN, 'x-csrf-token': 'valid-csrf' },
      });
      expect(anonWrite.statusCode).toBe(401);
      expect(anonWrite.json().code).toBe('AUTH_REQUIRED');
      expect(anonWrite.headers['cache-control']).toBe('no-store');
    } finally {
      await app.close();
    }
  });

  it('enforces Origin and X-CSRF-Token (403 CSRF_INVALID) on every mutating route', async () => {
    const runners = createMockRunners();
    const app = await createRouteApp(runners);
    try {
      const mutations = [
        { method: 'POST' as const, url: '/api/runners/pairings' },
        { method: 'DELETE' as const, url: `/api/runners/pairings/${VALID_UUID_2}` },
        { method: 'POST' as const, url: `/api/runners/${VALID_UUID_1}/copilot-grant` },
        { method: 'POST' as const, url: `/api/runners/${VALID_UUID_1}/copilot-grant/${VALID_UUID_2}/complete` },
        { method: 'DELETE' as const, url: `/api/runners/${VALID_UUID_1}/copilot-grant/${VALID_UUID_2}` },
        { method: 'PATCH' as const, url: `/api/runners/${VALID_UUID_1}`, payload: { name: 'Box' } },
        { method: 'DELETE' as const, url: `/api/runners/${VALID_UUID_1}` },
        { method: 'PATCH' as const, url: '/api/settings/byoc', payload: { version: 1, relayMode: 'none' } },
      ];

      for (const req of mutations) {
        const missingOrigin = await app.inject({
          ...req,
          headers: { cookie: authHeaders.cookie, 'x-csrf-token': 'valid-csrf' },
        });
        expect(missingOrigin.statusCode).toBe(403);
        expect(missingOrigin.json().code).toBe('CSRF_INVALID');
        expect(missingOrigin.headers['cache-control']).toBe('no-store');

        const wrongOrigin = await app.inject({
          ...req,
          headers: { cookie: authHeaders.cookie, origin: 'https://evil.example', 'x-csrf-token': 'valid-csrf' },
        });
        expect(wrongOrigin.statusCode).toBe(403);
        expect(wrongOrigin.json().code).toBe('CSRF_INVALID');

        const missingCsrf = await app.inject({
          ...req,
          headers: { cookie: authHeaders.cookie, origin: ORIGIN },
        });
        expect(missingCsrf.statusCode).toBe(403);
        expect(missingCsrf.json().code).toBe('CSRF_INVALID');

        const wrongCsrf = await app.inject({
          ...req,
          headers: { cookie: authHeaders.cookie, origin: ORIGIN, 'x-csrf-token': 'wrong-csrf' },
        });
        expect(wrongCsrf.statusCode).toBe(403);
        expect(wrongCsrf.json().code).toBe('CSRF_INVALID');
      }
    } finally {
      await app.close();
    }
  });

  it('serves all 11 routes, accepts both {} and empty bodies on empty-body POSTs, and returns no-store', async () => {
    const runners = createMockRunners();
    const app = await createRouteApp(runners);
    try {
      const listRes = await app.inject({ method: 'GET', url: '/api/runners', headers: { cookie: authHeaders.cookie } });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.headers['cache-control']).toBe('no-store');
      expect(listRes.json().runners).toHaveLength(1);
      expect(runners.list).toHaveBeenCalledWith({ id: 'owner-1' }, 'owner-session');

      const pairJson = await app.inject({ method: 'POST', url: '/api/runners/pairings', headers: authHeaders, payload: {} });
      expect(pairJson.statusCode).toBe(201);
      expect(pairJson.headers['cache-control']).toBe('no-store');
      expect(pairJson.json().pairingId).toBe(VALID_UUID_2);

      const pairEmpty = await app.inject({ method: 'POST', url: '/api/runners/pairings', headers: authHeaders });
      expect(pairEmpty.statusCode).toBe(201);
      expect(pairEmpty.headers['cache-control']).toBe('no-store');

      const getPairing = await app.inject({
        method: 'GET',
        url: `/api/runners/pairings/${VALID_UUID_2}`,
        headers: { cookie: authHeaders.cookie },
      });
      expect(getPairing.statusCode).toBe(200);
      expect(getPairing.headers['cache-control']).toBe('no-store');
      expect(getPairing.json().state).toBe('waiting');

      const cancelPairing = await app.inject({
        method: 'DELETE',
        url: `/api/runners/pairings/${VALID_UUID_2}`,
        headers: authHeaders,
      });
      expect(cancelPairing.statusCode).toBe(204);
      expect(cancelPairing.headers['cache-control']).toBe('no-store');
      expect(runners.cancelPairing).toHaveBeenCalledWith({ id: 'owner-1' }, VALID_UUID_2);

      const startJson = await app.inject({
        method: 'POST',
        url: `/api/runners/${VALID_UUID_1}/copilot-grant`,
        headers: authHeaders,
        payload: {},
      });
      expect(startJson.statusCode).toBe(200);
      expect(startJson.headers['cache-control']).toBe('no-store');
      expect(startJson.json().flowId).toBe(VALID_UUID_2);
      expect(runners.startCopilotGrant).toHaveBeenCalledWith({ id: 'owner-1' }, 'owner-session', VALID_UUID_1);

      const startEmpty = await app.inject({
        method: 'POST',
        url: `/api/runners/${VALID_UUID_1}/copilot-grant`,
        headers: authHeaders,
      });
      expect(startEmpty.statusCode).toBe(200);

      const statusRes = await app.inject({
        method: 'GET',
        url: `/api/runners/${VALID_UUID_1}/copilot-grant/${VALID_UUID_2}`,
        headers: { cookie: authHeaders.cookie },
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.headers['cache-control']).toBe('no-store');
      expect(statusRes.json()).toEqual({ state: 'pending' });
      expect(runners.getCopilotGrantStatus).toHaveBeenCalledWith({ id: 'owner-1' }, 'owner-session', VALID_UUID_1, VALID_UUID_2);

      const completeJson = await app.inject({
        method: 'POST',
        url: `/api/runners/${VALID_UUID_1}/copilot-grant/${VALID_UUID_2}/complete`,
        headers: authHeaders,
        payload: {},
      });
      expect(completeJson.statusCode).toBe(200);
      expect(completeJson.headers['cache-control']).toBe('no-store');
      expect(completeJson.json().state).toBe('paired');
      expect(runners.completeCopilotGrant).toHaveBeenCalledWith({ id: 'owner-1' }, 'owner-session', VALID_UUID_1, VALID_UUID_2);

      const completeEmpty = await app.inject({
        method: 'POST',
        url: `/api/runners/${VALID_UUID_1}/copilot-grant/${VALID_UUID_2}/complete`,
        headers: authHeaders,
      });
      expect(completeEmpty.statusCode).toBe(200);

      const cancelGrant = await app.inject({
        method: 'DELETE',
        url: `/api/runners/${VALID_UUID_1}/copilot-grant/${VALID_UUID_2}`,
        headers: authHeaders,
      });
      expect(cancelGrant.statusCode).toBe(204);
      expect(cancelGrant.headers['cache-control']).toBe('no-store');
      expect(runners.cancelCopilotGrant).toHaveBeenCalledWith({ id: 'owner-1' }, 'owner-session', VALID_UUID_1, VALID_UUID_2);

      const patchRunner = await app.inject({
        method: 'PATCH',
        url: `/api/runners/${VALID_UUID_1}`,
        headers: authHeaders,
        payload: { name: 'Renamed Box', isDefault: false },
      });
      expect(patchRunner.statusCode).toBe(200);
      expect(patchRunner.headers['cache-control']).toBe('no-store');
      expect(patchRunner.json().name).toBe('Renamed Box');
      expect(runners.updateRunner).toHaveBeenCalledWith(
        { id: 'owner-1' },
        VALID_UUID_1,
        { name: 'Renamed Box', isDefault: false },
        'owner-session',
      );

      const unpairRes = await app.inject({
        method: 'DELETE',
        url: `/api/runners/${VALID_UUID_1}`,
        headers: authHeaders,
      });
      expect(unpairRes.statusCode).toBe(200);
      expect(unpairRes.headers['cache-control']).toBe('no-store');
      expect(unpairRes.json()).toEqual({ runnerId: VALID_UUID_1, state: 'unpaired' });

      const settingsRes = await app.inject({
        method: 'PATCH',
        url: '/api/settings/byoc',
        headers: authHeaders,
        payload: { version: 1, relayMode: 'n0', accountSessionLimit: 4 },
      });
      expect(settingsRes.statusCode).toBe(200);
      expect(settingsRes.headers['cache-control']).toBe('no-store');
      expect(settingsRes.json()).toEqual({
        version: 2,
        relayMode: 'n0',
        relayUrl: null,
        accountSessionLimit: 4,
      });
    } finally {
      await app.close();
    }
  });

  it('maps domain ApiFailure errors and enforces strict TypeBox schema validation', async () => {
    const runners = createMockRunners();
    vi.mocked(runners.createPairing).mockImplementationOnce(() => {
      throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    });
    vi.mocked(runners.updateSettings).mockImplementationOnce(async () => {
      throw new ApiFailure('SETTINGS_CHANGED');
    });
    const app = await createRouteApp(runners);
    try {
      const unavailable = await app.inject({ method: 'POST', url: '/api/runners/pairings', headers: authHeaders });
      expect(unavailable.statusCode).toBe(409);
      expect(unavailable.json().code).toBe('CAPABILITY_UNAVAILABLE');
      expect(unavailable.headers['cache-control']).toBe('no-store');

      const stale = await app.inject({
        method: 'PATCH',
        url: '/api/settings/byoc',
        headers: authHeaders,
        payload: { version: 0, relayMode: 'none' },
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().code).toBe('SETTINGS_CHANGED');

      const extraPairing = await app.inject({
        method: 'POST',
        url: '/api/runners/pairings',
        headers: authHeaders,
        payload: { unexpected: true },
      });
      expect(extraPairing.statusCode).toBe(400);
      expect(extraPairing.json().code).toBe('INVALID_REQUEST');

      const badParam = await app.inject({
        method: 'GET',
        url: '/api/runners/pairings/not-a-uuid',
        headers: { cookie: authHeaders.cookie },
      });
      expect(badParam.statusCode).toBe(400);
      expect(badParam.json().code).toBe('INVALID_REQUEST');

      const badFlowParam = await app.inject({
        method: 'GET',
        url: `/api/runners/${VALID_UUID_1}/copilot-grant/not-a-uuid`,
        headers: { cookie: authHeaders.cookie },
      });
      expect(badFlowParam.statusCode).toBe(400);
      expect(badFlowParam.json().code).toBe('INVALID_REQUEST');

      const extraRunnerPatch = await app.inject({
        method: 'PATCH',
        url: `/api/runners/${VALID_UUID_1}`,
        headers: authHeaders,
        payload: { name: 'Valid', extraField: 1 },
      });
      expect(extraRunnerPatch.statusCode).toBe(400);
      expect(extraRunnerPatch.json().code).toBe('INVALID_REQUEST');

      const badRelayUrl = await app.inject({
        method: 'PATCH',
        url: '/api/settings/byoc',
        headers: authHeaders,
        payload: { version: 1, relayMode: 'url', relayUrl: 'http://insecure.example' },
      });
      expect(badRelayUrl.statusCode).toBe(400);
      expect(badRelayUrl.json().code).toBe('INVALID_REQUEST');
    } finally {
      await app.close();
    }
  });
});

describe('Runners runtime integration & Review Focus #5 isolation', () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  function createRuntimeFixture(options?: {
    fetcher?: typeof fetch;
    trialTarget?: { repoId: string; ownerId: string };
  }) {
    root = mkdtempSync(join(tmpdir(), 'factory-runners-http-int-'));
    const artifactDir = join(root, 'dist');
    const staticRoot = join(artifactDir, 'web');
    mkdirSync(join(staticRoot, 'assets'), { recursive: true });
    mkdirSync(join(artifactDir, 'bin'), { recursive: true });
    writeFileSync(join(staticRoot, 'index.html'), '<main>Fixture</main>');
    const fakeBin = join(artifactDir, 'bin', process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway');
    writeFileSync(fakeBin, '');

    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);

    const origin = ORIGIN;
    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
      .registration('github.com', 'portal').binding;

    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,'csrf-fixture','owner','identity','github.com',?,?)")
      .run(sha256Hex('owner-session'), binding, Date.now() + 60_000);
    db.prepare("INSERT INTO portal_sessions VALUES (?,'csrf-second','owner','identity','github.com',?,?)")
      .run(sha256Hex('second-session'), binding, Date.now() + 60_000);

    const children: MockChild[] = [];
    const gatewaySpawn: GatewaySpawnFn = vi.fn(() => {
      const child = createMockChild();
      children.push(child);
      return child;
    });

    const management = openManagementRuntime(
      db,
      root,
      {
        publicOrigin: origin,
        githubClientId: 'factory-client',
        artifactDir,
        gatewaySpawn,
      },
      options?.fetcher,
      options?.trialTarget,
    );

    return { root, db, staticRoot, management, children, gatewaySpawn, origin };
  }

  it('isolates runner Copilot flows from GET /api/authorization/flows and pushes allowPairing=false immediately on pairing cancel', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          device_code: 'runner-dev-code-1',
          user_code: 'RUNR-9999',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'ghu_runner_token_1',
          refresh_token: 'ghr_runner_refresh_1',
          token_type: 'bearer',
          expires_in: 3600,
        }),
      )
      .mockResolvedValueOnce(Response.json({ id: 42, login: 'owner' }));

    const fixture = createRuntimeFixture({ fetcher });
    const app = await buildApp({
      db: fixture.db,
      management: fixture.management,
      portal: fixture.management.portal!,
      staticRoot: fixture.staticRoot,
      build: { revision: null, builtAt: null, runUrl: null },
    });
    const headers = {
      cookie: 'factory_session=owner-session',
      origin: ORIGIN,
      'x-csrf-token': 'csrf-fixture',
    };

    try {
      fixture.management.start();
      expect(fixture.children).toHaveLength(1);
      const child = fixture.children[0]!;

      const beforeReady = await app.inject({ method: 'POST', url: '/api/runners/pairings', headers });
      expect(beforeReady.statusCode).toBe(409);
      expect(beforeReady.json().code).toBe('CAPABILITY_UNAVAILABLE');

      child.emitStdout({
        type: 'ready',
        addr: { id: 'gw-pub-key', direct: ['127.0.0.1:41234'], relay: null },
        boundPort: 41234,
      });

      const p1 = await app.inject({ method: 'POST', url: '/api/runners/pairings', headers });
      expect(p1.statusCode).toBe(201);
      const p1Id = p1.json().pairingId as string;
      const policiesAfterCreate = child.commands.filter((c) => c['type'] === 'policy');
      expect(policiesAfterCreate.at(-1)?.['allowPairing']).toBe(true);

      const cancelRes = await app.inject({ method: 'DELETE', url: `/api/runners/pairings/${p1Id}`, headers });
      expect(cancelRes.statusCode).toBe(204);
      const policiesAfterCancel = child.commands.filter((c) => c['type'] === 'policy');
      expect(policiesAfterCancel.at(-1)?.['allowPairing']).toBe(false);

      const p2 = await app.inject({ method: 'POST', url: '/api/runners/pairings', headers, payload: {} });
      expect(p2.statusCode).toBe(201);
      const p2Body = p2.json() as { pairingId: string; ticket: string };
      const decoded = decodePairingTicket(p2Body.ticket);

      child.emitStdout({
        type: 'conn_opened',
        connId: 'conn-1',
        remoteKey: 'runner-pub-key-abc',
        path: 'direct',
        authenticated: false,
      });
      child.emitStdout({
        type: 'frame',
        connId: 'conn-1',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'pair.claim',
          params: {
            secret: decoded.secret,
            runnerName: 'Workstation',
            platform: 'linux',
            arch: 'x64',
            version: '0.1.0',
            protocolVersions: [1],
          },
        }),
      });

      const pairingStatus = await app.inject({
        method: 'GET',
        url: `/api/runners/pairings/${p2Body.pairingId}`,
        headers: { cookie: headers.cookie },
      });
      expect(pairingStatus.statusCode).toBe(200);
      expect(pairingStatus.json().state).toBe('needs_copilot');
      const runnerId = pairingStatus.json().runnerId as string;

      const flowRes = await app.inject({
        method: 'POST',
        url: `/api/runners/${runnerId}/copilot-grant`,
        headers,
      });
      expect(flowRes.statusCode).toBe(200);
      const flowBody = flowRes.json() as { flowId: string; browserInstructions: { userCode: string } };
      expect(flowBody.browserInstructions.userCode).toBe('RUNR-9999');

      const runnersAfterStart = await app.inject({
        method: 'GET',
        url: '/api/runners',
        headers: { cookie: headers.cookie },
      });
      expect(runnersAfterStart.statusCode).toBe(200);
      expect(runnersAfterStart.json().runners[0].activeCopilotFlow).toMatchObject({
        flowId: flowBody.flowId,
        browserInstructions: { userCode: 'RUNR-9999' },
      });

      const secondHeaders = {
        cookie: 'factory_session=second-session',
        origin: ORIGIN,
        'x-csrf-token': 'csrf-second',
      };
      const runnersSecondSession = await app.inject({
        method: 'GET',
        url: '/api/runners',
        headers: { cookie: secondHeaders.cookie },
      });
      expect(runnersSecondSession.statusCode).toBe(200);
      expect(runnersSecondSession.json().runners[0].activeCopilotFlow).toBeNull();

      const patchSecondSession = await app.inject({
        method: 'PATCH',
        url: `/api/runners/${runnerId}`,
        headers: secondHeaders,
        payload: { name: 'Workstation Renamed' },
      });
      expect(patchSecondSession.statusCode).toBe(200);
      expect(patchSecondSession.json().activeCopilotFlow).toBeNull();

      const patchOwnerSession = await app.inject({
        method: 'PATCH',
        url: `/api/runners/${runnerId}`,
        headers,
        payload: { name: 'Workstation' },
      });
      expect(patchOwnerSession.statusCode).toBe(200);
      expect(patchOwnerSession.json().activeCopilotFlow).toMatchObject({
        flowId: flowBody.flowId,
        browserInstructions: { userCode: 'RUNR-9999' },
      });

      const authFlowsRes = await app.inject({
        method: 'GET',
        url: '/api/authorization/flows',
        headers: { cookie: headers.cookie },
      });
      expect(authFlowsRes.statusCode).toBe(200);
      expect(authFlowsRes.json()).toEqual({ flow: null });

      fixture.db.prepare('UPDATE runner_copilot_flows SET next_poll = 0 WHERE id = ?').run(flowBody.flowId);
      await fixture.management.byoc!.pollCopilotFlows();

      const statusRes = await app.inject({
        method: 'GET',
        url: `/api/runners/${runnerId}/copilot-grant/${flowBody.flowId}`,
        headers: { cookie: headers.cookie },
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json()).toEqual({ state: 'ready' });

      const completeRes = await app.inject({
        method: 'POST',
        url: `/api/runners/${runnerId}/copilot-grant/${flowBody.flowId}/complete`,
        headers,
      });
      expect(completeRes.statusCode).toBe(200);
      expect(completeRes.json()).toMatchObject({
        id: runnerId,
        state: 'paired',
        copilotGrantState: 'active',
        activeCopilotFlow: null,
      });

      const activeGrantConflict = await app.inject({
        method: 'POST',
        url: `/api/runners/${runnerId}/copilot-grant`,
        headers,
      });
      expect(activeGrantConflict.statusCode).toBe(409);
      expect(activeGrantConflict.json().code).toBe('ACTION_UNAVAILABLE');

      const settingsOk = await app.inject({
        method: 'PATCH',
        url: '/api/settings/byoc',
        headers,
        payload: { version: 0, relayMode: 'none', accountSessionLimit: 5 },
      });
      expect(settingsOk.statusCode).toBe(200);
      expect(settingsOk.json()).toMatchObject({ version: 1, accountSessionLimit: 5 });

      const settingsStale = await app.inject({
        method: 'PATCH',
        url: '/api/settings/byoc',
        headers,
        payload: { version: 0, relayMode: 'none', accountSessionLimit: 6 },
      });
      expect(settingsStale.statusCode).toBe(409);
      expect(settingsStale.json().code).toBe('SETTINGS_CHANGED');
    } finally {
      await app.close();
      await fixture.management.close();
      fixture.db.close();
    }

    expect(fixture.children[0]!.commands.some((c) => c['type'] === 'shutdown')).toBe(true);
  });

  it('allows another session to replace an inaccessible Copilot approval and returns 409 CAPABILITY_UNAVAILABLE when ticket encoding fails', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          device_code: 'runner-dev-code-s1',
          user_code: 'SES1-1111',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          device_code: 'runner-dev-code-s2',
          user_code: 'SES2-2222',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        }),
      );

    const fixture = createRuntimeFixture({ fetcher });
    const app = await buildApp({
      db: fixture.db,
      management: fixture.management,
      portal: fixture.management.portal!,
      staticRoot: fixture.staticRoot,
      build: { revision: null, builtAt: null, runUrl: null },
    });
    const session1Headers = {
      cookie: 'factory_session=owner-session',
      origin: ORIGIN,
      'x-csrf-token': 'csrf-fixture',
    };
    const session2Headers = {
      cookie: 'factory_session=second-session',
      origin: ORIGIN,
      'x-csrf-token': 'csrf-second',
    };

    try {
      fixture.management.start();
      const child = fixture.children[0]!;

      child.emitStdout({
        type: 'ready',
        addr: { id: 'gw-unreachable', direct: [], relay: null },
        boundPort: 41235,
      });
      const badTicketRes = await app.inject({ method: 'POST', url: '/api/runners/pairings', headers: session1Headers });
      expect(badTicketRes.statusCode).toBe(409);
      expect(badTicketRes.json().code).toBe('CAPABILITY_UNAVAILABLE');

      child.emitStdout({
        type: 'ready',
        addr: { id: 'gw-reachable', direct: ['127.0.0.1:41235'], relay: null },
        boundPort: 41235,
      });
      const pairingRes = await app.inject({ method: 'POST', url: '/api/runners/pairings', headers: session1Headers });
      expect(pairingRes.statusCode).toBe(201);
      const { pairingId, ticket } = pairingRes.json() as { pairingId: string; ticket: string };
      const decoded = decodePairingTicket(ticket);

      child.emitStdout({ type: 'conn_opened', connId: 'c-1', remoteKey: 'runner-pub-key-s2', path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'c-1',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'pair.claim',
          params: {
            secret: decoded.secret,
            runnerName: 'Multi-Session Runner',
            platform: 'linux',
            arch: 'x64',
            version: '0.1.0',
            protocolVersions: [1],
          },
        }),
      });
      const statusRes = await app.inject({
        method: 'GET',
        url: `/api/runners/pairings/${pairingId}`,
        headers: { cookie: session1Headers.cookie },
      });
      const runnerId = statusRes.json().runnerId as string;

      const flow1Res = await app.inject({
        method: 'POST',
        url: `/api/runners/${runnerId}/copilot-grant`,
        headers: session1Headers,
      });
      expect(flow1Res.statusCode).toBe(200);
      const flow1Id = flow1Res.json().flowId as string;

      const sameSessionDup = await app.inject({
        method: 'POST',
        url: `/api/runners/${runnerId}/copilot-grant`,
        headers: session1Headers,
      });
      expect(sameSessionDup.statusCode).toBe(409);
      expect(sameSessionDup.json().code).toBe('AUTH_FLOW_ACTIVE');

      const flow2Res = await app.inject({
        method: 'POST',
        url: `/api/runners/${runnerId}/copilot-grant`,
        headers: session2Headers,
      });
      expect(flow2Res.statusCode).toBe(200);
      expect(flow2Res.json().browserInstructions.userCode).toBe('SES2-2222');

      const flow1Status = await app.inject({
        method: 'GET',
        url: `/api/runners/${runnerId}/copilot-grant/${flow1Id}`,
        headers: { cookie: session1Headers.cookie },
      });
      expect(flow1Status.statusCode).toBe(200);
      expect(flow1Status.json()).toEqual({ state: 'cancelled' });
    } finally {
      await app.close();
      await fixture.management.close();
      fixture.db.close();
    }
  });

  it('skips BYOC initialization and gateway spawn in cloudTrial mode', async () => {
    const fixture = createRuntimeFixture({
      trialTarget: { repoId: '63', ownerId: '42' },
    });
    try {
      expect(fixture.management.byoc).toBeUndefined();
      fixture.management.start();
      expect(fixture.gatewaySpawn).not.toHaveBeenCalled();
    } finally {
      await fixture.management.close();
      fixture.db.close();
    }
  });
});
