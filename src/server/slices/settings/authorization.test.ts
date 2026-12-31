import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { context, logs, metrics, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { openCredentialVault } from '../identity/credentials.js';
import type { createGitHubDeviceFlow } from '../identity/device-flow.js';
import { createRegistry } from '../identity/github-hosts.js';
import { RepositoryAuthorizationDenied } from '../identity/oauth.js';
import { migrate } from '../../core/persistence/migrations.js';
import { openMigratedFileTestDb, openV56TestDb } from '../../core/persistence/test-db.test-helper.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createAuthorizationService } from './authorization.js';
import { createSetupStore, sessionHash } from './setup.js';
import { startBackendTelemetry } from '../../core/telemetry/sdk.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(options: {
  copilotEnabled?: boolean;
  repositoryAllowed?: () => boolean;
  omitRepositoryAllowed?: boolean;
  requesterId?: string | null;
  existing?: { id: string; generation: number };
  open?: (path: string, vault: ReturnType<typeof openCredentialVault>) => ReturnType<typeof openV56TestDb>;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'factory-authz-'));
  const vault = openCredentialVault(join(root, 'credentials.sqlite'), Buffer.alloc(32, 3));
  const path = join(root, 'factory.sqlite');
  const db = options.open ? options.open(path, vault) : openMigratedFileTestDb(path);
  let now = 1_000_000;
  const clock = () => now;
  const setClock = (value: number) => { now = value; };
  const setup = createSetupStore(db, clock);
  const registry = createRegistry([
    { hostname: 'github.com', label: 'GitHub', deviceClientId: 'client-1', copilotEnabled: options.copilotEnabled ?? true },
  ]);
  const portalReg = registry.registration('github.com', 'portal');
  const repoReg = registry.registration('github.com', 'repository');
  const copilotReg = options.copilotEnabled === false ? undefined : registry.registration('github.com', 'copilot');

  const identity = {
    resolveRequester: vi.fn(() => options.requesterId === undefined ? { id: 'owner' } : options.requesterId ? { id: options.requesterId } : null),
    selectAuthorization: vi.fn((_provider: string, intent: { intent: string; repositoryUrl?: string }) => {
      if (intent.intent === 'connect' || intent.intent === 'reconnect') {
        return {
          registration: repoReg,
          pending: { intent, connection: options.existing ?? null, target: { host: 'github.com', scope: 'org', project: null, name: 'repo' } },
        };
      }
      if (intent.intent === 'link_copilot' || intent.intent === 'reconnect_copilot') {
        return {
          registration: copilotReg ?? portalReg,
          pending: { purpose: 'copilot' as const, intent: 'link_copilot' as const, target: null },
        };
      }
      return {
        registration: portalReg,
        pending: { purpose: 'portal' as const, intent: 'sign_in' as const, target: null },
      };
    }),
    persistAuthorization: vi.fn((_sessionId, _pending, _reg, _proof, beforeCommit?: () => void) => {
      beforeCommit?.();
      return { sessionId: 'rotated-session' };
    }),
    isRequesterSession: vi.fn(() => true),
    connectionGeneration: vi.fn((id: string, requester: { id: string }) =>
      id === options.existing?.id && requester.id === 'owner' ? options.existing.generation : undefined),
    recordRepositoryDenial: vi.fn(),
  };

  const device: ReturnType<typeof createGitHubDeviceFlow> = {
    start: vi.fn(async () => ({
      deviceCode: 'device-code',
      userCode: 'ABCD-1234',
      expiresAt: now + 900_000,
      intervalMs: 5_000,
    })),
    poll: vi.fn(async () => ({
      kind: 'authorized' as const,
      tokens: { accessToken: 'ghu_test', refreshToken: null, expiresAt: null },
    })),
  };

  const transport = {
    verifyIdentity: vi.fn(async () => ({
      subject: '42',
      displayName: 'Owner',
      avatarUrl: null,
      tokens: { accessToken: 'ghu_test', refreshToken: null, expiresAt: null },
      repository: null,
    })),
  };

  const service = createAuthorizationService({
    db, vault, setup, registry,
    identity: identity as unknown as Parameters<typeof createAuthorizationService>[0]['identity'],
    device,
    transport: transport as unknown as Parameters<typeof createAuthorizationService>[0]['transport'],
    clock,
    ...(options.omitRepositoryAllowed ? {} : { repositoryAllowed: options.repositoryAllowed ?? (() => true) }),
    ...(options.copilotEnabled !== undefined ? { copilotEnabled: options.copilotEnabled } : {}),
  });

  cleanups.push(() => {
    vault.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Pair a default session so start() can run even before owner is claimed.
  const pair = (sessionId: string) => {
    db.prepare('INSERT OR REPLACE INTO portal_sessions (session_hash,csrf_token,expires_at) VALUES (?,?,?)')
      .run(sessionHash(sessionId), 'fixture-csrf', now + 900_000);
    const { code } = setup.issueCode();
    setup.pair(sessionId, code);
  };

  return { db, vault, setup, registry, identity, device, transport, service, clock, setClock, pair };
}

it('records a redacted correlated warning for authorization polling failure without marking the active span ERROR', async () => {
  const logRecords = new InMemoryLogRecordExporter();
  const spans = new InMemorySpanExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logRecords })],
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    instrumentations: [],
  });
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const f = fixture();
    f.pair('s1');
    const flow = await f.service.start('s1', { intent: 'sign_in', hostId: 'github.com' });
    f.device.poll = vi.fn(async () => { throw Object.assign(new Error('prompt-canary token-canary'), {
      cookie: 'cookie-canary', authorization: 'authorization-canary',
    }); });
    f.db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(flow.flowId);
    let pollSpanId = '';
    await trace.getTracer('test').startActiveSpan('auth.device_flow', async (activeSpan) => {
      pollSpanId = activeSpan.spanContext().spanId;
      try {
        await f.service.pollNext();
      } finally {
        activeSpan.end();
      }
    });
    expect(f.service.status('s1', flow.flowId)).toEqual({ state: 'failed' });
    const span = spans.getFinishedSpans().find((s) => s.spanContext().spanId === pollSpanId);
    const log = logRecords.getFinishedLogRecords().find((r) => r.body === 'AUTHORIZATION_POLL_FAILED');
    expect(span?.status.code).not.toBe(SpanStatusCode.ERROR);
    expect(log?.severityText).toBe('WARN');
    expect(log?.attributes['reason.code']).toBe('AUTHORIZATION_POLL_FAILED');
    expect(log?.attributes['flow.id']).toBe(flow.flowId);
    expect(log?.attributes['code']).toBe('UNEXPECTED');
    expect(log?.attributes['trace_id']).toBe(span?.spanContext().traceId);
    expect(log?.attributes['span_id']).toBe(span?.spanContext().spanId);
    const exported = JSON.stringify([output.mock.calls, log, span]);
    for (const canary of ['prompt-canary', 'token-canary', 'cookie-canary', 'authorization-canary']) {
      expect(exported).not.toContain(canary);
    }
  } finally {
    output.mockRestore();
    await telemetry.shutdown();
  }
});

