import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { migrate } from '../../core/persistence/migrations.js';
import { openDatabase } from '../../core/persistence/open.js';
import { openCredentialVault } from './credentials.js';
import { createIdentity, createOAuthTransport, createRegistry } from './module.js';
import type { GitHubAuthorizationProfile } from './types.js';

let directory: string;
let db: ReturnType<typeof openDatabase>;
let vault: ReturnType<typeof openCredentialVault>;
let registry: ReturnType<typeof createRegistry>;
let identity: ReturnType<typeof createIdentity>;
let profiles: GitHubAuthorizationProfile[];
let requester: { id: string };
let sessionId: string;
let now: number;
let subject: number;
let wire: ReturnType<typeof vi.fn<typeof fetch>>;

function buildIdentity() {
  return createIdentity({
    db, vault, registry, origin: 'https://factory.example', now: () => now,
    fetcher: wire, ...createOAuthTransport(wire, () => now),
  });
}

function countVaultEntries() {
  const credentials = openDatabase(join(directory, 'credentials.sqlite'));
  try {
    return credentials.prepare<[], { total: number }>('SELECT count(*) AS total FROM credential_entries').get()?.total;
  } finally {
    credentials.close();
  }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'factory-linked-authorization-'));
  db = openDatabase(join(directory, 'factory.sqlite'));
  migrate(db);
  vault = openCredentialVault(join(directory, 'credentials.sqlite'), randomBytes(32));
  now = 1_000;
  subject = 84;
  profiles = [];
  registry = createRegistry([{
    hostname: 'github.com', label: 'GitHub', deviceClientId: 'bootstrap-app', copilotEnabled: true,
  }], undefined, () => profiles);
  wire = vi.fn<typeof fetch>(async (input, options) => {
    const url = new URL(String(input));
    if (url.pathname === '/login/device/code') {
      return Response.json({
        device_code: 'private-device-fixture', user_code: 'ABCD-EFGH',
        verification_uri: `${url.origin}/login/device`, expires_in: 900, interval: 1,
      });
    }
    if (url.pathname === '/login/oauth/access_token') {
      const body = options?.body as URLSearchParams;
      const refreshing = body.get('grant_type') === 'refresh_token';
      return Response.json({
        access_token: refreshing ? 'ghu_rotated_fixture' : 'ghu_authorized_fixture',
        refresh_token: refreshing ? 'ghr_rotated_fixture' : 'ghr_authorized_fixture',
        expires_in: 1, token_type: 'bearer',
      });
    }
    if (url.pathname === '/user') {
      return Response.json({ id: subject, name: 'Corporate fixture', login: 'managed_fixture' });
    }
    if (url.pathname === '/repos/team/repository') {
      return Response.json({ id: 101, name: 'repository', owner: { id: 41, login: 'team' } });
    }
    if (url.pathname === '/user/installations') {
      return Response.json({
        installations: [{ id: 901, account: { id: 41 }, permissions: { issues: 'read', pull_requests: 'write' } }],
      });
    }
    if (url.pathname === '/user/installations/901/repositories') {
      return Response.json({ repositories: [{ id: 101 }] });
    }
    throw new Error('Unexpected authorization request');
  });
  identity = buildIdentity();
  const anonymous = identity.csrf(undefined);
  if (!anonymous.sessionId) throw new Error('Expected anonymous session');
  const signed = identity.persistAuthorization(
    anonymous.sessionId,
    { intent: { intent: 'sign_in', hostId: 'github.com' }, target: null, connection: null },
    registry.registration('github.com', 'portal'),
    {
      subject: '42', label: 'Portal fixture', avatarUrl: null,
      tokens: { accessToken: 'ghu_portal_fixture', refreshToken: null, expiresAt: null },
    },
  );
  if (!signed.sessionId) throw new Error('Expected portal session');
  sessionId = signed.sessionId;
  const owner = identity.resolveRequester(sessionId);
  if (!owner) throw new Error('Expected portal owner');
  requester = owner;
  profiles.push(
    { id: 'corporate', ownerId: owner.id, generation: 1, hostname: 'github.com', clientId: 'corporate-app' },
    { id: 'tenant', ownerId: owner.id, generation: 1, hostname: 'tenant.ghe.com', clientId: 'tenant-app' },
  );
});

afterEach(() => {
  vault.close();
  db.close();
  rmSync(directory, { recursive: true });
});

