import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../core/security/digest.js';
import { fallbackOwnerAliasFromHash } from '../../../shared/slices/artifacts/manifest.js';
import { openDatabase } from '../../core/persistence/open.js';
import { openMigratedFileTestDb } from '../../core/persistence/test-db.test-helper.js';
import { ApiFailure } from '../../core/http/problems.js';
import { AUTHENTICATED_SESSION_TTL_MS } from './constants.js';
import { openCredentialVault } from './credentials.js';
import { createIdentity, createIdentitySessionPort, type IdentityOptions } from './module.js';
import { createRegistry } from './github-hosts.js';
import { RepositoryAuthorizationDenied, type VerifiedAuthorization } from './oauth.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const origin = 'https://factory.example';
const reg = (id: string) => ({ id, clientId: id, secret: 'test-app-secret' });
const profile = (host: string) => ({
  hostname: host, label: host, registrations: { portal: reg(`${host}-portal`), copilot: reg(`${host}-copilot`), repository: reg(`${host}-repo`) },
});
const github = profile('github.com');
const enterprise = profile('tenant.ghe.com');
const authorization: VerifiedAuthorization = {
  subject: '42', label: 'Test User', avatarUrl: null,
  tokens: { accessToken: 'test-access-token', refreshToken: 'test-refresh-token', expiresAt: 10_000_000 },
};
const repo = {
  id: '101', host: 'github.com', scope: 'org', name: 'Repo', url: 'https://github.com/org/repo',
};
let directory: string;
let db: ReturnType<typeof openDatabase>;
let vault: ReturnType<typeof openCredentialVault>;
let now: number;
const redeem = vi.fn(async (): Promise<VerifiedAuthorization> => authorization);
const refresh = vi.fn(async () => authorization.tokens);
const fetchProfileLogin = vi.fn(async (): Promise<{ login: string | null }> => ({ login: null }));
const verifyIdentity: IdentityOptions['verifyIdentity'] = async (_registration, tokens) => ({ ...authorization, tokens });

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'factory-identity-'));
  db = openMigratedFileTestDb(join(directory, 'factory.sqlite'));
  vault = openCredentialVault(join(directory, 'credentials.sqlite'), randomBytes(32));
  now = 1_000;
  redeem.mockReset().mockResolvedValue(authorization);
  refresh.mockReset().mockResolvedValue(authorization.tokens);
  fetchProfileLogin.mockReset().mockResolvedValue({ login: null });
});

afterEach(() => {
  vault.close();
  db.close();
  rmSync(directory, { recursive: true });
});

function service(hosts = [github, enterprise], keepSignedIn?: true) {
  return createIdentity({
    db, vault, origin, registry: createRegistry(hosts), redeem, refresh, fetchProfileLogin, verifyIdentity, now: () => now, keepSignedIn,
  });
}

async function signIn(identity = service(), hostId = 'github.com') {
  const anonymous = identity.csrf(undefined);
  if (!anonymous.sessionId) throw new Error('Expected pre-session');
  const { authorizationUrl } = identity.beginAuthorization('github', { intent: 'sign_in', hostId }, anonymous.sessionId, null);
  const state = new URL(authorizationUrl).searchParams.get('state') ?? '';
  const callback = await identity.completeAuthorization('github', anonymous.sessionId, { state, code: 'code' });
  if (!callback.sessionId) throw new Error('Expected rotated session');
  const requester = identity.resolveRequester(callback.sessionId);
  if (!requester) throw new Error('Expected requester');
  return { requester, session: callback.sessionId, anonymous, state };
}

