import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionGuards } from '../../core/http/guards.js';
import { problemHandler } from '../../core/http/problems.js';
import { openMigratedFileTestDb } from '../../core/persistence/test-db.test-helper.js';
import { sha256Hex } from '../../core/security/digest.js';
import { openCredentialVault } from '../identity/credentials.js';
import { createGitHubDeviceFlow } from '../identity/device-flow.js';
import { createRegistry } from '../identity/github-hosts.js';
import { createIdentity, createIdentitySessionPort } from '../identity/module.js';
import { createOAuthTransport } from '../identity/oauth.js';
import { createAuthorizationService } from './authorization.js';
import { createOwnerAssertion } from './owner.js';
import { registerSettingsRoutes } from './routes.js';
import { createManagementSettings } from './settings.js';
import { createSetupStore } from './setup.js';

const ORIGIN = 'https://factory.example';
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()!;
    await cleanup();
  }
});

async function createSettingsHarness(options: {
  configured?: boolean;
  nativeSetup?: true;
  cookieMaxAge?: number;
  fetcher?: typeof fetch;
  onVisualEvidenceDisabled?: (at: number) => void;
  syncConnection?: (requester: { id: string }, connectionId: string) => void;
  initializeArtifactBranch?: (requester: { id: string }, connectionId: string) => void;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'factory-settings-routes-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  const vault = openCredentialVault(join(root, 'credentials.sqlite'), Buffer.alloc(32, 7));

  const configured = options.configured ?? true;
  const githubClientId = configured ? 'factory-client' : undefined;
  const registry = createRegistry(
    githubClientId
      ? [{ hostname: 'github.com', label: 'GitHub', deviceClientId: githubClientId, copilotEnabled: true }]
      : [],
  );
  const fetcher = options.fetcher ?? vi.fn<typeof fetch>();
  const transport = createOAuthTransport(fetcher);
  const identity = configured
    ? createIdentity({
        db,
        vault,
        origin: ORIGIN,
        registry,
        redeem: transport.redeem,
        refresh: transport.refresh,
        fetchProfileLogin: transport.fetchProfileLogin,
        verifyIdentity: transport.verifyIdentity,
      })
    : undefined;
  const device = createGitHubDeviceFlow(fetcher);
  const setup = createSetupStore(db);
  const settings = githubClientId
    ? createManagementSettings(db, githubClientId, true, {
        onVisualEvidenceDisabled: options.onVisualEvidenceDisabled,
      })
    : undefined;
  const authorization = settings && createAuthorizationService({
    db,
    vault,
    setup,
    registry,
    identity: identity!,
    device,
    transport,
    repositoryAllowed: settings.repositoryAllowed,
    copilotEnabled: true,
  });

  const app = Fastify({
    logger: false,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    frameworkErrors: problemHandler,
  });

  registerSettingsRoutes(app, {
    origin: ORIGIN,
    cookieMaxAge: options.cookieMaxAge,
    setup,
    authorization,
    settings,
    identity,
    guards: createSessionGuards({
      origin: ORIGIN,
      cookieMaxAge: options.cookieMaxAge,
      resolveRequester: (sid) => identity?.resolveRequester(sid) ?? null,
      verifyCsrf: (sid, csrf) => identity?.verifyCsrf(sid, csrf) ?? false,
    }),
    disconnectRepository: identity?.disconnectRepository,
    syncConnection: options.syncConnection,
    initializeArtifactBranch: options.initializeArtifactBranch,
    nativeSetup: options.nativeSetup,
  });

  await app.ready();

  cleanups.push(async () => {
    await app.close();
    vault.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  return { app, db, vault, registry, identity, setup, authorization };
}

describe('registerSettingsRoutes', () => {
  it('mounts only /api/setup/status and /api/setup/pair when unconfigured and enforces CSRF on pairing', async () => {
    const { app, setup } = await createSettingsHarness({ configured: false });

    const status = await app.inject('/api/setup/status');
    expect(status.statusCode).toBe(200);
    expect(status.headers['cache-control']).toBe('no-store');
    expect(status.json()).toEqual({
      state: 'unclaimed',
      pairingAvailable: true,
      paired: false,
      signInAvailable: false,
    });
    expect((await app.inject({ method: 'HEAD', url: '/api/setup/status' })).statusCode).toBe(404);
    expect((await app.inject('/api/authorization/flows')).statusCode).toBe(404);
    expect((await app.inject('/api/settings/instance')).statusCode).toBe(404);

    const pre = setup.preSession();
    const cookie = `factory_session=${pre.sessionId}`;
    const { code } = setup.issueCode();

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/setup/pair',
          headers: { origin: ORIGIN, 'x-csrf-token': pre.csrfToken },
          payload: { code },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/setup/pair',
          headers: { cookie, origin: 'https://evil.example', 'x-csrf-token': pre.csrfToken },
          payload: { code },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/setup/pair',
          headers: { cookie, origin: ORIGIN, 'x-csrf-token': 'wrong' },
          payload: { code },
        })
      ).statusCode,
    ).toBe(403);

    const paired = await app.inject({
      method: 'POST',
      url: '/api/setup/pair',
      headers: { cookie, origin: ORIGIN, 'x-csrf-token': pre.csrfToken },
      payload: { code },
    });
    expect(paired.statusCode).toBe(204);

    const afterPair = await app.inject({ url: '/api/setup/status', headers: { cookie } });
    expect(afterPair.json()).toEqual({
      state: 'unclaimed',
      pairingAvailable: true,
      paired: true,
      signInAvailable: false,
    });
  });

  it('supports nativeSetup claim bootstrap, device flows, instance settings, and repository disconnect', async () => {
    const syncConnection = vi.fn();
    const initializeArtifactBranch = vi.fn();
    const onVisualEvidenceDisabled = vi.fn();
    const wire = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          device_code: 'dev-1',
          user_code: 'ABCD-1234',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'ghu_owner',
          refresh_token: 'ghr_owner',
          token_type: 'bearer',
          expires_in: 3600,
        }),
      )
      .mockResolvedValueOnce(Response.json({ id: 42, login: 'owner' }))
      .mockResolvedValueOnce(
        Response.json({
          device_code: 'dev-2',
          user_code: 'EFGH-5678',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'ghu_repo',
          refresh_token: 'ghr_repo',
          token_type: 'bearer',
          expires_in: 3600,
        }),
      )
      .mockResolvedValueOnce(Response.json({ id: 42, login: 'owner' }))
      .mockResolvedValueOnce(Response.json({ id: 99, name: 'repo', owner: { id: 12, login: 'org' } }))
      .mockResolvedValueOnce(
        Response.json({
          installations: [{ id: 11, account: { id: 12 }, permissions: { issues: 'read', pull_requests: 'read' } }],
        }),
      )
      .mockResolvedValueOnce(Response.json({ repositories: [{ id: 99 }] }));

    const { app, authorization, db, identity } = await createSettingsHarness({
      nativeSetup: true,
      cookieMaxAge: 34_560_000,
      fetcher: wire,
      syncConnection,
      initializeArtifactBranch,
      onVisualEvidenceDisabled,
    });

    // Anonymous active-flow read without cookie returns { flow: null }
    expect((await app.inject('/api/authorization/flows')).json()).toEqual({ flow: null });

    // nativeSetup issues pre-session cookie and claim on /api/setup/status, and reuses existing cookie on repeat call
    const nativeStatus = await app.inject('/api/setup/status');
    expect(nativeStatus.json()).toMatchObject({ state: 'unclaimed', paired: true, signInAvailable: true });
    expect(nativeStatus.headers['set-cookie']).toContain('; Max-Age=34560000; ');
    const preCookie = String(nativeStatus.headers['set-cookie']).split(';')[0]!;
    const repeatNativeStatus = await app.inject({ url: '/api/setup/status', headers: { cookie: preCookie } });
    expect(repeatNativeStatus.headers['set-cookie']).toBeUndefined();
    expect(repeatNativeStatus.json()).toMatchObject({ state: 'unclaimed', paired: true });
    const preSid = preCookie.split('=')[1]!;
    const preCsrf = identity!.csrf(preSid).csrfToken;
    const preHeaders = { cookie: preCookie, origin: ORIGIN, 'x-csrf-token': preCsrf };

    // Expire claim and verify POST /api/authorization/flows re-grants native claim for sign_in
    db.prepare('UPDATE management_claims SET expires_at=0').run();
    const startLogin = await app.inject({
      method: 'POST',
      url: '/api/authorization/flows',
      headers: preHeaders,
      payload: { intent: 'sign_in', hostId: 'github.com' },
    });
    expect(startLogin.statusCode).toBe(200);
    const loginFlowId = startLogin.json().flowId as string;

    expect((await app.inject({ url: '/api/authorization/flows', headers: { cookie: preCookie } })).json()).toMatchObject({
      flow: { flowId: loginFlowId, target: { purpose: 'portal' }, browserInstructions: { userCode: 'ABCD-1234' } },
    });
    expect((await app.inject({ url: `/api/authorization/flows/${loginFlowId}`, headers: { cookie: preCookie } })).json()).toEqual({
      state: 'pending',
    });

    db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(loginFlowId);
    await authorization!.pollNext();
    expect((await app.inject({ url: `/api/authorization/flows/${loginFlowId}`, headers: { cookie: preCookie } })).json()).toEqual({
      state: 'ready',
    });

    const completeLogin = await app.inject({
      method: 'POST',
      url: `/api/authorization/flows/${loginFlowId}/complete`,
      headers: preHeaders,
    });
    expect(completeLogin.statusCode).toBe(204);
    expect(completeLogin.headers['set-cookie']).toContain('; Max-Age=34560000; ');
    const ownerCookie = String(completeLogin.headers['set-cookie']).split(';')[0]!;
    const ownerSid = ownerCookie.split('=')[1]!;
    const ownerRequester = identity!.resolveRequester(ownerSid)!;
    expect(() => createOwnerAssertion(db)(ownerRequester)).not.toThrow();
    expect(() => createOwnerAssertion(db)({ id: 'intruder' })).toThrow('ACCESS_DENIED');
    const ownerCsrf = identity!.csrf(ownerSid).csrfToken;
    const ownerHeaders = { cookie: ownerCookie, origin: ORIGIN, 'x-csrf-token': ownerCsrf };

    // Read & update /api/settings/instance
    const initialSettings = await app.inject({ url: '/api/settings/instance', headers: { cookie: ownerCookie } });
    expect(initialSettings.statusCode).toBe(200);
    expect(initialSettings.json()).toMatchObject({
      version: 0,
      repositoryEnabled: true,
      githubClientId: 'factory-client',
      copilotEnabled: true,
      teamRuns: 'all',
      visualEvidenceEnabled: false,
    });

    const updatedSettings = await app.inject({
      method: 'PUT',
      url: '/api/settings/instance',
      headers: ownerHeaders,
      payload: {
        version: 0,
        repositoryEnabled: true,
        teamRuns: 'factory_managed',
        visualEvidenceEnabled: false,
        deviceLabel: 'Studio-Host',
      },
    });
    expect(updatedSettings.statusCode).toBe(200);
    expect(updatedSettings.json()).toMatchObject({
      version: 1,
      teamRuns: 'factory_managed',
      deviceLabel: 'Studio-Host',
    });
    expect(onVisualEvidenceDisabled).toHaveBeenCalledOnce();

    // Connect repository flow -> invokes syncConnection & initializeArtifactBranch, then disconnect
    const startRepo = await app.inject({
      method: 'POST',
      url: '/api/authorization/flows',
      headers: ownerHeaders,
      payload: { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' },
    });
    const repoFlowId = startRepo.json().flowId as string;
    expect(startRepo.json().target).toEqual({ purpose: 'repository', repository: 'org/repo' });
    db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(repoFlowId);
    await authorization!.pollNext();

    const completeRepo = await app.inject({
      method: 'POST',
      url: `/api/authorization/flows/${repoFlowId}/complete`,
      headers: ownerHeaders,
    });
    expect(syncConnection).toHaveBeenCalledOnce();
    expect(initializeArtifactBranch).toHaveBeenCalledOnce();
    const connectionId = syncConnection.mock.calls[0]![1] as string;
    expect(completeRepo.statusCode).toBe(200);
    expect(completeRepo.json()).toEqual({ connectionId });

    // Start & cancel a reconnect flow
    wire.mockResolvedValueOnce(
      Response.json({
        device_code: 'dev-3',
        user_code: 'IJKL-9012',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      }),
    );
    const reconnectFlow = await app.inject({
      method: 'POST',
      url: '/api/authorization/flows',
      headers: ownerHeaders,
      payload: { intent: 'reconnect', connectionId },
    });
    const reconnectFlowId = reconnectFlow.json().flowId as string;
    const resumed = await app.inject({ url: '/api/authorization/flows', headers: { cookie: ownerCookie } });
    expect(resumed.json().flow.target).toEqual({ purpose: 'repository', repository: 'org/repo', reconnect: { id: connectionId, generation: 1 } });
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/authorization/flows/${reconnectFlowId}`,
          headers: ownerHeaders,
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (await app.inject({ url: `/api/authorization/flows/${reconnectFlowId}`, headers: { cookie: ownerCookie } })).json(),
    ).toEqual({ state: 'cancelled' });

    wire.mockResolvedValueOnce(Response.json({
      device_code: 'dev-4', user_code: 'MNOP-3456', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5,
    }));
    const reuse = await app.inject({
      method: 'POST', url: '/api/authorization/flows', headers: ownerHeaders,
      payload: { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' },
    });
    const target = { purpose: 'repository', repository: 'org/repo', existing: { id: connectionId, generation: 1 } };
    expect(reuse.json().target).toEqual(target);

    // Disconnect repository authorization
    const disconnect = await app.inject({
      method: 'DELETE',
      url: `/api/connections/${connectionId}/authorization`,
      headers: ownerHeaders,
    });
    expect(disconnect.statusCode).toBe(204);
    expect(identity!.connections({ id: syncConnection.mock.calls[0]![0].id }).items[0]?.state).toBe('needs_auth');
    const stale = await app.inject({ url: '/api/authorization/flows', headers: { cookie: ownerCookie } });
    expect(stale.json().flow).toMatchObject({ target, browserInstructions: null });
  });

  it('rolls back portal_sessions mutations atomically when a shared setup transaction fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-settings-tx-'));
    const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
    cleanups.push(() => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    const now = 10_000;
    const sessionPort = createIdentitySessionPort(db, () => now);
    const setup = createSetupStore(db, () => now, sessionPort);
    const pre = setup.preSession();
    expect(pre.sessionId).toBeDefined();
    setup.grantNativeClaim(pre.sessionId!);

    const originalExpires = (
      db
        .prepare<[string], { expires_at: number }>('SELECT expires_at FROM portal_sessions WHERE session_hash=?')
        .get(sha256Hex(pre.sessionId!))
    )!.expires_at;

    // Force a failure inside a wrapping transaction after extendAnonymousSession updates portal_sessions
    expect(() =>
      db.transaction(() => {
        setup.extendClaim(pre.sessionId!, now + 1_500_000);
        throw new Error('simulated rollback');
      })(),
    ).toThrow('simulated rollback');

    const afterRollback = (
      db
        .prepare<[string], { expires_at: number }>('SELECT expires_at FROM portal_sessions WHERE session_hash=?')
        .get(sha256Hex(pre.sessionId!))
    )!.expires_at;
    expect(afterRollback).toBe(originalExpires);
  });
});