async function authorize(profileId = 'corporate', purpose: 'repository' | 'copilot' = 'repository') {
  const pending = await identity.beginLinkedAuthorization(requester, sessionId, { profileId, purpose });
  now += 1_000;
  const result = await identity.pollLinkedAuthorization(requester, pending.flowId);
  if (result.state !== 'authorized') throw new Error('Expected completed linked authorization');
  return result;
}

it('links corporate subject without creating a portal session', async () => {
  const portalOwnerBefore = identity.me(requester);
  const result = await authorize();
  expect(result).toEqual({ state: 'authorized', flowId: expect.any(String), grantId: expect.any(String) });
  expect(identity.me(requester).user).toEqual(portalOwnerBefore.user);
  expect(identity.resolveRequester(sessionId)).toEqual(requester);
  expect(db.prepare('SELECT count(*) AS total FROM users').get()).toEqual({ total: 1 });
  expect(db.prepare('SELECT count(*) AS total FROM portal_sessions').get()).toEqual({ total: 1 });
  expect(db.prepare("SELECT subject FROM identities WHERE issuer='portal:github.com'").get()).toEqual({ subject: '42' });
  expect(identity.readGrantBinding(requester, result.grantId)).toMatchObject({ principalId: '84' });
  expect(countVaultEntries()).toBe(2);
  const requests = wire.mock.calls.length;
  expect(await identity.pollLinkedAuthorization(requester, result.flowId)).toEqual(result);
  expect(wire.mock.calls).toHaveLength(requests);
});

it('keeps pending instructions public and resumes their durable intent after reconstruction', async () => {
  const pending = await identity.beginLinkedAuthorization(requester, sessionId, {
    profileId: 'tenant', purpose: 'repository',
  });
  expect(pending).toEqual({
    state: 'pending', flowId: expect.any(String), verificationUrl: 'https://tenant.ghe.com/login/device',
    userCode: 'ABCD-EFGH', expiresAt: 901_000,
  });
  identity = buildIdentity();
  now += 1_000;
  expect(await identity.pollLinkedAuthorization(requester, pending.flowId)).toMatchObject({ state: 'authorized' });
});

it('separates same-host App registrations and grant purposes', async () => {
  profiles.push({
    id: 'another', ownerId: requester.id, generation: 1, hostname: 'github.com', clientId: 'another-app',
  });
  const repository = await authorize();
  const another = await authorize('another');
  const copilot = await authorize('corporate', 'copilot');
  expect(new Set([repository.grantId, another.grantId, copilot.grantId]).size).toBe(3);
  expect(identity.readGrantBinding(requester, repository.grantId)?.registrationFingerprint)
    .not.toBe(identity.readGrantBinding(requester, another.grantId)?.registrationFingerprint);
  expect(identity.copilotAccounts(requester).defaultAccountId).toBeNull();
  expect(identity.copilotAccounts(requester).items).toHaveLength(1);
});

it.each(['corporate', 'tenant'])('refreshes device-origin grants on the configured host (%s)', async (profileId) => {
  const result = await authorize(profileId);
  const original = identity.readGrantBinding(requester, result.grantId);
  now += 1_000;
  wire.mockClear();
  const refreshed = await Promise.all([
    identity.readTokens(result.grantId, requester), identity.readTokens(result.grantId, requester),
  ]);
  expect(refreshed[0]?.accessToken).toBe('ghu_rotated_fixture');
  expect(refreshed[1]).toEqual(refreshed[0]);
  const host = profileId === 'tenant' ? 'tenant.ghe.com' : 'github.com';
  expect(wire.mock.calls.map(([url]) => String(url))).toEqual([
    `https://${host}/login/oauth/access_token`,
    `https://api.${host}/user`,
  ]);
  const refreshBody = wire.mock.calls[0]?.[1]?.body as URLSearchParams;
  expect(refreshBody.get('client_id')).toBe(profileId === 'tenant' ? 'tenant-app' : 'corporate-app');
  expect(refreshBody.has('client_secret')).toBe(false);
  expect(identity.readGrantBinding(requester, result.grantId)).toEqual(original);
});

it('refuses a refreshed token for another principal', async () => {
  const result = await authorize();
  now += 1_000;
  subject = 85;
  await expect(identity.readTokens(result.grantId, requester)).rejects.toThrow('ACCESS_DENIED');
  expect(identity.readGrantBinding(requester, result.grantId)).toBeUndefined();
  expect(db.prepare('SELECT principal_id FROM identity_grant_bindings WHERE grant_id=?').get(result.grantId))
    .toEqual({ principal_id: '84' });
});