it('finishes a sign-in that was started before the upgrade', async () => {
  const intent = { purpose: 'repository', intent: 'connect', target: { host: 'github.com', scope: 'org', project: null, name: 'repo' } };
  const { binding } = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'client-1', copilotEnabled: true }])
    .registration('github.com', 'repository');
  const f = fixture({
    open: (path, vault) => {
      const db = openV56TestDb(path);
      const ref = vault.put('management-flow:old-flow', { deviceCode: 'old-device-code', userCode: 'WXYZ-9876' });
      db.prepare("UPDATE management_flows SET id='old-flow',session_hash=?,context=?,credential_ref=?,expires_at=?,next_poll=?")
        .run(sessionHash('s1'), JSON.stringify({ host: 'github.com', binding, intent, purpose: 'repository', requesterId: 'owner' }), ref, 1_900_000, 1_000_000);
      migrate(db);
      return db;
    },
  });
  expect(f.service.active('s1')).toMatchObject({
    flowId: 'old-flow', target: { purpose: 'repository', repository: 'org/repo' }, browserInstructions: { userCode: 'WXYZ-9876' },
  });
  await f.service.pollNext();
  expect(f.device.poll).toHaveBeenCalledWith('client-1', 'old-device-code');
  expect(f.transport.verifyIdentity).toHaveBeenCalledWith(expect.objectContaining({ binding }), expect.anything(), intent.target);
  expect(f.service.status('s1', 'old-flow')).toEqual({ state: 'ready' });
  expect(f.service.complete('s1', 'old-flow')).toEqual({ sessionId: 'rotated-session' });
  expect(f.identity.persistAuthorization.mock.calls[0]!.slice(0, 2)).toEqual(['s1', intent]);
  expect(f.service.status('s1', 'old-flow')).toEqual({ state: 'complete' });
});

