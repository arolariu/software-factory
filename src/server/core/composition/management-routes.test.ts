import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { UPDATE_MANIFEST_URL } from '../../../shared/slices/updates/constants.js';
import { CHECK_INTERVAL_MS, FIRST_CHECK_DELAY_MS } from '../../slices/updates/constants.js';
import { buildApp } from '../app.js';
import { sha256Hex } from '../security/digest.js';
import { createRegistry } from '../../slices/identity/github-hosts.js';
import { issueOperatorCode } from '../../slices/settings/operator.js';
import { openMigratedFileTestDb } from '../persistence/test-db.test-helper.js';
import { openManagementRuntime, type ManagementOptions } from './management-runtime.js';

/** A reply to the update file the way `fetch` makes one: the final address is on it. */
function release(version: string): Response {
  const response = Response.json({ version, notes: 'ignored', platforms: {} });
  Object.defineProperty(response, 'url', { value: UPDATE_MANIFEST_URL });
  return response;
}

async function signedInOwner(options: Partial<ManagementOptions> = {}, fetcher?: typeof fetch, nativeSetup?: true) {
  const root = mkdtempSync(join(tmpdir(), 'factory-team-runs-http-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
  const origin = 'https://factory.example';
  const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
    .registration('github.com', 'portal').binding;
  db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
  db.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
  const management = openManagementRuntime(
    db, root, { publicOrigin: origin, githubClientId: 'factory-client', ...options }, fetcher,
  );
  db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('grant','owner','identity','github.com','portal',?,'vault-ref')`).run(binding);
  db.prepare("INSERT INTO portal_sessions VALUES (?,'csrf-fixture','owner','identity','github.com',?,?)")
    .run(sha256Hex('owner-session'), binding, Date.now() + 60_000);
  if (!management.portal) throw new Error('Missing management portal');
  const app = await buildApp({
    db, management: { ...management, nativeSetup }, portal: management.portal, staticRoot: root,
    build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
  });
  const headers = { cookie: 'factory_session=owner-session', origin, 'x-csrf-token': 'csrf-fixture' };
  return {
    management,
    read: () => app.inject({ url: '/api/settings/instance', headers }),
    save: (payload: object) => app.inject({ method: 'PUT', url: '/api/settings/instance', headers, payload }),
    get: (url: string) => app.inject({ url, headers }),
    post: (url: string, payload?: object) => app.inject({ method: 'POST', url, headers, ...(payload && { payload }) }),
    async close() {
      await app.close();
      await management.close();
      db.close();
      rmSync(root, { recursive: true });
    },
  };
}

it('hosts credential-free setup, accepts only a same-origin pre-session, and has no remote code issuer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-management-http-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
  const origin = 'https://factory.example';
  const management = openManagementRuntime(db, root, { publicOrigin: origin });
  const app = await buildApp({
    db, management, staticRoot: root, build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
  });
  try {
    expect((await app.inject('/api/setup/status')).json()).toEqual({
      state: 'unclaimed', pairingAvailable: true, paired: false, signInAvailable: false,
    });
    expect((await app.inject({ method: 'POST', url: '/api/setup/code' })).statusCode).toBe(404);
    expect(() => issueOperatorCode(root, origin, false)).toThrow('interactive operator terminal');
    const { code } = issueOperatorCode(root, origin, true);
    const pre = await app.inject('/api/auth/csrf');
    const cookie = String(pre.headers['set-cookie']).split(';')[0] ?? '';
    const csrf = pre.json().csrfToken as string;
    expect((await app.inject({ url: '/api/auth/csrf', headers: { cookie } })).json().csrfToken).toBe(csrf);
    expect(() => issueOperatorCode(join(root, 'missing'), origin, true)).toThrow('Start the Factory instance');
    const pair = (headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/api/setup/pair', headers, payload: { code } });
    expect((await pair({ cookie, origin: 'https://other.example', 'x-csrf-token': csrf })).statusCode).toBe(403);
    expect((await pair({ cookie, origin, 'x-csrf-token': 'wrong' })).statusCode).toBe(403);
    expect((await pair({ origin, 'x-csrf-token': csrf })).statusCode).toBe(403);
    expect((await pair({ cookie, origin, 'x-csrf-token': csrf })).statusCode).toBe(204);
    expect((await pair({ cookie, origin, 'x-csrf-token': csrf })).json().code).toBe('SETUP_CODE_INVALID');
    expect((await app.inject({ url: '/setup', headers: { accept: 'text/html' } })).body).toContain('Fixture');
  } finally {
    await app.close();
    await management.close();
    db.close();
    rmSync(root, { recursive: true });
  }
});

it('refuses management takeover of a populated legacy database or an unsafe public origin', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-legacy-'));
  const db = openMigratedFileTestDb(join(root, 'legacy.sqlite'));
  try {
    db.exec("INSERT INTO users VALUES ('legacy')");
    expect(() => openManagementRuntime(db, root, { publicOrigin: 'https://factory.example' })).toThrow('populated legacy instance');
    expect(() => openManagementRuntime(db, root, { publicOrigin: 'http://factory.example' })).toThrow('canonical HTTPS');
  } finally {
    db.close();
    rmSync(root, { recursive: true });
  }
});

it('claims only via the initiating browser and authorizes repositories explicitly with the same GitHub App', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-device-http-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
  const origin = 'https://factory.example';
  const wire = vi.fn<typeof fetch>();
  const device = () => Response.json({
    device_code: 'private-device-fixture', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device',
    expires_in: 900, interval: 5,
  });
  const token = () => Response.json({
    access_token: 'ghu_fixture', refresh_token: 'fixture-refresh', token_type: 'bearer', expires_in: 3600,
  });
  const profile = () => Response.json({ id: 42, login: 'owner' });
  wire.mockResolvedValueOnce(device()).mockResolvedValueOnce(Response.json({ error: 'slow_down' }))
    .mockResolvedValueOnce(token()).mockResolvedValueOnce(new Response(null, { status: 429 })).mockResolvedValueOnce(profile())
    .mockResolvedValueOnce(device()).mockResolvedValueOnce(token()).mockResolvedValueOnce(profile())
    .mockResolvedValueOnce(Response.json({ id: 99, name: 'repo', owner: { id: 12, login: 'org' } }))
    .mockResolvedValueOnce(Response.json({ installations: [{
      id: 11, account: { id: 12 }, permissions: { issues: 'read', pull_requests: 'read' },
    }] }))
    .mockResolvedValueOnce(Response.json({ repositories: [{ id: 99 }] }));
  const inspectCopilot = vi.fn(async () => ({ models: [], quota: [], credits: null }));
  const management = openManagementRuntime(db, root, {
    publicOrigin: origin, githubClientId: 'factory-client', inspectCopilot,
  }, wire);
  const authorization = management.authorization;
  if (!authorization || !management.portal) throw new Error('Missing management service');
  const app = await buildApp({
    db, management, portal: management.portal, staticRoot: root, build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
  });
  const init = async () => {
    const response = await app.inject('/api/auth/csrf');
    return {
      cookie: String(response.headers['set-cookie']).split(';')[0] ?? '',
      origin, 'x-csrf-token': response.json().csrfToken as string,
    };
  };
  const signIn = { intent: 'sign_in', hostId: 'github.com' };
  const start = (headers: Record<string, string>, payload: object) =>
    app.inject({ method: 'POST', url: '/api/authorization/flows', headers, payload });
  const due = async (id: string) => {
    db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(id);
    await authorization.pollNext();
  };
  try {
    const headers = await init();
    const foreign = await init();
    expect((await start(headers, signIn)).statusCode).toBe(400);
    const code = management.setup.issueCode().code;
    expect((await app.inject({ method: 'POST', url: '/api/setup/pair', headers, payload: { code } })).statusCode).toBe(204);
    expect((await app.inject({ url: '/api/setup/status', headers })).json().paired).toBe(true);
    const response = await start(headers, signIn);
    expect(response.statusCode).toBe(200);
    expect((await start(headers, signIn)).json().code).toBe('AUTH_FLOW_ACTIVE');
    expect(response.body).not.toContain('private-device');
    const id = response.json().flowId as string;
    const path = `/api/authorization/flows/${id}`;
    const active = await app.inject({ url: '/api/authorization/flows', headers });
    expect(active.json().flow.browserInstructions.userCode).toBe('ABCD-EFGH');
    expect(active.body).not.toContain('private-device-fixture');
    expect((await app.inject({ url: '/api/authorization/flows', headers: foreign })).json()).toEqual({ flow: null });
    expect((await app.inject({ url: path, headers: foreign })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `${path}/complete`, headers })).statusCode).toBe(409);
    await authorization.pollNext();
    expect(wire).toHaveBeenCalledTimes(1);
    await due(id);
    expect(db.prepare('SELECT interval_ms FROM management_flows WHERE id=?').get(id)).toEqual({ interval_ms: 10000 });
    await due(id);
    expect((await app.inject({ url: path, headers })).json()).toEqual({ state: 'pending' });
    const checkpoint = wire.mock.calls.length;
    await due(id);
    expect(wire.mock.calls.slice(checkpoint).map(([url]) => url)).toEqual(['https://api.github.com/user']);
    expect((await app.inject({ url: path, headers })).json()).toEqual({ state: 'ready' });
    expect(management.setup.owner()).toBeUndefined();
    expect((await app.inject({ method: 'POST', url: `${path}/complete`, headers: foreign })).statusCode).toBe(404);
    const completion = await app.inject({ method: 'POST', url: `${path}/complete`, headers });
    expect(completion.statusCode).toBe(204);
    expect(completion.body).toBe('');
    expect(management.setup.owner()?.subject).toBe('42');
    expect((await app.inject({ method: 'POST', url: `${path}/complete`, headers })).statusCode).toBe(403);
    const cookie = String(completion.headers['set-cookie']).split(';')[0] ?? '';
    const csrf = (await app.inject({ url: '/api/auth/csrf', headers: { cookie } })).json().csrfToken as string;
    const signed = { cookie, origin, 'x-csrf-token': csrf };
    expect((await app.inject({ url: '/api/me', headers: signed })).statusCode).toBe(200);
    expect((await app.inject('/api/settings/instance')).statusCode).toBe(401);
    const update = (version: number, repositoryEnabled: boolean) => app.inject({
      method: 'PUT', url: '/api/settings/instance', headers: signed, payload: { version, repositoryEnabled },
    });
    const info = await app.inject({ url: '/api/settings/instance', headers: signed });
    expect(info.json()).toEqual({
      version: 0, repositoryEnabled: true, githubClientId: 'factory-client', copilotEnabled: true, teamRuns: 'all',
      visualEvidenceEnabled: false,
      factoryManagedMaxConcurrent: 2,
      instanceId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      deviceLabel: expect.stringMatching(/\S/),
    });
    expect(info.body).not.toContain('ghu_');
    expect((await app.inject({ url: '/api/connections', headers: signed })).json()).toEqual({ items: [] });
    expect((await update(0, false)).statusCode).toBe(200);
    expect((await update(0, true)).statusCode).toBe(409);
    expect((await start(signed, { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' })).statusCode).toBe(409);
    expect((await update(1, true)).statusCode).toBe(200);
    expect(() => management.settings?.read({ id: 'another-user' })).toThrow('ACCESS_DENIED');
    expect((await app.inject({ url: '/api/settings/instance', headers: foreign })).statusCode).toBe(401);
    const skills = await app.inject({ url: '/api/settings/skills', headers: signed });
    expect(skills.json().items.map((skill: { name: string }) => skill.name))
      .toEqual(['factory-implementer', 'factory-merger', 'factory-planner', 'factory-reviewer', 'factory-visual-evidence']);
    const createSkill = (headers: Record<string, string>) => app.inject({
      method: 'POST', url: '/api/settings/skills', headers,
      payload: { files: [{ path: 'SKILL.md', text: '---\nname: pdf-tools\ndescription: Work with PDFs.\n---\nBody' }] },
    });
    expect((await createSkill({ ...signed, origin: 'https://other.example' })).json().code).toBe('CSRF_INVALID');
    expect((await createSkill({ ...signed, 'x-csrf-token': 'wrong' })).json().code).toBe('CSRF_INVALID');
    expect((await createSkill(foreign)).json().code).toBe('AUTH_REQUIRED');
    expect((await createSkill(signed)).statusCode).toBe(201);
    const repo = await start(signed, { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' });
    const repoId = repo.json().flowId as string;
    await due(repoId);
    const completed = await app.inject({ method: 'POST', url: `/api/authorization/flows/${repoId}/complete`, headers: signed });
    expect(completed.statusCode).toBe(200);
    const deviceStarts = wire.mock.calls.filter(([url]) => url === 'https://github.com/login/device/code');
    expect(deviceStarts.map(([, request]) => String(request?.body))).toEqual([
      'client_id=factory-client&scope=offline_access',
      'client_id=factory-client&scope=offline_access',
    ]);
    expect(db.prepare('SELECT purpose FROM delegated_grants ORDER BY purpose').all()).toEqual([
      { purpose: 'portal' }, { purpose: 'repository' },
    ]);
    const connection = (await app.inject({ url: '/api/connections', headers: signed })).json().items[0];
    expect(completed.json()).toEqual({ connectionId: connection.id });
    expect(connection.repositoryUrl).toBe('https://github.com/org/repo');
    expect((await app.inject({ url: `/api/connections/${connection.id}/issues?state=open`, headers: signed })).statusCode).toBe(200);
    wire.mockResolvedValueOnce(device()).mockResolvedValueOnce(token()).mockResolvedValueOnce(profile());
    const linked = await start(signed, { intent: 'link_copilot', hostId: 'github.com' });
    expect(linked.statusCode).toBe(200);
    const linkedId = linked.json().flowId as string;
    expect((await app.inject({ url: '/api/authorization/flows', headers: signed })).json().flow.target).toEqual({ purpose: 'copilot' });
    await due(linkedId);
    expect((await app.inject({ method: 'POST', url: `/api/authorization/flows/${linkedId}/complete`, headers: signed })).statusCode).toBe(204);
    const account = (await app.inject({ url: '/api/copilot/accounts', headers: signed })).json().items[0];
    const catalogUrl = `/api/copilot/accounts/${account.id}/catalog`;
    expect((await app.inject({ method: 'POST', url: catalogUrl, headers: foreign })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: catalogUrl, headers: { ...signed, origin: 'https://unrelated.example' } })).statusCode).toBe(403);
    const providerAccount = db.prepare("SELECT id FROM delegated_grants WHERE purpose='repository'").get() as { id: string };
    expect((await app.inject({ method: 'POST', url: `/api/copilot/accounts/${providerAccount.id}/catalog`, headers: signed })).statusCode).toBe(404);
    expect(inspectCopilot).not.toHaveBeenCalled();
    const catalog = await app.inject({ method: 'POST', url: catalogUrl, headers: signed });
    expect(catalog.json()).toEqual({ models: [], quota: [], credits: null });
    expect(catalog.headers['cache-control']).toBe('no-store');
    expect(inspectCopilot).toHaveBeenCalledExactlyOnceWith('ghu_fixture');
    wire.mockResolvedValueOnce(device()).mockResolvedValueOnce(token()).mockResolvedValueOnce(profile());
    const secondPre = await init();
    const second = await start(secondPre, signIn);
    const secondId = second.json().flowId as string;
    await due(secondId);
    const secondLogin = await app.inject({ method: 'POST', url: `/api/authorization/flows/${secondId}/complete`, headers: secondPre });
    expect(secondLogin.statusCode).toBe(204);
    const secondCookie = String(secondLogin.headers['set-cookie']).split(';')[0] ?? '';
    const secondCsrf = (await app.inject({ url: '/api/auth/csrf', headers: { cookie: secondCookie } })).json().csrfToken as string;
    const secondSession = { cookie: secondCookie, origin, 'x-csrf-token': secondCsrf };
    wire.mockResolvedValueOnce(device()).mockResolvedValueOnce(token()).mockResolvedValueOnce(profile())
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const unrelated = await start(signed, { intent: 'connect', repositoryUrl: 'https://github.com/org/other' });
    const unrelatedId = unrelated.json().flowId as string;
    await due(unrelatedId);
    expect((await app.inject({ url: `/api/authorization/flows/${unrelatedId}`, headers: signed })).json().state).toBe('failed');
    expect((await app.inject({ url: `/api/connections/${connection.id}/issues?state=open`, headers: signed })).statusCode).toBe(200);
    for (const stop of ['cancel', 'expire', 'logout', 'cancel-success'] as const) {
      const headers = stop === 'logout' ? secondSession : signed;
      const started = Promise.withResolvers<void>();
      const provider = Promise.withResolvers<Response>();
      wire.mockResolvedValueOnce(device()).mockResolvedValueOnce(token()).mockResolvedValueOnce(profile())
        .mockImplementationOnce(() => { started.resolve(); return provider.promise; });
      const success = stop === 'cancel-success';
      if (success) {
        wire.mockResolvedValueOnce(Response.json({ installations: [{
          id: 11, account: { id: 12 }, permissions: { issues: 'read', pull_requests: 'read' },
        }] })).mockResolvedValueOnce(Response.json({ repositories: [{ id: 99 }] }));
      }
      const reconnect = await start(headers, { intent: 'reconnect', connectionId: connection.id });
      expect(reconnect.statusCode).toBe(200);
      const flowId = reconnect.json().flowId as string;
      const flowPath = `/api/authorization/flows/${flowId}`;
      const polling = due(flowId);
      await started.promise;
      try {
        if (stop === 'cancel' || success) {
          expect((await app.inject({ method: 'DELETE', url: flowPath, headers })).statusCode).toBe(204);
        } else if (stop === 'expire') {
          db.prepare('UPDATE management_flows SET expires_at=? WHERE id=?').run(Date.now() - 1, flowId);
        } else {
          expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers })).statusCode).toBe(204);
        }
      } finally {
        provider.resolve(success ? Response.json({ id: 99, name: 'repo', owner: { id: 12, login: 'org' } })
          : new Response(null, { status: 404 }));
        await polling;
      }
      if (stop === 'cancel' || success) expect((await app.inject({ url: flowPath, headers })).json().state).toBe('cancelled');
      expect((await app.inject({
        url: `/api/connections/${connection.id}/issues?state=open`, headers: signed,
      })).statusCode, stop).toBe(200);
    }
    wire.mockResolvedValueOnce(device()).mockResolvedValueOnce(token()).mockResolvedValueOnce(profile())
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const revoke = await start(signed, { intent: 'reconnect', connectionId: connection.id });
    await due(revoke.json().flowId);
    const deniedConnection = (await app.inject({ url: '/api/connections', headers: signed })).json().items[0];
    expect(deniedConnection).toMatchObject({ state: 'needs_auth', access: 'denied' });
    expect(deniedConnection.disconnected).toBeUndefined();
    expect((await app.inject({ url: `/api/connections/${connection.id}/issues?state=open`, headers: signed })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'DELETE', url: `/api/connections/${connection.id}/authorization`, headers: signed,
    })).statusCode).toBe(204);
    expect((await app.inject({ url: '/api/connections', headers: signed })).json().items[0]).toMatchObject({
      state: 'needs_auth', access: 'denied', disconnected: true,
    });
    expect((await app.inject({ url: `/api/connections/${connection.id}/issues?state=open`, headers: signed })).statusCode).toBe(403);
    wire.mockResolvedValueOnce(device()).mockResolvedValueOnce(Response.json({ error: 'authorization_pending' }));
    const reconnect = await start(signed, { intent: 'reconnect', connectionId: connection.id });
    const reconnectId = reconnect.json().flowId as string;
    await due(reconnectId);
    const reconnectPath = `/api/authorization/flows/${reconnectId}`;
    expect((await app.inject({ url: reconnectPath, headers: signed })).json().state).toBe('pending');
    expect((await app.inject({ method: 'DELETE', url: reconnectPath, headers: foreign })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: reconnectPath, headers: signed })).statusCode).toBe(204);
    expect((await app.inject({ url: reconnectPath, headers: signed })).json().state).toBe('cancelled');
    wire.mockResolvedValueOnce(device());
    const expired = await start(signed, { intent: 'reconnect', connectionId: connection.id });
    db.prepare('UPDATE management_flows SET expires_at=? WHERE id=?').run(Date.now() - 1, expired.json().flowId);
    const calls = wire.mock.calls.length;
    await authorization.pollNext();
    expect(wire.mock.calls).toHaveLength(calls);
    expect((await app.inject({ url: `/api/authorization/flows/${expired.json().flowId}`, headers: signed })).json().state).toBe('expired');
    wire.mockResolvedValueOnce(device()).mockResolvedValueOnce(Response.json({ error: 'access_denied' }));
    const denied = await start(signed, { intent: 'reconnect', connectionId: connection.id });
    await due(denied.json().flowId);
    expect((await app.inject({ url: `/api/authorization/flows/${denied.json().flowId}`, headers: signed })).json().state).toBe('failed');
    wire.mockResolvedValueOnce(device()).mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }));
    const limited = await start(signed, { intent: 'reconnect', connectionId: connection.id });
    const limitedId = limited.json().flowId as string;
    await due(limitedId);
    expect(db.prepare('SELECT interval_ms FROM management_flows WHERE id=?').get(limitedId)).toEqual({ interval_ms: 10_000 });
    await due(limitedId);
    expect((await app.inject({ url: `/api/authorization/flows/${limitedId}`, headers: signed })).json().state).toBe('failed');
    wire.mockResolvedValueOnce(device()).mockResolvedValueOnce(token()).mockResolvedValueOnce(Response.json({ id: 77, login: 'other' }));
    const afterClaim = await start(foreign, signIn);
    await due(afterClaim.json().flowId);
    expect((await app.inject({ method: 'POST', url: `/api/authorization/flows/${afterClaim.json().flowId}/complete`, headers: foreign }))
      .statusCode).toBe(403);
    expect(management.setup.owner()?.subject).toBe('42');
    for (let index = 0; index < 3; index++) {
      wire.mockResolvedValueOnce(device());
      expect((await start(await init(), signIn)).statusCode).toBe(200);
    }
    const beforeLimit = wire.mock.calls.length;
    expect((await start(await init(), signIn)).statusCode).toBe(429);
    expect(wire).toHaveBeenCalledTimes(beforeLimit);
    wire.mockResolvedValueOnce(new Response('', { status: 502 }))
      .mockResolvedValueOnce(device()).mockResolvedValueOnce(token()).mockResolvedValueOnce(profile());
    expect((await start(signed, signIn)).statusCode).toBe(502);
    const relogin = await start(signed, signIn);
    expect(relogin.statusCode).toBe(200);
    await due(relogin.json().flowId);
    expect((await app.inject({
      method: 'POST', url: `/api/authorization/flows/${relogin.json().flowId}/complete`, headers: signed,
    })).statusCode).toBe(204);
    expect(management.setup.owner()?.subject).toBe('42');
  } finally {
    await app.close();
    await management.close();
    db.close();
    rmSync(root, { recursive: true });
  }
});

it('polls a durable flow in its worker and does not poll after it stops', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-device-worker-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  const wire = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
    device_code: 'private-worker-fixture', user_code: 'ABCD-EFGH',
    verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5,
  })).mockResolvedValueOnce(Response.json({ error: 'expired_token' }));
  const management = openManagementRuntime(db, root, {
    publicOrigin: 'https://factory.example', githubClientId: 'factory-client',
  }, wire);
  const { sessionId } = management.setup.preSession();
  if (!sessionId || !management.authorization) throw new Error('Expected initial session');
  try {
    management.setup.pair(sessionId, management.setup.issueCode().code);
    const flow = await management.authorization.start(sessionId, { intent: 'sign_in', hostId: 'github.com' });
    db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(flow.flowId);
    management.start();
    await vi.waitFor(() => {
      expect(management.authorization?.status(sessionId, flow.flowId).state).toBe('expired');
    }, { timeout: 2500 });
    expect(wire).toHaveBeenCalledTimes(2);
  } finally {
    await management.close();
    db.close();
    rmSync(root, { recursive: true });
  }
});

it('registers the stores only in configured management mode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-management-stores-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
  const publicOrigin = 'https://factory.example';
  const releases = db.prepare('SELECT source_release FROM skill_versions UNION SELECT source_release FROM mcp_server_versions').pluck();
  // Starts the runtime and its app, asks for the skill list without a session, and stops them again.
  const listSkills = async (options: ManagementOptions) => {
    const management = openManagementRuntime(db, root, options);
    try {
      const app = await buildApp({
        db, management, ...(management.portal && { portal: management.portal }), staticRoot: root,
        build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
      });
      try {
        const response = await app.inject('/api/settings/skills');
        return { stores: management.stores, status: response.statusCode, code: response.json().code };
      } finally {
        await app.close();
      }
    } finally {
      await management.close();
    }
  };
  try {
    expect(await listSkills({ publicOrigin })).toEqual({ stores: undefined, status: 404, code: 'NOT_FOUND' });
    expect(db.prepare('SELECT count(*) FROM skills').pluck().get()).toBe(0);
    expect(await listSkills({ publicOrigin, githubClientId: 'factory-client' })).toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    expect(releases.all()).toEqual(['development']);
  } finally {
    db.close();
    rmSync(root, { recursive: true });
  }
});

it('accepts team runs, visual evidence, and device label settings', async () => {
  const owner = await signedInOwner();
  try {
    const initial = (await owner.read()).json();
    const saved = await owner.save({
      version: 0, repositoryEnabled: true, teamRuns: 'factory_managed', visualEvidenceEnabled: true, deviceLabel: 'Work-Desktop',
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({
      version: 1, repositoryEnabled: true, githubClientId: 'factory-client', teamRuns: 'factory_managed', visualEvidenceEnabled: true,
      factoryManagedMaxConcurrent: 2,
      instanceId: initial.instanceId, deviceLabel: 'Work-Desktop',
    });
    expect((await owner.read()).json()).toEqual(saved.json());
    const invalid = await owner.save({ version: 1, repositoryEnabled: true, deviceLabel: '   \x00  ' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe('INVALID_REQUEST');
  } finally {
    await owner.close();
  }
});

it('rejects a save that still names team run repositories with 400', async () => {
  const owner = await signedInOwner();
  try {
    const rejected = await owner.save({ version: 0, repositoryEnabled: true, teamRuns: 'off', teamRunRepositories: ['42'] });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().code).toBe('INVALID_REQUEST');
    expect((await owner.read()).json()).toMatchObject({ version: 0, teamRuns: 'all' });
  } finally {
    await owner.close();
  }
});

it('tells the owner about a newer release and checks on request', async () => {
  const wire = vi.fn<typeof fetch>(async () => release('0.2.0'));
  const owner = await signedInOwner({ update: { kind: 'web', version: '0.1.0' } }, wire);
  try {
    const known = await owner.get('/api/updates');
    expect(known.statusCode).toBe(200);
    expect(known.json()).toMatchObject({ kind: 'web', current: '0.1.0', latest: null, available: false });
    expect(wire).not.toHaveBeenCalled();

    const checked = await owner.post('/api/updates/check');
    expect(checked.json()).toMatchObject({
      kind: 'web', current: '0.1.0', latest: '0.2.0', available: true, command: 'bash scripts/update.sh v0.2.0',
    });
    expect(wire).toHaveBeenCalledTimes(1);
    expect(wire.mock.calls[0]![0]).toBe(UPDATE_MANIFEST_URL);
    expect((await owner.get('/api/updates')).json()).toEqual(checked.json());
  } finally {
    await owner.close();
  }
});

it('lets the desktop app install only the release that the update check found', async () => {
  const wire = vi.fn<typeof fetch>(async () => release('0.2.0'));
  const owner = await signedInOwner({ update: { kind: 'desktop', version: '0.1.0' } }, wire, true);
  try {
    const start = (version: string) => owner.post('/api/desktop/update', { version });
    expect((await start('0.2.0')).statusCode).toBe(409);

    await owner.post('/api/updates/check');
    const refused = await start('0.9.0');
    expect(refused.statusCode).toBe(409);
    expect(refused.headers).not.toHaveProperty('x-factory-desktop-action');

    const accepted = await start('0.2.0');
    expect(accepted.statusCode).toBe(200);
    expect(accepted.headers['x-factory-desktop-action']).toBe('1');
    expect(accepted.json()).toEqual({ v: 1, type: 'update.start', data: { version: '0.2.0' } });
  } finally {
    await owner.close();
  }
});

it('has no update routes when the server was not told which version it runs', async () => {
  const owner = await signedInOwner();
  try {
    expect((await owner.get('/api/updates')).statusCode).toBe(404);
    expect((await owner.post('/api/updates/check')).statusCode).toBe(404);
  } finally {
    await owner.close();
  }
});

it('checks for updates shortly after it starts and not after it stops', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const wire = vi.fn<typeof fetch>(async () => release('0.2.0'));
  const owner = await signedInOwner({ update: { kind: 'desktop', version: '0.1.0' } }, wire);
  const asked = () => wire.mock.calls.filter(([url]) => url === UPDATE_MANIFEST_URL).length;
  try {
    owner.management.start();
    expect(asked()).toBe(0);
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(asked()).toBe(1);
    expect((await owner.get('/api/updates')).json()).toMatchObject({ latest: '0.2.0', available: true });

    owner.management.stop();
    await vi.advanceTimersByTimeAsync(2 * CHECK_INTERVAL_MS);
    expect(asked()).toBe(1);
  } finally {
    vi.useRealTimers();
    await owner.close();
  }
});

it('handles anonymous flow queries, missing capability stores, and unresolved requesters on completion', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-mgmt-edge-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
  const origin = 'https://factory.example';
  const syncConnection = vi.fn();
  const initializeArtifactBranch = vi.fn();
  const management = openManagementRuntime(db, root, { publicOrigin: origin, githubClientId: 'factory-client' });
  if (!management.portal || !management.authorization) throw new Error('Expected configured management runtime');
  const completeSpy = vi.spyOn(management.authorization, 'complete')
    .mockReturnValueOnce({ redirectTo: '/', connectionId: 'conn-1' })
    .mockReturnValueOnce({ redirectTo: '/', connectionId: 'conn-2' });
  const resolveSpy = vi.spyOn(management.portal.slices.identity, 'resolveRequester')
    .mockReturnValueOnce(null)
    .mockReturnValueOnce({ id: 'owner-1' });
  const app = await buildApp({
    db,
    management: { ...management, stores: undefined, syncConnection, initializeArtifactBranch },
    portal: management.portal,
    staticRoot: root,
    build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
  });
  try {
    // GET /api/authorization/flows without a session cookie returns { flow: null }
    expect((await app.inject('/api/authorization/flows')).json()).toEqual({ flow: null });
    // Capability routes are absent when management.stores is omitted
    expect((await app.inject('/api/settings/skills')).statusCode).toBe(404);
    // Complete with connectionId when resolveRequester returns null skips syncConnection and initializeArtifactBranch
    const pre = await app.inject('/api/auth/csrf');
    const cookie = String(pre.headers['set-cookie']).split(';')[0] ?? '';
    const csrf = pre.json().csrfToken as string;
    const completed = await app.inject({
      method: 'POST', url: '/api/authorization/flows/00000000-0000-4000-8000-000000000001/complete',
      headers: { cookie, origin, 'x-csrf-token': csrf },
    });
    expect(completed.statusCode).toBe(204);
    expect(syncConnection).not.toHaveBeenCalled();
    expect(initializeArtifactBranch).not.toHaveBeenCalled();

    // Complete with connectionId and resolved requester invokes both syncConnection and initializeArtifactBranch
    const completed2 = await app.inject({
      method: 'POST', url: '/api/authorization/flows/00000000-0000-4000-8000-000000000002/complete',
      headers: { cookie, origin, 'x-csrf-token': csrf },
    });
    expect(completed2.statusCode).toBe(200);
    expect(completed2.json()).toEqual({ connectionId: 'conn-2' });
    expect(syncConnection).toHaveBeenCalledExactlyOnceWith({ id: 'owner-1' }, 'conn-2');
    expect(initializeArtifactBranch).toHaveBeenCalledExactlyOnceWith({ id: 'owner-1' }, 'conn-2');
  } finally {
    completeSpy.mockRestore();
    resolveSpy.mockRestore();
    await app.close();
    await management.close();
    db.close();
    rmSync(root, { recursive: true });
  }
});

it('grants and refreshes first-run setup admission only when nativeSetup is enabled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-native-setup-http-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
  const origin = 'https://factory.localhost';
  const wire = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    device_code: 'native-device-fixture', user_code: 'WXYZ-1234',
    verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5,
  }));
  const management = openManagementRuntime(db, root, { publicOrigin: origin, githubClientId: 'factory-client' }, wire);
  if (!management.portal) throw new Error('Expected configured management runtime');
  const hostedApp = await buildApp({
    db, management, portal: management.portal, staticRoot: root, build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
  });
  const nativeApp = await buildApp({
    db, management: { ...management, nativeSetup: true }, portal: management.portal, staticRoot: root,
    build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
  });
  try {
    // Hosted mode never grants admission automatically on /api/setup/status or sign-in start
    const hostedStatus = await hostedApp.inject('/api/setup/status');
    expect(hostedStatus.json()).toMatchObject({ state: 'unclaimed', paired: false });
    const hostedPre = await hostedApp.inject('/api/auth/csrf');
    const hostedCookie = String(hostedPre.headers['set-cookie']).split(';')[0] ?? '';
    const hostedCsrf = hostedPre.json().csrfToken as string;
    const hostedStart = await hostedApp.inject({
      method: 'POST', url: '/api/authorization/flows',
      headers: { cookie: hostedCookie, origin, 'x-csrf-token': hostedCsrf },
      payload: { intent: 'sign_in', hostId: 'github.com' },
    });
    expect(hostedStart.statusCode).toBe(400);
    expect(hostedStart.json().code).toBe('SETUP_CODE_INVALID');

    // Native mode grants admission on /api/setup/status and refreshes it if the claim expires before Sign In
    const nativeStatus = await nativeApp.inject('/api/setup/status');
    expect(nativeStatus.json()).toMatchObject({ state: 'unclaimed', paired: true, signInAvailable: true });
    const nativeCookie = String(nativeStatus.headers['set-cookie']).split(';')[0] ?? '';
    const nativeCsrf = (await nativeApp.inject({
      url: '/api/auth/csrf', headers: { cookie: nativeCookie },
    })).json().csrfToken as string;
    db.prepare('UPDATE management_claims SET expires_at=0').run();
    const nativeStart = await nativeApp.inject({
      method: 'POST', url: '/api/authorization/flows',
      headers: { cookie: nativeCookie, origin, 'x-csrf-token': nativeCsrf },
      payload: { intent: 'sign_in', hostId: 'github.com' },
    });
    expect(nativeStart.statusCode).toBe(200);
    expect(nativeStart.json().flowId).toBeTruthy();
  } finally {
    await hostedApp.close();
    await nativeApp.close();
    await management.close();
    db.close();
    rmSync(root, { recursive: true });
  }
});

it.each([
  { where: 'the desktop', keepSignedIn: true, saved: ' Max-Age=34560000;' },
  { where: 'a hosted factory', keepSignedIn: undefined, saved: '' },
] as const)('keeps the owner signed in on $where when the server restarts, and ends that at sign-out', async ({ keepSignedIn, saved }) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-sign-in-http-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Fixture</main>');
  const origin = 'https://factory.example';
  const github: Record<string, object> = {
    'https://github.com/login/device/code': {
      device_code: 'device-fixture', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5,
    },
    'https://github.com/login/oauth/access_token': {
      access_token: 'ghu_fixture', refresh_token: 'fixture-refresh', token_type: 'bearer', expires_in: 3600,
    },
    'https://api.github.com/user': { id: 42, login: 'owner' },
  };
  const open = async () => {
    const management = openManagementRuntime(
      db, root, { publicOrigin: origin, githubClientId: 'factory-client', keepSignedIn }, async (url) => Response.json(github[String(url)]),
    );
    const app = await buildApp({
      db, management, portal: management.portal, staticRoot: root, build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
    });
    return { app, management };
  };
  let { app, management } = await open();
  const close = async () => { await app.close(); await management.close(); };
  const headersFor = async (cookie: string) => {
    const response = await app.inject({ url: '/api/auth/csrf', headers: { cookie } });
    return { cookie, origin, 'x-csrf-token': response.json().csrfToken as string };
  };
  const cookieIn = (header: unknown) => String(header).split(';')[0] ?? '';
  try {
    const visitor = await headersFor(cookieIn((await app.inject('/api/auth/csrf')).headers['set-cookie']));
    management.setup.grantNativeClaim(visitor.cookie.replace('factory_session=', ''));
    const flow = await app.inject({
      method: 'POST', url: '/api/authorization/flows', headers: visitor, payload: { intent: 'sign_in', hostId: 'github.com' },
    });
    db.prepare('UPDATE management_flows SET next_poll=0').run();
    await management.authorization?.pollNext();
    const before = Date.now();
    const signedIn = await app.inject({ method: 'POST', url: `/api/authorization/flows/${flow.json().flowId}/complete`, headers: visitor });
    expect(signedIn.headers['set-cookie']).toMatch(new RegExp(`^factory_session=[^;]+;${saved} Path=/; HttpOnly; Secure; SameSite=Lax$`));
    const [ends] = db.prepare('SELECT expires_at FROM portal_sessions WHERE user_id IS NOT NULL').pluck().all() as number[];
    if (keepSignedIn) expect(ends).toBe(253_402_300_799_999);
    else expect(Math.abs(ends! - before - 8 * 3_600_000)).toBeLessThan(60_000);

    await close();
    ({ app, management } = await open());
    const cookie = cookieIn(signedIn.headers['set-cookie']);
    const me = await app.inject({ url: '/api/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.headers['set-cookie']).toBe(keepSignedIn && signedIn.headers['set-cookie']);
    expect(management.desktop?.status().signedIn).toBe(true);

    expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: await headersFor(cookie) })).statusCode).toBe(204);
    expect((await app.inject({ url: '/api/me', headers: { cookie } })).statusCode).toBe(401);
    expect(management.desktop?.status().signedIn).toBe(false);
  } finally {
    await close();
    db.close();
    rmSync(root, { recursive: true });
  }
});