it('rejects foreign owners, original-session logout and profile changes without changing authority', async () => {
  await expect(identity.beginLinkedAuthorization({ id: 'other' }, sessionId, {
    profileId: 'corporate', purpose: 'repository',
  })).rejects.toThrow('AUTH_REQUIRED');
  const pending = await identity.beginLinkedAuthorization(requester, sessionId, {
    profileId: 'corporate', purpose: 'repository',
  });
  await expect(identity.pollLinkedAuthorization({ id: 'other' }, pending.flowId)).rejects.toThrow('NOT_FOUND');
  const corporate = profiles.find((profile) => profile.id === 'corporate');
  if (!corporate) throw new Error('Expected corporate profile');
  corporate.generation += 1;
  now += 1_000;
  expect(await identity.pollLinkedAuthorization(requester, pending.flowId))
    .toEqual({ state: 'failed', flowId: pending.flowId, reasonCode: 'SNAPSHOT_CHANGED' });
  const second = await identity.beginLinkedAuthorization(requester, sessionId, {
    profileId: 'corporate', purpose: 'repository',
  });
  identity.logout(requester, sessionId);
  now += 1_000;
  expect(await identity.pollLinkedAuthorization(requester, second.flowId))
    .toEqual({ state: 'failed', flowId: second.flowId, reasonCode: 'AUTH_REQUIRED' });
  expect(countVaultEntries()).toBe(1);
});

it('fences cancellation during token polling and deletes the temporary vault reference', async () => {
  const pending = await identity.beginLinkedAuthorization(requester, sessionId, {
    profileId: 'corporate', purpose: 'repository',
  });
  now += 1_000;
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  wire.mockImplementationOnce(async () => { started.resolve(); return response.promise; });
  const polling = identity.pollLinkedAuthorization(requester, pending.flowId);
  await started.promise;
  identity.cancelLinkedAuthorization(requester, pending.flowId);
  response.resolve(Response.json({ access_token: 'ghu_cancelled_fixture', token_type: 'bearer' }));
  expect(await polling).toEqual({
    state: 'failed', flowId: pending.flowId, reasonCode: 'AUTHORIZATION_CANCELLED',
  });
  expect(db.prepare("SELECT count(*) AS total FROM delegated_grants WHERE purpose<>'portal'").get())
    .toEqual({ total: 0 });
  expect(countVaultEntries()).toBe(1);
});

it.each(['cancellation', 'checkpoint'])('retries durable cleanup after a %s vault deletion failure', async (stage) => {
  const pending = await identity.beginLinkedAuthorization(requester, sessionId, {
    profileId: 'corporate', purpose: 'repository',
  });
  vi.spyOn(vault, 'delete').mockImplementationOnce(() => { throw new Error('Vault deletion unavailable'); });
  if (stage === 'cancellation') {
    expect(() => identity.cancelLinkedAuthorization(requester, pending.flowId)).toThrow('Vault deletion unavailable');
  } else {
    now += 1_000;
    expect(await identity.pollLinkedAuthorization(requester, pending.flowId)).toEqual({
      state: 'failed', flowId: pending.flowId, reasonCode: 'PROVIDER_ERROR',
    });
  }
  identity = buildIdentity();
  expect(await identity.pollLinkedAuthorization(requester, pending.flowId)).toEqual({
    state: 'failed', flowId: pending.flowId,
    reasonCode: stage === 'cancellation' ? 'AUTHORIZATION_CANCELLED' : 'PROVIDER_ERROR',
  });
  expect(countVaultEntries()).toBe(1);
});

it.each(['authorization_pending', 'slow_down'])('fences a changed profile during a %s response', async (error) => {
  const pending = await identity.beginLinkedAuthorization(requester, sessionId, {
    profileId: 'corporate', purpose: 'repository',
  });
  now += 1_000;
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  wire.mockImplementationOnce(async () => { started.resolve(); return response.promise; });
  const polling = identity.pollLinkedAuthorization(requester, pending.flowId);
  await started.promise;
  const corporate = profiles.find((profile) => profile.id === 'corporate');
  if (!corporate) throw new Error('Expected corporate profile');
  corporate.generation += 1;
  response.resolve(Response.json({ error }));
  expect(await polling).toEqual({
    state: 'failed', flowId: pending.flowId, reasonCode: 'SNAPSHOT_CHANGED',
  });
  expect(countVaultEntries()).toBe(1);
});