it('keeps the original URL approval binding and withholds superseded instructions and completion', async () => {
  const existing = { id: 'existing', generation: 3 };
  const f = fixture({ existing });
  f.pair('s1');
  const flow = await f.service.start('s1', { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' });
  const target = { purpose: 'repository', repository: 'org/repo', existing };
  expect(flow.target).toEqual(target);
  expect(f.service.active('s1')).toEqual(flow);
  f.setClock(f.clock() + 5_000);
  await f.service.pollNext();
  expect(f.service.status('s1', flow.flowId)).toEqual({ state: 'ready' });
  f.identity.connectionGeneration.mockReturnValue(4);
  expect(f.service.active('s1')).toMatchObject({ target, browserInstructions: null });
  expect(f.service.status('s1', flow.flowId)).toEqual({ state: 'failed' });
  expect(() => f.service.complete('s1', flow.flowId)).toThrow('AUTH_FLOW_NOT_READY');
  expect(f.identity.persistAuthorization).not.toHaveBeenCalled();
  f.service.cancel('s1', flow.flowId);
  expect(f.service.active('s1')).toBeNull();
});

it('withholds a URL approval code when the connection changes during device start', async () => {
  const f = fixture({ existing: { id: 'existing', generation: 1 } });
  f.pair('s1');
  const starting = f.service.start('s1', { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' });
  f.identity.connectionGeneration.mockReturnValue(2);
  expect((await starting).browserInstructions).toBeNull();
});

it('uses default repositoryAllowed and blocks disabled copilot or non-device registrations', async () => {
  const f = fixture({ omitRepositoryAllowed: true, copilotEnabled: false });
  f.pair('s1');

  // Default repositoryAllowed allows repository flow start
  const repoFlow = await f.service.start('s1', { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' });
  expect(repoFlow.browserInstructions?.userCode).toBe('ABCD-1234');
  f.identity.isRequesterSession.mockReturnValueOnce(false);
  expect(f.service.active('s1')).toBeNull();
  f.service.cancel('s1', repoFlow.flowId);

  // Disabled copilot fails with CAPABILITY_UNAVAILABLE
  await expect(f.service.start('s1', { intent: 'link_copilot', hostId: 'github.com' }))
    .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

  // Non-device or non-github.com registration fails with CAPABILITY_UNAVAILABLE
  f.identity.selectAuthorization.mockReturnValueOnce({
    registration: { ...f.registry.registration('github.com', 'portal'), flow: 'oauth' } as never,
    pending: { purpose: 'portal', intent: 'sign_in', target: null },
  });
  await expect(f.service.start('s1', { intent: 'sign_in', hostId: 'github.com' }))
    .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

  f.identity.selectAuthorization.mockReturnValueOnce({
    registration: { ...f.registry.registration('github.com', 'portal'), hostId: 'tenant.ghe.com' } as never,
    pending: { purpose: 'portal', intent: 'sign_in', target: null },
  });
  await expect(f.service.start('s1', { intent: 'sign_in', hostId: 'github.com' }))
    .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
});

it('reports expired state via status and enforces anonymous admission rate limit per minute', async () => {
  const f = fixture({ requesterId: null });
  // Claim owner so unpaired anonymous sessions can start sign_in flows
  f.pair('owner-session');
  f.setup.claimOwner('owner-session', {
    provider: 'github', host: 'github.com', subject: '42',
    registrationId: f.registry.registration('github.com', 'portal').binding,
  });

  const started = await f.service.start('anon-0', { intent: 'sign_in', hostId: 'github.com' });
  expect(f.service.status('anon-0', started.flowId)).toEqual({ state: 'pending' });
  // Expire without sweeping -> stateOf returns 'expired'
  f.setClock(started.expiresAt);
  expect(f.service.status('anon-0', started.flowId)).toEqual({ state: 'expired' });
  f.service.cancel('anon-0', started.flowId);

  // Reset clock to a fresh minute window and exhaust the 12/min anonymous admission limit
  f.setClock(2_000_000);
  for (let i = 1; i <= 12; i++) {
    const flow = await f.service.start(`anon-${i}`, { intent: 'sign_in', hostId: 'github.com' });
    f.service.cancel(`anon-${i}`, flow.flowId);
  }
  await expect(f.service.start('anon-13', { intent: 'sign_in', hostId: 'github.com' }))
    .rejects.toMatchObject({ code: 'RATE_LIMITED' });
});

it('keeps first-run setup admission valid through the admitted device flow', async () => {
  const f = fixture({ requesterId: null });
  const session = f.setup.preSession();
  if (!session.sessionId) throw new Error('Expected an anonymous setup session');
  f.pair(session.sessionId);
  f.setClock(f.clock() + 540_000);

  const started = await f.service.start(session.sessionId, {
    intent: 'sign_in',
    hostId: 'github.com',
  });
  f.setClock(started.expiresAt - 1);
  expect(f.setup.preSession(session.sessionId).sessionId).toBeUndefined();
  await f.service.pollNext();

  f.service.complete(session.sessionId, started.flowId);
  expect(f.setup.status()).toEqual({ state: 'claimed' });
});

it('handles race conditions during start, active secret loss, and completion failures', async () => {
  const f = fixture();
  f.pair('s1');

  // Flow cancelled/expired while device.start is awaiting -> result.changes !== 1 -> AUTH_FLOW_NOT_READY
  f.device.start = vi.fn(async () => {
    f.db.prepare("UPDATE management_flows SET state='cancelled'").run();
    return { deviceCode: 'd', userCode: 'U', expiresAt: f.clock() + 900_000, intervalMs: 5_000 };
  });
  await expect(f.service.start('s1', { intent: 'sign_in', hostId: 'github.com' }))
    .rejects.toMatchObject({ code: 'AUTH_FLOW_NOT_READY' });

  // Row deleted before device.start throws -> catch branch where row is missing
  f.device.start = vi.fn(async () => {
    f.db.prepare('DELETE FROM management_flows').run();
    throw new ApiFailure('PROVIDER_ERROR');
  });
  await expect(f.service.start('s1', { intent: 'sign_in', hostId: 'github.com' }))
    .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

  // Normal start then delete vault secret -> active() returns null
  f.device.start = vi.fn(async () => ({
    deviceCode: 'd2', userCode: 'CODE-2', expiresAt: f.clock() + 900_000, intervalMs: 5_000,
  }));
  const flow = await f.service.start('s1', { intent: 'sign_in', hostId: 'github.com' });
  const ref = (f.db.prepare('SELECT credential_ref FROM management_flows WHERE id=?').get(flow.flowId) as { credential_ref: string }).credential_ref;
  f.vault.delete(ref);
  expect(f.service.active('s1')).toBeNull();
  f.service.cancel('s1', flow.flowId);
});

it('guards complete() against disabled repository capability, missing vault proof, and stale flow updates', async () => {
  let repoAllowed = true;
  const f = fixture({ repositoryAllowed: () => repoAllowed });
  f.pair('s1');

  const flow = await f.service.start('s1', { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' });
  f.db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(flow.flowId);
  await f.service.pollNext();
  expect(f.service.status('s1', flow.flowId)).toEqual({ state: 'ready' });

  // Repository disabled before complete()
  repoAllowed = false;
  expect(() => f.service.complete('s1', flow.flowId)).toThrow('CAPABILITY_UNAVAILABLE');
  repoAllowed = true;

  // Missing proof in vault -> AUTH_FLOW_NOT_READY
  const ref = (f.db.prepare('SELECT credential_ref FROM management_flows WHERE id=?').get(flow.flowId) as { credential_ref: string }).credential_ref;
  f.vault.delete(ref);
  expect(() => f.service.complete('s1', flow.flowId)).toThrow('AUTH_FLOW_NOT_READY');
  f.service.cancel('s1', flow.flowId);

  // Re-insert flow & proof, then expire inside persistAuthorization before callback runs -> matched.changes === 0
  const flow2 = await f.service.start('s1', { intent: 'sign_in', hostId: 'github.com' });
  f.db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(flow2.flowId);
  await f.service.pollNext();
  f.identity.persistAuthorization.mockImplementationOnce((_s, _p, _r, _pr, beforeCommit?: () => void) => {
    f.db.prepare("UPDATE management_flows SET state='cancelled' WHERE id=?").run(flow2.flowId);
    beforeCommit?.();
    return { sessionId: 'rotated-session' };
  });
  expect(() => f.service.complete('s1', flow2.flowId)).toThrow('AUTH_FLOW_NOT_READY');
});

it('handles pollNext edge cases: disabled repository, missing vault secret, checkpoint race, and unexpected error', async () => {
  let repoAllowed = true;
  const f = fixture({ repositoryAllowed: () => repoAllowed });
  f.pair('s1');

  // 1. Repository disallowed before pollNext -> marks failed
  const flow1 = await f.service.start('s1', { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' });
  repoAllowed = false;
  f.db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(flow1.flowId);
  await f.service.pollNext();
  expect(f.service.status('s1', flow1.flowId)).toEqual({ state: 'failed' });
  repoAllowed = true;

  // 2. Missing vault secret before pollNext -> marks failed
  const flow2 = await f.service.start('s1', { intent: 'sign_in', hostId: 'github.com' });
  const ref2 = (f.db.prepare('SELECT credential_ref FROM management_flows WHERE id=?').get(flow2.flowId) as { credential_ref: string }).credential_ref;
  f.vault.delete(ref2);
  f.db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(flow2.flowId);
  await f.service.pollNext();
  expect(f.service.status('s1', flow2.flowId)).toEqual({ state: 'failed' });

  // 3. Flow cancelled while device.poll is resolving -> checkpointed.changes === 0
  const flow3 = await f.service.start('s1', { intent: 'sign_in', hostId: 'github.com' });
  f.device.poll = vi.fn(async () => {
    f.db.prepare("UPDATE management_flows SET state='cancelled' WHERE id=?").run(flow3.flowId);
    return { kind: 'authorized' as const, tokens: { accessToken: 'ghu_test', refreshToken: null, expiresAt: null } };
  });
  f.db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(flow3.flowId);
  await f.service.pollNext();
  expect(f.service.status('s1', flow3.flowId)).toEqual({ state: 'cancelled' });

  // 4. Unexpected non-ApiFailure error during poll -> logs UNEXPECTED and fails flow
  const warnExporter = new InMemoryLogRecordExporter();
  logs.disable();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: warnExporter })] }));
  try {
    const flow4 = await f.service.start('s1', { intent: 'sign_in', hostId: 'github.com' });
    f.device.poll = vi.fn(async () => { throw new Error('network reset'); });
    f.db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(flow4.flowId);
    await f.service.pollNext();
    expect(f.service.status('s1', flow4.flowId)).toEqual({ state: 'failed' });
    expect(warnExporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'WARN',
      body: 'AUTHORIZATION_POLL_FAILED',
      attributes: expect.objectContaining({ 'reason.code': 'AUTHORIZATION_POLL_FAILED' }),
    }));
  } finally {
    logs.disable();
  }

  // 5. RepositoryAuthorizationDenied records denial when session still matches
  const flow5 = await f.service.start('s1', { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' });
  f.device.poll = vi.fn(async () => ({
    kind: 'authorized' as const,
    tokens: { accessToken: 'ghu_test', refreshToken: null, expiresAt: null },
  }));
  f.transport.verifyIdentity.mockRejectedValueOnce(new RepositoryAuthorizationDenied('42'));
  const warn2 = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    f.db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(flow5.flowId);
    await f.service.pollNext();
    expect(f.identity.recordRepositoryDenial).toHaveBeenCalledTimes(1);
    expect(f.service.status('s1', flow5.flowId)).toEqual({ state: 'failed' });
  } finally {
    warn2.mockRestore();
  }
});