it('uses an exact tenant registration, rotates the session and never replays an OAuth state', async () => {
  const identity = service();
  const signed = await signIn(identity, 'tenant.ghe.com');
  expect(identity.resolveRequester(signed.anonymous.sessionId ?? '')).toBeNull();
  expect(identity.me(signed.requester).user.displayName).toBe('Test User');
  expect(redeem).toHaveBeenCalledTimes(1);
  expect(redeem.mock.calls).toHaveLength(1);
  await expect(identity.completeAuthorization('github', signed.session, { state: signed.state, code: 'again' }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(redeem).toHaveBeenCalledTimes(1);
  const other = await signIn(identity);
  expect(other.requester.id).not.toBe(signed.requester.id);
  expect(service([github]).resolveRequester(signed.session)).toBeNull();
  expect(service([github]).resolveRequester(other.session)).toEqual(other.requester);
});

it('says whether the owner is signed in, which their portal grant outlives', async () => {
  const identity = service();
  const { requester, session } = await signIn(identity);
  // Whoever opens the sign-in page gets a session too, but nobody has signed in with it.
  identity.csrf(undefined);
  expect(identity.hasSession(requester)).toBe(true);
  expect(identity.hasSession({ id: 'someone-else' })).toBe(false);
  expect(service([enterprise]).hasSession(requester)).toBe(false);
  identity.logout(requester, session);
  expect(identity.hasSession(requester)).toBe(false);

  const [first, second] = [await signIn(identity), await signIn(identity)];
  identity.logout(requester, first.session);
  expect(identity.hasSession(requester)).toBe(true);
  now += AUTHENTICATED_SESSION_TTL_MS;
  expect(identity.resolveRequester(second.session)).toBeNull();
  expect(identity.hasSession(requester)).toBe(false);

  const last = await signIn(identity);
  expect(identity.hasSession(requester)).toBe(true);
  db.prepare("UPDATE delegated_grants SET revoked_at=? WHERE user_id=? AND purpose='portal'").run(now, requester.id);
  expect(identity.resolveRequester(last.session)).toBeNull();
  expect(identity.hasSession(requester)).toBe(false);
});

it('keeps a desktop session until sign-out, and a hosted one for eight hours', async () => {
  const [desktop, hosted] = [service([github], true), service([github])];
  const kept = await signIn(desktop);
  const { requester, session } = await signIn(hosted);
  now += 8 * HOUR - 1;
  expect(hosted.resolveRequester(session)).toEqual(requester);
  now += 2;
  expect(hosted.resolveRequester(session)).toBeNull();
  // For the desktop, this one stands in for a session from before the update.
  expect(desktop.resolveRequester(session)).toBeNull();
  now += 800 * DAY;
  // Whoever opens the sign-in page clears out the sessions that have run out.
  desktop.csrf(undefined);
  expect(desktop.resolveRequester(kept.session)).toEqual(kept.requester);
  expect(desktop.hasSession(kept.requester)).toBe(true);
  desktop.logout(kept.requester, kept.session);
  expect(desktop.resolveRequester(kept.session)).toBeNull();
});

it('ends a session that lasts until sign-out once its database belongs to a hosted factory', async () => {
  const desktop = service([github], true);
  const { requester, session } = await signIn(desktop);
  expect(service([github], true).resolveRequester(session)).toEqual(requester);
  const hosted = service([github]);
  expect(hosted.resolveRequester(session)).toBeNull();
  const own = await signIn(hosted);
  expect(service([github]).resolveRequester(own.session)).toEqual(own.requester);
});

it('leaves the owner one session on the desktop, and as many as they opened when hosted', async () => {
  const [desktop, hosted] = [service([github], true), service([github])];
  const lost = await signIn(desktop);
  const { requester } = lost;
  const waiting = desktop.csrf(undefined);
  const current = await signIn(desktop);
  expect(desktop.resolveRequester(lost.session)).toBeNull();
  expect(desktop.resolveRequester(current.session)).toEqual(requester);

  const [first, second] = [await signIn(hosted), await signIn(hosted)];
  for (const { session } of [current, first, second]) expect(hosted.resolveRequester(session)).toEqual(requester);
  hosted.logout(requester, second.session);
  expect(hosted.resolveRequester(second.session)).toBeNull();
  expect(hosted.resolveRequester(first.session)).toEqual(requester);

  desktop.logout(requester, current.session);
  expect(desktop.resolveRequester(first.session)).toBeNull();
  expect(desktop.hasSession(requester)).toBe(false);
  // Nobody has signed in with this one yet.
  expect(desktop.verifyCsrf(waiting.sessionId ?? '', waiting.csrfToken)).toBe(true);
});

it('ends the other desktop sessions only if signing in succeeds', async () => {
  const identity = service([github], true);
  const { requester, session } = await signIn(identity);
  db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON portal_sessions WHEN NEW.user_id IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  await expect(signIn(identity)).rejects.toThrow('disk full');
  expect(identity.resolveRequester(session)).toEqual(requester);
});

it('gives the session before sign-in 15 minutes on the desktop too, and never signs it in', async () => {
  const identity = service([github], true);
  const unused = identity.csrf(undefined);
  now += 15 * MINUTE - 1;
  expect(identity.verifyCsrf(unused.sessionId ?? '', unused.csrfToken)).toBe(true);
  now += 1;
  expect(identity.verifyCsrf(unused.sessionId ?? '', unused.csrfToken)).toBe(false);
  const { anonymous, session } = await signIn(identity);
  expect(session).not.toBe(anonymous.sessionId);
  expect(identity.resolveRequester(anonymous.sessionId ?? '')).toBeNull();
  expect(identity.verifyCsrf(anonymous.sessionId ?? '', anonymous.csrfToken)).toBe(false);
});

it('ends a desktop session with its GitHub App, its owner or its portal grant, and never brings it back', async () => {
  const identity = service([github], true);
  const { requester, session } = await signIn(identity);
  expect(service([enterprise], true).resolveRequester(session)).toBeNull();
  expect(service([enterprise], true).hasSession(requester)).toBe(false);

  now = 10_000_001;
  refresh.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
  const grant = db.prepare("SELECT id FROM delegated_grants WHERE purpose='portal'").pluck().get() as string;
  await expect(identity.readTokens(grant, requester)).rejects.toThrow('ACCESS_DENIED');
  expect(identity.resolveRequester(session)).toBeNull();
  expect(identity.hasSession(requester)).toBe(false);

  // Signing in again renews the same grant.
  const again = await signIn(identity);
  expect(identity.resolveRequester(session)).toBeNull();
  expect(identity.resolveRequester(again.session)).toEqual(requester);
  createIdentitySessionPort(db, () => now).revokeSessionsForRebind(createRegistry([github]).registration('github.com', 'portal').binding, []);
  expect(identity.resolveRequester(again.session)).toBeNull();
  expect(identity.hasSession(requester)).toBe(false);
});

it('keeps enterprise, stale registration and unsupported tokens out of the GitHub.com SDK', async () => {
  const identity = service();
  const signed = await signIn(identity);
  await start(identity, signed, { intent: 'link_copilot', hostId: 'github.com' })();
  await start(identity, signed, { intent: 'link_copilot', hostId: 'tenant.ghe.com' })();
  const accounts = identity.copilotAccounts(signed.requester).items;
  const original = accounts.find(({ host }) => host === 'github.com');
  const enterpriseAccount = accounts.find(({ host }) => host === 'tenant.ghe.com');
  if (!original || !enterpriseAccount) throw new Error('Expected both linked accounts');
  await expect(identity.readCopilotToken(enterpriseAccount.id, signed.requester)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  await expect(identity.readCopilotToken(original.id, signed.requester)).rejects.toThrow('COPILOT_REAUTH_REQUIRED');
  const changed = service([{ ...github, registrations: { ...github.registrations, copilot: reg('changed') } }]);
  await expect(changed.readCopilotToken(original.id, signed.requester)).rejects.toThrow('COPILOT_REAUTH_REQUIRED');
  db.prepare('UPDATE delegated_grants SET revoked_at=? WHERE id=?').run(now, original.id);
  await expect(identity.readCopilotToken(original.id, signed.requester)).rejects.toThrow('COPILOT_REAUTH_REQUIRED');
});

it('rejects unknown and changed hosts or registrations and the wrong browser without upstream requests', async () => {
  const identity = service();
  const { sessionId } = identity.csrf(undefined);
  if (!sessionId) throw new Error('Missing session');
  expect(() => identity.beginAuthorization('github', { intent: 'sign_in', hostId: 'unknown.ghe.com' }, sessionId, null))
    .toThrow('INVALID_REQUEST');
  const { authorizationUrl } = identity.beginAuthorization('github', { intent: 'sign_in', hostId: 'tenant.ghe.com' }, sessionId, null);
  const state = new URL(authorizationUrl).searchParams.get('state') ?? '';
  await expect(identity.completeAuthorization('azure-devops', sessionId, { state, code: 'wrong' }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(identity.completeAuthorization('github', 'other-browser', { state, code: 'wrong' }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const changed = service([{ ...enterprise, registrations: { ...enterprise.registrations, portal: reg('different') } }]);
  await expect(changed.completeAuthorization('github', sessionId, { state, code: 'wrong' }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(redeem).not.toHaveBeenCalled();
});

it('keeps Copilot grants separate and expires repository access at exactly 15 minutes', async () => {
  const identity = service();
  const { requester, session } = await signIn(identity);
  const begin = (intent: Parameters<typeof identity.beginAuthorization>[1]) => {
    const { authorizationUrl } = identity.beginAuthorization('github', intent, session, requester);
    return new URL(authorizationUrl).searchParams.get('state') ?? '';
  };
  const complete = (state: string, code: string | null = 'code') =>
    identity.completeAuthorization('github', session, { state, code });
  redeem.mockResolvedValueOnce({ ...authorization, repo });
  await complete(begin({ intent: 'connect', repositoryUrl: repo.url }));
  const connection = identity.connections(requester).items[0];
  if (!connection) throw new Error('Missing repo connection');
  expect(connection.access).toBe('checked');
  expect(identity.accessCheckedAt(connection.id, requester)).toBe(1_000);
  expect(identity.accessCheckedAt(connection.id, { id: 'other' })).toBeNull();
  expect(identity.readGrant(connection.id, requester, now + 899_999)).toBe('valid');
  expect(identity.readGrant(connection.id, requester, now + 900_000)).toBe('unverified');
  now += 900_000;
  expect(identity.connections(requester).items[0]).toMatchObject({ state: 'connected', access: 'unchecked' });
  const changed = await complete(begin({ intent: 'link_copilot', hostId: 'github.com' }));
  expect(changed.sessionId).toBeUndefined();
  const copilot = identity.copilotAccounts(requester).items[0];
  if (!copilot) throw new Error('Missing Copilot account');
  identity.setDefaultCopilotAccount(requester, copilot.id);
  expect(identity.copilotAccounts(requester).defaultAccountId).toBe(copilot.id);
  expect(identity.readGrant(connection.id, requester, now)).toBe('unverified');
  expect(identity.resolveRequester(session)).toEqual(requester);
  expect((await complete(begin({ intent: 'reconnect', connectionId: connection.id }), null)).redirectTo).toBe('/settings/repository');
  expect(identity.readGrant(connection.id, requester, now)).toBe('unverified');
  expect(identity.markConnectionDenied(connection.id, requester, 1)).toBe(true);
  expect(identity.connections(requester).items[0]).toMatchObject({ state: 'needs_auth', access: 'denied' });
  expect(identity.accessCheckedAt(connection.id, requester)).toBeNull();
  expect(identity.readGrant(connection.id, requester, now)).toBe('denied');
  expect(identity.readGrant(connection.id, { id: 'other' }, now)).toBe('denied');
  expect(readFileSync(join(directory, 'factory.sqlite-wal')).includes('test-access-token')).toBe(false);
  expect(readFileSync(join(directory, 'credentials.sqlite-wal')).includes('test-access-token')).toBe(false);
});

function start(
  identity: ReturnType<typeof service>, signed: Awaited<ReturnType<typeof signIn>>,
  intent: Parameters<ReturnType<typeof service>['beginAuthorization']>[1],
) {
  const url = new URL(identity.beginAuthorization('github', intent, signed.session, signed.requester).authorizationUrl);
  return (code: string | null = 'code') =>
    identity.completeAuthorization('github', signed.session, { state: url.searchParams.get('state') ?? '', code });
}

it('does not promote delegated identities to portal principals and never rebinds a connection to another account', async () => {
  const identity = service();
  const signed = await signIn(identity);
  const open = { intent: 'connect', repositoryUrl: repo.url } as const;
  const other = { ...authorization, subject: 'another-account', repo };
  redeem.mockResolvedValueOnce(other);
  await start(identity, signed, open)();
  const connection = identity.connections(signed.requester).items[0];
  if (!connection) throw new Error('Missing connection');
  expect(connection).toMatchObject({ generation: 1 });
  redeem.mockResolvedValueOnce(other);
  await start(identity, signed, open)();
  expect(identity.connections(signed.requester).items.map(({ id }) => id)).toEqual([connection.id]);
  expect(identity.markConnectionDenied(connection.id, signed.requester, 1)).toBe(false);

  await expect(start(identity, signed, open)()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  redeem.mockResolvedValueOnce({ ...authorization, repo });
  await expect(start(identity, signed, open)()).rejects.toMatchObject({ code: 'CONNECTION_ACCOUNT_CONFLICT' });
  const reconnect = { intent: 'reconnect', connectionId: connection.id } as const;
  redeem.mockResolvedValueOnce({ ...other, repo: { ...repo, id: 'another-repo' } });
  await expect(start(identity, signed, reconnect)()).rejects.toMatchObject({ code: 'CONNECTION_ACCOUNT_CONFLICT' });
  redeem.mockResolvedValueOnce(other);
  await start(identity, signed, reconnect)();
  expect(identity.connections(signed.requester).items).toMatchObject([{ id: connection.id, generation: 3 }]);
  expect(identity.markConnectionDenied(connection.id, signed.requester, 1)).toBe(false);
  expect(identity.readGrant(connection.id, signed.requester, now)).toBe('valid');
  expect(identity.readGrant(connection.id, signed.requester, now - 1)).toBe('unverified');

  redeem.mockResolvedValueOnce(other);
  const otherPortal = await signIn(identity);
  expect(otherPortal.requester.id).not.toBe(signed.requester.id);
  expect(identity.connections(otherPortal.requester).items).toEqual([]);
  expect(() => start(identity, otherPortal, reconnect)).toThrow('NOT_FOUND');
  redeem.mockResolvedValueOnce(other);
  await expect(start(identity, otherPortal, open)()).rejects.toMatchObject({ code: 'CONNECTION_ACCOUNT_CONFLICT' });
  expect(identity.me(signed.requester).accounts).toHaveLength(2);
});

async function sharedGrant() {
  const denied: string[] = [];
  const identity = createIdentity({
    db, vault, origin, registry: createRegistry([github]), redeem, refresh, fetchProfileLogin, verifyIdentity, now: () => now,
    onRepositoryDenied(id) {
      expect(db.inTransaction).toBe(false);
      denied.push(id);
    },
  });
  const signed = await signIn(identity);
  const secondRepo = { ...repo, id: '102', name: 'Second', url: 'https://github.com/org/second' };
  const connect = async (verified: typeof repo, expiresAt: number) => {
    redeem.mockResolvedValueOnce({ ...authorization, tokens: { ...authorization.tokens, expiresAt }, repo: verified });
    await start(identity, signed, { intent: 'connect', repositoryUrl: verified.url })();
  };
  await connect(repo, now + 1);
  await connect(secondRepo, now + 1);
  const [first, second] = identity.connections(signed.requester).items;
  if (!first || !second) throw new Error('Missing connection');
  const grant = identity.repositoryContext(first.id, signed.requester)!.grantId;
  now += 2;
  return { identity, signed, first, second, denied, grant, connect };
}

it('notifies every repository after a shared grant refresh denial commits without reviving siblings', async () => {
  const { identity, signed, first, second, denied, grant, connect } = await sharedGrant();
  refresh.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
  await expect(identity.readTokens(grant, signed.requester)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(denied.sort()).toEqual([first.id, second.id].sort());
  expect(identity.readGrant(second.id, signed.requester)).toBe('denied');
  await connect(repo, now + 60_000);
  expect(identity.readGrant(first.id, signed.requester)).toBe('valid');
  expect(identity.readGrant(second.id, signed.requester)).not.toBe('valid');
  await start(identity, signed, { intent: 'link_copilot', hostId: 'github.com' })();
  const copilot = identity.copilotAccounts(signed.requester).items[0];
  if (!copilot) throw new Error('Missing account');
  expect(() => db.prepare('UPDATE connection_access SET grant_id=? WHERE connection_id=?').run(copilot.id, first.id)).toThrow(/FOREIGN KEY/);
  expect(() => db.prepare('INSERT INTO copilot_defaults (user_id,account_id) VALUES (?,?)').run(signed.requester.id, grant))
    .toThrow(/FOREIGN KEY/);
});

it('does not notify repositories on a stale or rolled-back grant refresh denial', async () => {
  const { identity, signed, first, second, denied, grant, connect } = await sharedGrant();
  refresh.mockImplementationOnce(async () => {
    await connect(repo, now + 1);
    throw new ApiFailure('ACCESS_DENIED');
  });
  await expect(identity.readTokens(grant, signed.requester)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(denied).toEqual([]);
  expect(identity.readGrant(first.id, signed.requester)).toBe('valid');
  now += 2;
  db.exec(`CREATE TRIGGER refuse_denial BEFORE UPDATE OF denied_at ON connection_access
    BEGIN SELECT RAISE(ABORT, 'denial rollback'); END`);
  refresh.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
  await expect(identity.readTokens(grant, signed.requester)).rejects.toThrow('denial rollback');
  expect(denied).toEqual([]);
  expect(identity.readGrant(second.id, signed.requester)).toBe('valid');
});

it('does not bind a repository redirect or a changed generation after authorization began', async () => {
  const identity = service();
  const signed = await signIn(identity);
  const open = { intent: 'connect', repositoryUrl: repo.url } as const;
  redeem.mockResolvedValueOnce({ ...authorization, repo: { ...repo, host: 'tenant.ghe.com', url: 'https://tenant.ghe.com/org/repo' } });
  await expect(start(identity, signed, open)()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(identity.connections(signed.requester).items).toEqual([]);
  redeem.mockResolvedValueOnce({ ...authorization, repo });
  await start(identity, signed, open)();
  const connection = identity.connections(signed.requester).items[0];
  if (!connection) throw new Error('Missing connection');
  const reconnect = start(identity, signed, { intent: 'reconnect', connectionId: connection.id });
  db.prepare('UPDATE repo_connections SET generation=generation+1 WHERE id=?').run(connection.id);
  redeem.mockResolvedValueOnce({ ...authorization, repo });
  await expect(reconnect()).rejects.toMatchObject({ code: 'CONNECTION_ACCOUNT_CONFLICT' });
  expect(identity.readGrant(connection.id, signed.requester)).toBe('unverified');
});

it.each([false, true])('rejects a connect callback after a newer authorization (initially connected: %s)', async (initiallyConnected) => {
  const identity = service();
  const signed = await signIn(identity);
  const connect = { intent: 'connect', repositoryUrl: repo.url } as const;
  const proof = { ...authorization, repo };
  if (initiallyConnected) {
    redeem.mockResolvedValueOnce(proof);
    await start(identity, signed, connect)();
  }
  const delayed = start(identity, signed, { ...connect, repositoryUrl: 'https://GITHUB.com/ORG/Repo/' });
  const connection = identity.connections(signed.requester).items[0];
  redeem.mockResolvedValueOnce(proof);
  await start(identity, signed, connection ? { intent: 'reconnect', connectionId: connection.id } : connect)();
  redeem.mockResolvedValueOnce(proof);
  await expect(delayed()).rejects.toMatchObject({ code: 'CONNECTION_ACCOUNT_CONFLICT' });
  expect(identity.connections(signed.requester).items).toHaveLength(1);
  if (connection) expect(identity.readGrant(connection.id, signed.requester)).toBe('valid');
});

it('serializes exact-grant refresh and persists rotation without changing portal or repository access', async () => {
  const identity = service();
  const signed = await signIn(identity);
  await start(identity, signed, { intent: 'link_copilot', hostId: 'github.com' })();
  const account = identity.copilotAccounts(signed.requester).items[0];
  if (!account) throw new Error('Missing account');
  const owner = signed.requester;
  await expect(identity.readTokens(account.id, { id: 'other' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await identity.readTokens(account.id, owner)).toEqual(authorization.tokens);
  now = 10_000_001;
  const next = { accessToken: 'rotated', refreshToken: 'new-refresh', expiresAt: now + 30_000 };
  refresh.mockResolvedValueOnce(next);
  expect(await Promise.all([identity.readTokens(account.id, owner), identity.readTokens(account.id, owner)])).toEqual([next, next]);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(await service().readTokens(account.id, owner)).toEqual(next);
  const reconnect = { intent: 'reconnect_copilot', copilotAccountId: account.id } as const;
  redeem.mockResolvedValueOnce({ ...authorization, subject: 'wrong-account' });
  await expect(start(identity, signed, reconnect)()).rejects.toMatchObject({ code: 'COPILOT_REAUTH_REQUIRED' });
  expect(() => start(identity, signed, { ...reconnect, copilotAccountId: 'missing' })).toThrow('NOT_FOUND');
  expect(() => identity.setDefaultCopilotAccount(owner, 'missing')).toThrow('NOT_FOUND');
  identity.setDefaultCopilotAccount(owner, account.id);
  identity.setDefaultCopilotAccount(owner, null);
  expect(identity.copilotAccounts(owner).defaultAccountId).toBeNull();
  now += 30_001;
  refresh.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  await expect(identity.readTokens(account.id, owner)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  refresh.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
  await expect(identity.readTokens(account.id, owner)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(identity.readTokens(account.id, owner)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(identity.copilotAccounts(owner).items[0]?.state).toBe('needs_auth');
  expect(() => identity.setDefaultCopilotAccount(owner, account.id)).toThrow('COPILOT_REAUTH_REQUIRED');
  expect(identity.resolveRequester(signed.session)).toEqual(owner);
});

it('rejects late callbacks and revoked sessions without stealing the original principal', async () => {
  const identity = service();
  const signed = await signIn(identity);
  const same = identity.csrf(signed.session);
  expect(same.sessionId).toBeUndefined();
  expect(identity.verifyCsrf(signed.session, same.csrfToken)).toBe(true);
  expect(identity.verifyCsrf(signed.session, 'wrong')).toBe(false);
  expect(identity.verifyCsrf('unknown', same.csrfToken)).toBe(false);
  expect(() => identity.beginAuthorization('github', { intent: 'link_copilot', hostId: 'github.com' }, signed.session, null))
    .toThrow('AUTH_REQUIRED');
  expect(() => identity.beginAuthorization('azure-devops', { intent: 'sign_in', hostId: 'github.com' }, signed.session, signed.requester))
    .toThrow('INVALID_REQUEST');
  const stale = start(identity, signed, { intent: 'link_copilot', hostId: 'github.com' });
  now += 900_000;
  await expect(stale()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const inflight = start(identity, signed, { intent: 'link_copilot', hostId: 'github.com' });
  redeem.mockImplementationOnce(async () => {
    identity.logout(signed.requester, signed.session);
    return authorization;
  });
  await expect(inflight()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(identity.resolveRequester(signed.session)).toBeNull();
  expect(identity.copilotAccounts(signed.requester).items).toEqual([]);
  expect(() => identity.me({ id: 'unknown' })).toThrow('AUTH_REQUIRED');
});

it('reauthorizes the same Copilot account under a new registration, preserving its selected default', async () => {
  const identity = service();
  const signed = await signIn(identity);
  await start(identity, signed, { intent: 'link_copilot', hostId: 'github.com' })();
  const old = identity.copilotAccounts(signed.requester).items[0];
  if (!old) throw new Error('Missing Copilot account');
  identity.setDefaultCopilotAccount(signed.requester, old.id);
  const replacement = service([{ ...github, registrations: { ...github.registrations, copilot: reg('replacement-copilot') } }]);
  expect(replacement.copilotAccounts(signed.requester).items[0]?.state).toBe('needs_auth');
  await start(replacement, signed, { intent: 'reconnect_copilot', copilotAccountId: old.id })();
  const result = replacement.copilotAccounts(signed.requester);
  expect(result.items).toHaveLength(1);
  expect(result.items[0]?.state).toBe('connected');
  expect(result.defaultAccountId).toBe(result.items[0]?.id);
  await expect(replacement.readTokens(old.id, signed.requester)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  const active = result.items[0];
  if (!active) throw new Error('Missing replacement account');
  await start(identity, signed, { intent: 'reconnect_copilot', copilotAccountId: active.id })();
  expect(identity.copilotAccounts(signed.requester)).toMatchObject({
    items: [{ id: old.id, state: 'connected' }], defaultAccountId: old.id,
  });
});

it('invalidates a reconnect denial only for the verified bound account and generation', async () => {
  const identity = service();
  const signed = await signIn(identity);
  redeem.mockResolvedValueOnce({ ...authorization, repo });
  await start(identity, signed, { intent: 'connect', repositoryUrl: repo.url })();
  const connection = identity.connections(signed.requester).items[0];
  if (!connection) throw new Error('Missing connection');
  const reconnect = { intent: 'reconnect', connectionId: connection.id } as const;
  redeem.mockRejectedValueOnce(new RepositoryAuthorizationDenied('different'));
  await expect(start(identity, signed, reconnect)()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(identity.readGrant(connection.id, signed.requester)).toBe('valid');
  redeem.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  await expect(start(identity, signed, reconnect)()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(identity.readGrant(connection.id, signed.requester)).toBe('valid');
  const replacement = service([{ ...github, registrations: { ...github.registrations, repository: reg('replacement-repo') } }]);
  expect(replacement.connections(signed.requester).items[0]?.state).toBe('needs_auth');
  expect(replacement.readGrant(connection.id, signed.requester)).toBe('denied');
  redeem.mockRejectedValueOnce(new RepositoryAuthorizationDenied('42'));
  await expect(start(identity, signed, reconnect)()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(identity.readGrant(connection.id, signed.requester)).toBe('denied');
});

it('keeps an upgraded connection with its owner after exact portal proof, without adopting later delegated links', async () => {
  const legacyDb = openMigratedFileTestDb(join(directory, 'legacy.sqlite'));
  try {
    legacyDb.exec(`
      INSERT INTO users VALUES ('legacy-owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES
        ('legacy-identity','legacy-owner','github','github.com','42'), ('legacy-portal','legacy-owner','github','portal:github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url) VALUES ('legacy-repo','github','github.com','org','101','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
        VALUES ('legacy-connection','legacy-repo','legacy-owner','legacy-identity',0);
    `);
    const portalIdentities = () => legacyDb.prepare("SELECT id, user_id, display_name FROM identities WHERE issuer LIKE 'portal:%'").all();
    const identity = createIdentity({
      db: legacyDb, vault, origin, registry: createRegistry([github]), redeem, refresh, fetchProfileLogin, verifyIdentity, now: () => now,
    });
    const signed = await signIn(identity);
    expect(signed.requester.id).toBe('legacy-owner');
    expect(portalIdentities()).toEqual([{ id: 'legacy-portal', user_id: 'legacy-owner', display_name: 'Test User' }]);
    redeem.mockResolvedValueOnce({ ...authorization, subject: '43' });
    expect((await signIn(identity)).requester.id).not.toBe('legacy-owner');
    expect(identity.connections(signed.requester).items[0]?.id).toBe('legacy-connection');
    redeem.mockResolvedValueOnce({ ...authorization, repo });
    await start(identity, signed, { intent: 'reconnect', connectionId: 'legacy-connection' })();
    expect(identity.readGrant('legacy-connection', signed.requester)).toBe('valid');
  } finally {
    legacyDb.close();
  }
});

it('rejects device-flow authorization redirects, unbound persistence, missing vault entries, and concurrent refresh races', async () => {
  const deviceIdentity = createIdentity({
    db, vault, origin,
    registry: createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'device-app', copilotEnabled: true }]),
    redeem, refresh, fetchProfileLogin, verifyIdentity, now: () => now,
  });
  const anon = deviceIdentity.csrf(undefined);
  expect(() => deviceIdentity.beginAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, anon.sessionId!, null))
    .toThrow('CAPABILITY_UNAVAILABLE');

  const azureIdentity = createIdentity({
    db, vault, origin,
    registry: createRegistry([github], { tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', registration: reg('entra') }),
    redeem, refresh, fetchProfileLogin, verifyIdentity, now: () => now,
  });
  const signed = await signIn(azureIdentity);
  expect(azureIdentity.isRequesterSession(sha256Hex(signed.session), signed.requester)).toBe(true);
  expect(azureIdentity.isRequesterSession(sha256Hex(signed.session), { id: 'other' })).toBe(false);
  expect(azureIdentity.isRequesterSession('missing-hash', signed.requester)).toBe(false);

  const adoStart = azureIdentity.beginAuthorization(
    'azure-devops', { intent: 'connect', repositoryUrl: 'https://dev.azure.com/org/proj/_git/repo' }, signed.session, signed.requester,
  );
  expect(new URL(adoStart.authorizationUrl).hostname).toBe('login.microsoftonline.com');

  const selected = azureIdentity.selectAuthorization('github', { intent: 'link_copilot', hostId: 'github.com' }, signed.session, signed.requester);
  const rotatedRegistry = service([{ ...github, registrations: { ...github.registrations, copilot: reg('other-copilot') } }]);
  expect(() => rotatedRegistry.persistAuthorization(signed.session, selected.pending, selected.registration, authorization))
    .toThrow('ACCESS_DENIED');

  redeem.mockResolvedValueOnce({ ...authorization, repo });
  await start(azureIdentity, signed, { intent: 'connect', repositoryUrl: repo.url })();
  const connection = azureIdentity.connections(signed.requester).items[0]!;
  const reboundRepo = service([{ ...github, registrations: { ...github.registrations, repository: reg('other-repo') } }]);
  expect(() => reboundRepo.repositoryContext(connection.id, signed.requester)).toThrow('ACCESS_DENIED');

  await start(azureIdentity, signed, { intent: 'link_copilot', hostId: 'github.com' })();
  const account = azureIdentity.copilotAccounts(signed.requester).items[0]!;
  await expect(azureIdentity.readCopilotToken('missing', signed.requester)).rejects.toThrow('NOT_FOUND');

  // Concurrent refresh where grant is revoked before update commits
  now = 10_000_001;
  refresh.mockImplementationOnce(async () => {
    db.prepare('UPDATE delegated_grants SET revoked_at=? WHERE id=?').run(now, account.id);
    return { accessToken: 'ghu_new', refreshToken: 'r2', expiresAt: now + 60_000 };
  });
  await expect(azureIdentity.readTokens(account.id, signed.requester)).rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });

  // Concurrent refresh failure where credential_ref changed before error handler runs
  db.prepare('UPDATE delegated_grants SET revoked_at=NULL WHERE id=?').run(account.id);
  refresh.mockImplementationOnce(async () => {
    db.prepare('UPDATE delegated_grants SET credential_ref=? WHERE id=?').run('replaced-ref', account.id);
    throw new ApiFailure('ACCESS_DENIED');
  });
  await expect(azureIdentity.readTokens(account.id, signed.requester)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  // Since credential_ref no longer matched, revoked_at stayed NULL and the missing vault ref triggers ACCESS_UNVERIFIED
  await expect(azureIdentity.readTokens(account.id, signed.requester)).rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
});

it('ignores connect denials without a connection and fails unknown disconnects', async () => {
  const identity = service();
  const signed = await signIn(identity);
  redeem.mockRejectedValueOnce(new RepositoryAuthorizationDenied('42'));
  await expect(start(identity, signed, { intent: 'connect', repositoryUrl: repo.url })())
    .rejects.toMatchObject({ code: 'ACCESS_DENIED' });

  expect(() => identity.disconnectRepository('missing-connection', signed.requester)).toThrow('NOT_FOUND');
});

it('resolves stored owner login without calling GitHub and preserves non-null login across re-sign-in', async () => {
  const identity = service();
  redeem.mockResolvedValueOnce({ ...authorization, label: 'Alex Olariu', login: 'arolariu' });
  const signed = await signIn(identity);
  expect(await identity.resolveOwnerAlias(signed.requester)).toEqual({ ownerAlias: 'arolariu', source: 'stored' });
  expect(fetchProfileLogin).not.toHaveBeenCalled();

  // Subsequent sign-in with null login preserves existing stored login via COALESCE.
  redeem.mockResolvedValueOnce({ ...authorization, label: 'Alex Olariu Updated', login: null });
  const reSigned = await signIn(identity);
  expect(reSigned.requester).toEqual(signed.requester);
  expect(await identity.resolveOwnerAlias(reSigned.requester)).toEqual({ ownerAlias: 'arolariu', source: 'stored' });
  expect(fetchProfileLogin).not.toHaveBeenCalled();
});

it('fails closed on transient /user errors when backfilling a pre-migration NULL login', async () => {
  const identity = service();
  redeem.mockResolvedValueOnce({ ...authorization, label: 'Alex Olariu', login: null });
  const signed = await signIn(identity);
  fetchProfileLogin.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  await expect(identity.resolveOwnerAlias(signed.requester)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  const stored = db.prepare<[string], { login: string | null }>(
    "SELECT login FROM identities WHERE user_id=? AND issuer LIKE 'portal:%'",
  ).get(signed.requester.id);
  expect(stored?.login).toBeNull();
});

it('backfills NULL login from /user and caches it on identities.login', async () => {
  const identity = service();
  redeem.mockResolvedValueOnce({ ...authorization, label: 'Alex Olariu', login: null });
  const signed = await signIn(identity);
  fetchProfileLogin.mockResolvedValueOnce({ login: 'Arolariu' });
  expect(await identity.resolveOwnerAlias(signed.requester)).toEqual({ ownerAlias: 'arolariu', source: 'backfilled' });
  expect(fetchProfileLogin).toHaveBeenCalledTimes(1);
  const stored = db.prepare<[string], { login: string | null }>(
    "SELECT login FROM identities WHERE user_id=? AND issuer LIKE 'portal:%'",
  ).get(signed.requester.id);
  expect(stored?.login).toBe('Arolariu');
  expect(await identity.resolveOwnerAlias(signed.requester)).toEqual({ ownerAlias: 'arolariu', source: 'stored' });
  expect(fetchProfileLogin).toHaveBeenCalledTimes(1);
});

it('falls back deterministically when /user returns 200 without login or unusable characters', async () => {
  const identity = service();
  redeem.mockResolvedValueOnce({ ...authorization, subject: '77', label: 'Alex Olariu', login: null });
  const first = await signIn(identity);
  fetchProfileLogin.mockResolvedValueOnce({ login: null });
  expect(await identity.resolveOwnerAlias(first.requester)).toEqual({ ownerAlias: 'alex-olariu', source: 'fallback' });

  redeem.mockResolvedValueOnce({ ...authorization, subject: '88', label: '!!!', login: null });
  const second = await signIn(identity);
  fetchProfileLogin.mockResolvedValueOnce({ login: null });
  expect(await identity.resolveOwnerAlias(second.requester)).toEqual({
    ownerAlias: fallbackOwnerAliasFromHash(sha256Hex('88')),
    source: 'fallback',
  });

  // Stored or backfilled login that sanitizes to null also falls back deterministically.
  redeem.mockResolvedValueOnce({ ...authorization, subject: '99', label: 'Clean Name', login: '---' });
  const third = await signIn(identity);
  expect(await identity.resolveOwnerAlias(third.requester)).toEqual({ ownerAlias: 'clean-name', source: 'fallback' });

  redeem.mockResolvedValueOnce({ ...authorization, subject: '100', label: 'Backfill Fallback', login: null });
  const fourth = await signIn(identity);
  fetchProfileLogin.mockResolvedValueOnce({ login: '!!!' });
  expect(await identity.resolveOwnerAlias(fourth.requester)).toEqual({ ownerAlias: 'backfill-fallback', source: 'fallback' });

  // Missing portal identity or revoked portal grant fail with AUTH_REQUIRED / ACCESS_DENIED.
  await expect(identity.resolveOwnerAlias({ id: 'missing-user' })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  db.prepare("UPDATE delegated_grants SET revoked_at=? WHERE user_id=? AND purpose='portal'").run(now, first.requester.id);
  await expect(identity.resolveOwnerAlias(first.requester)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});