it.each(['device', 'profile'])('honors provider backoff across reconstruction at the %s boundary', async (boundary) => {
  const pending = await identity.beginLinkedAuthorization(requester, sessionId, {
    profileId: 'corporate', purpose: 'repository',
  });
  now += 1_000;
  if (boundary === 'profile') {
    wire.mockResolvedValueOnce(Response.json({ access_token: 'ghu_checkpoint_fixture', token_type: 'bearer' }));
  }
  wire.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '12' } }));
  expect(await identity.pollLinkedAuthorization(requester, pending.flowId)).toMatchObject({ state: 'pending' });
  identity = buildIdentity();
  wire.mockClear();
  now += 6_000;
  expect(await identity.pollLinkedAuthorization(requester, pending.flowId)).toMatchObject({ state: 'pending' });
  expect(wire).not.toHaveBeenCalled();
  now += 6_000;
  expect(await identity.pollLinkedAuthorization(requester, pending.flowId)).toMatchObject({ state: 'authorized' });
  expect(wire.mock.calls.map(([url]) => String(url))).toEqual(boundary === 'profile'
    ? ['https://api.github.com/user']
    : ['https://github.com/login/oauth/access_token', 'https://api.github.com/user']);
  expect(countVaultEntries()).toBe(2);
});

it.each([
  ['required; url=https://untrusted.example/sso', 'GITHUB_SSO_REQUIRED'],
  [null, 'PROVIDER_POLICY_OR_ACCESS_DENIED'],
] as const)('reports a sanitized authorization refusal without following an SSO URL (%s)', async (sso, reasonCode) => {
  const pending = await identity.beginLinkedAuthorization(requester, sessionId, {
    profileId: 'corporate', purpose: 'repository',
  });
  now += 1_000;
  wire.mockResolvedValueOnce(Response.json({ access_token: 'ghu_denied_fixture', token_type: 'bearer' }))
    .mockResolvedValueOnce(new Response('Private provider refusal', {
      status: 403, headers: sso ? { 'x-github-sso': sso } : {},
    }));
  expect(await identity.pollLinkedAuthorization(requester, pending.flowId)).toEqual({
    state: 'failed', flowId: pending.flowId, reasonCode,
  });
  expect(wire.mock.calls.map(([url]) => String(url))).toEqual([
    'https://github.com/login/device/code', 'https://github.com/login/oauth/access_token',
    'https://api.github.com/user',
  ]);
  expect(countVaultEntries()).toBe(1);
});

it('expires before polling and refuses an account-mismatched connection renewal', async () => {
  const expired = await identity.beginLinkedAuthorization(requester, sessionId, {
    profileId: 'corporate', purpose: 'repository',
  });
  now = 901_000;
  expect(await identity.pollLinkedAuthorization(requester, expired.flowId)).toEqual({
    state: 'failed', flowId: expired.flowId, reasonCode: 'AUTHORIZATION_EXPIRED',
  });
  const selected = identity.selectAuthorization('github', {
    intent: 'connect', repositoryUrl: 'https://github.com/team/repository',
  }, sessionId, requester);
  const connected = identity.persistAuthorization(sessionId, selected.pending, selected.registration, {
    subject: '84', label: 'Original fixture', avatarUrl: null,
    tokens: { accessToken: 'ghu_original_fixture', refreshToken: null, expiresAt: null },
    repo: {
      id: '101', host: 'github.com', scope: '41', name: 'repository',
      url: 'https://github.com/team/repository',
    },
  });
  if (!connected.connectionId) throw new Error('Expected original connection');
  const before = identity.repositoryContext(connected.connectionId, requester);
  const renewal = await identity.beginLinkedAuthorization(requester, sessionId, {
    profileId: 'corporate', purpose: 'repository', connectionId: connected.connectionId,
  });
  subject = 85;
  now += 1_000;
  expect(await identity.pollLinkedAuthorization(requester, renewal.flowId)).toEqual({
    state: 'failed', flowId: renewal.flowId, reasonCode: 'CONNECTION_ACCOUNT_CONFLICT',
  });
  expect(identity.repositoryContext(connected.connectionId, requester)).toEqual(before);
  expect(countVaultEntries()).toBe(2);
});
