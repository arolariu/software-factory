import cookiePlugin from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_COOKIE_NAME } from '../../core/http/constants.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { ApiFailure, problemHandler } from '../../core/http/problems.js';
import { createSseSessionRegistry } from '../../core/http/sse-registry.js';
import { registerIdentityRoutes } from './routes.js';
import type { IdentityPort } from './types.js';

const ORIGIN = 'https://factory.example';
const OWNER = { id: 'user-one' };
const OWNER_COOKIE = `${SESSION_COOKIE_NAME}=session-one`;
const ANON_COOKIE = `${SESSION_COOKIE_NAME}=anonymous-one`;
const WRITE_HEADERS = {
  cookie: OWNER_COOKIE,
  origin: ORIGIN,
  'x-csrf-token': 'csrf-token-one',
};

function createPortFixture(): {
  [K in keyof Required<IdentityPort>]: ReturnType<typeof vi.fn<NonNullable<IdentityPort[K]>>>;
} {
  return {
    resolveRequester: vi.fn((sid: string) => (sid === 'session-one' || sid === 'rotated-sid' ? OWNER : null)),
    csrf: vi.fn((sid: string | undefined) => ({
      csrfToken: 'csrf-token-one',
      ...(sid === undefined && { sessionId: 'anonymous-one' }),
    })),
    verifyCsrf: vi.fn(
      (sid: string, token: string) =>
        (sid === 'session-one' || sid === 'anonymous-one') && token === 'csrf-token-one',
    ),
    githubHosts: vi.fn(() => [{ id: 'github.com', label: 'GitHub', hostname: 'github.com' }]),
    me: vi.fn(() => ({
      user: { id: OWNER.id, displayName: 'Owner', avatarUrl: null },
      accounts: [],
    })),
    beginAuthorization: vi.fn(() => ({
      authorizationUrl: 'https://github.com/login/oauth/authorize?state=state-one',
    })),
    completeAuthorization: vi.fn(
      (): { redirectTo: string; sessionId?: string; connectionId?: string } => ({
        redirectTo: '/settings/copilot',
      }),
    ),
    logout: vi.fn(() => undefined),
    copilotAccounts: vi.fn(() => ({ items: [], defaultAccountId: null })),
    copilotCatalog: vi.fn(() => ({
      models: [{ id: 'gpt-5', name: 'GPT-5', policy: 'enabled' as const, reasoning: ['high'], defaultReasoning: 'high' }],
      quota: [],
      credits: null,
    })),
    setDefaultCopilotAccount: vi.fn(() => undefined),
  };
}

describe('registerIdentityRoutes', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.close();
    }
  });

  async function buildIsolatedApp(options?: {
    identity?: IdentityPort | undefined;
    preSession?: IdentityPort['csrf'] | undefined;
    onRepositoryConnected?: ((requester: { id: string }, connectionId: string) => void | Promise<void>) | undefined;
    preRegisterCookie?: boolean | undefined;
    cookieMaxAge?: number | undefined;
  }) {
    const app = Fastify({
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
      frameworkErrors: problemHandler,
    });
    apps.push(app);
    if (options?.preRegisterCookie) {
      await app.register(cookiePlugin);
    }
    const sseRegistry = createSseSessionRegistry();
    const identity = options && 'identity' in options ? options.identity : createPortFixture();
    const guards = createSessionGuards({
      origin: ORIGIN,
      cookieMaxAge: options?.cookieMaxAge,
      resolveRequester: (sid) => (identity ? identity.resolveRequester(sid) : null),
      verifyCsrf: (sid, token) => (identity ? identity.verifyCsrf(sid, token) : false),
    });
    registerIdentityRoutes(app, {
      identity,
      guards,
      sseRegistry,
      preSession: options?.preSession,
      onRepositoryConnected: options?.onRepositoryConnected,
    });
    await app.ready();
    return { app, sseRegistry, identity };
  }

  it('serves GET /api/auth/csrf for anonymous, existing, preSession, and unconfigured states', async () => {
    const port = createPortFixture();
    const { app } = await buildIsolatedApp({ identity: port });

    const anon = await app.inject('/api/auth/csrf');
    expect(anon.statusCode).toBe(200);
    expect(anon.headers['cache-control']).toBe('no-store');
    expect(anon.json()).toEqual({ csrfToken: 'csrf-token-one' });
    expect(String(anon.headers['set-cookie'])).toMatch(/factory_session=anonymous-one.*HttpOnly.*Secure.*SameSite=Lax/i);

    const existing = await app.inject({ url: '/api/auth/csrf', headers: { cookie: OWNER_COOKIE } });
    expect(existing.statusCode).toBe(200);
    expect(existing.headers['set-cookie']).toBeUndefined();
    expect(port.csrf).toHaveBeenLastCalledWith('session-one');

    const preSession = vi.fn(() => ({ csrfToken: 'setup-csrf', sessionId: 'setup-sid' }));
    const { app: setupApp } = await buildIsolatedApp({
      identity: undefined,
      preSession,
      preRegisterCookie: true,
    });
    const preRes = await setupApp.inject('/api/auth/csrf');
    expect(preRes.statusCode).toBe(200);
    expect(preRes.json()).toEqual({ csrfToken: 'setup-csrf' });
    expect(String(preRes.headers['set-cookie'])).toContain('factory_session=setup-sid');

    const { app: unconfiguredApp } = await buildIsolatedApp({ identity: undefined });
    expect((await unconfiguredApp.inject('/api/auth/csrf')).statusCode).toBe(503);
    expect((await unconfiguredApp.inject('/api/auth/github/hosts')).statusCode).toBe(503);
  });

  it('validates POST /api/auth/:provider/start intents, hosts, CSRF, and authentication', async () => {
    const port = createPortFixture();
    const { app } = await buildIsolatedApp({ identity: port });

    const hostsRes = await app.inject('/api/auth/github/hosts');
    expect(hostsRes.statusCode).toBe(200);
    expect(hostsRes.json()).toEqual({ items: [{ id: 'github.com', label: 'GitHub', hostname: 'github.com' }] });

    const anonSignIn = await app.inject({
      method: 'POST',
      url: '/api/auth/github/start',
      headers: { ...WRITE_HEADERS, cookie: ANON_COOKIE },
      payload: { intent: 'sign_in', hostId: 'github.com' },
    });
    expect(anonSignIn.statusCode).toBe(200);
    expect(port.beginAuthorization).toHaveBeenCalledWith(
      'github',
      { intent: 'sign_in', hostId: 'github.com' },
      'anonymous-one',
      null,
    );

    const anonLink = await app.inject({
      method: 'POST',
      url: '/api/auth/github/start',
      headers: { ...WRITE_HEADERS, cookie: ANON_COOKIE },
      payload: { intent: 'link_copilot', hostId: 'github.com' },
    });
    expect(anonLink.statusCode).toBe(401);

    for (const [provider, payload, status] of [
      ['github', { intent: 'sign_in', hostId: 'unknown.ghe.com' }, 400],
      ['azure-devops', { intent: 'sign_in', hostId: 'github.com' }, 400],
      ['azure-devops', { intent: 'link_copilot', hostId: 'github.com' }, 400],
      ['azure-devops', { intent: 'reconnect_copilot', copilotAccountId: 'cop-1' }, 400],
    ] as const) {
      const bad = await app.inject({
        method: 'POST',
        url: `/api/auth/${provider}/start`,
        headers: WRITE_HEADERS,
        payload,
      });
      expect(bad.statusCode).toBe(status);
    }

    const adoConnect = await app.inject({
      method: 'POST',
      url: '/api/auth/azure-devops/start',
      headers: WRITE_HEADERS,
      payload: { intent: 'connect', repositoryUrl: 'https://dev.azure.com/org/proj/_git/repo' },
    });
    expect(adoConnect.statusCode).toBe(200);
    expect(port.beginAuthorization).toHaveBeenLastCalledWith(
      'azure-devops',
      { intent: 'connect', repositoryUrl: 'https://dev.azure.com/org/proj/_git/repo' },
      'session-one',
      OWNER,
    );
  });

  it('completes GET /auth/:provider/callback, rotates sessions, validates portal redirects, and invokes onRepositoryConnected', async () => {
    const port = createPortFixture();
    const onRepositoryConnected = vi.fn<
      (requester: { id: string }, connectionId: string) => Promise<void>
    >(async () => undefined);
    const { app } = await buildIsolatedApp({ identity: port, onRepositoryConnected });

    expect((await app.inject('/auth/github/callback?state=s&code=c')).statusCode).toBe(401);
    expect((await app.inject({ method: 'HEAD', url: '/auth/github/callback?state=s&code=c', headers: { cookie: OWNER_COOKIE } })).statusCode).toBe(404);

    port.completeAuthorization.mockReturnValueOnce({
      redirectTo: '/issues',
      sessionId: 'rotated-sid',
      connectionId: 'conn-99',
    });
    const connected = await app.inject({
      url: '/auth/github/callback?state=s&code=c&session_state=provider-extra',
      headers: { cookie: OWNER_COOKIE },
    });
    expect(connected.statusCode).toBe(303);
    expect(connected.headers.location).toBe('/issues');
    expect(String(connected.headers['set-cookie'])).toContain('factory_session=rotated-sid');
    expect(onRepositoryConnected).toHaveBeenCalledExactlyOnceWith(OWNER, 'conn-99');

    // Rejected onRepositoryConnected promise does not fail the HTTP callback
    onRepositoryConnected.mockRejectedValueOnce(new Error('background hook failed'));
    port.completeAuthorization.mockReturnValueOnce({ redirectTo: '/issues', connectionId: 'conn-100' });
    const rejectedHook = await app.inject({
      url: '/auth/github/callback?state=s&code=c',
      headers: { cookie: OWNER_COOKIE },
    });
    expect(rejectedHook.statusCode).toBe(303);

    // Unresolved principal skips onRepositoryConnected
    port.resolveRequester.mockReturnValueOnce(null);
    port.completeAuthorization.mockReturnValueOnce({ redirectTo: '/issues', connectionId: 'conn-101' });
    expect((await app.inject({ url: '/auth/github/callback?state=s&code=c', headers: { cookie: OWNER_COOKIE } })).statusCode).toBe(303);
    expect(onRepositoryConnected).toHaveBeenCalledTimes(2);

    // Provider error query passes code: null
    const cancelled = await app.inject({
      url: '/auth/github/callback?state=s&error=access_denied',
      headers: { cookie: OWNER_COOKIE },
    });
    expect(cancelled.statusCode).toBe(303);
    expect(port.completeAuthorization).toHaveBeenLastCalledWith('github', 'session-one', { state: 's', code: null });

    // Non-portal redirect target fails closed with 500 without setting cookie
    port.completeAuthorization.mockReturnValueOnce({ redirectTo: '//evil.example', sessionId: 'rotated-sid' });
    const badRedirect = await app.inject({
      url: '/auth/github/callback?state=s&code=c',
      headers: { cookie: OWNER_COOKIE },
    });
    expect(badRedirect.statusCode).toBe(500);
    expect(badRedirect.headers['set-cookie']).toBeUndefined();
  });

  it('closes only the logged-out session SSE streams and clears the session cookie on POST /api/auth/logout', async () => {
    const port = createPortFixture();
    const { app, sseRegistry } = await buildIsolatedApp({ identity: port });

    const closeOwnerStreamA = vi.fn();
    const closeOwnerStreamB = vi.fn();
    const closeOtherSessionStream = vi.fn();
    sseRegistry.track('session-one', closeOwnerStreamA);
    sseRegistry.track('session-one', closeOwnerStreamB);
    sseRegistry.track('session-two', closeOtherSessionStream);

    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: OWNER_COOKIE, origin: ORIGIN },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(closeOwnerStreamA).not.toHaveBeenCalled();

    const logoutEmpty = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: WRITE_HEADERS,
    });
    expect(logoutEmpty.statusCode).toBe(204);
    expect(String(logoutEmpty.headers['set-cookie'])).toContain('factory_session=;');
    expect(port.logout).toHaveBeenCalledExactlyOnceWith(OWNER, 'session-one');
    expect(closeOwnerStreamA).toHaveBeenCalledOnce();
    expect(closeOwnerStreamB).toHaveBeenCalledOnce();
    expect(closeOtherSessionStream).not.toHaveBeenCalled();

    const logoutObject = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: WRITE_HEADERS,
      payload: {},
    });
    expect(logoutObject.statusCode).toBe(204);
  });

  it('renews the cookie whenever the portal opens, on the desktop only', async () => {
    const setCookie = async (options: { cookieMaxAge?: number; identity?: IdentityPort }, url = '/api/me', cookie = OWNER_COOKIE) => {
      const { app } = await buildIsolatedApp(options);
      return (await app.inject({ url, headers: { cookie } })).headers['set-cookie'];
    };
    const desktop = { cookieMaxAge: 34_560_000 };
    expect(await setCookie(desktop)).toBe('factory_session=session-one; Max-Age=34560000; Path=/; HttpOnly; Secure; SameSite=Lax');
    expect(await setCookie({})).toBeUndefined();
    // Nothing else renews it, and neither does a visitor or an owner the portal can't show.
    expect(await setCookie(desktop, '/api/copilot/accounts')).toBeUndefined();
    expect(await setCookie(desktop, '/api/me', ANON_COOKIE)).toBeUndefined();
    const identity = { ...createPortFixture(), me: () => { throw new ApiFailure('AUTH_REQUIRED'); } };
    expect(await setCookie({ ...desktop, identity })).toBeUndefined();
  });

  it('serves GET /api/me, GET /api/copilot/accounts, PUT /api/copilot/accounts/default, and POST /api/copilot/accounts/:id/catalog', async () => {
    const port = createPortFixture();
    const { app } = await buildIsolatedApp({ identity: port });

    expect((await app.inject('/api/me')).statusCode).toBe(401);
    const meRes = await app.inject({ url: '/api/me', headers: { cookie: OWNER_COOKIE } });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json()).toEqual({
      user: { id: OWNER.id, displayName: 'Owner', avatarUrl: null },
      accounts: [],
    });

    const accountsRes = await app.inject({ url: '/api/copilot/accounts', headers: { cookie: OWNER_COOKIE } });
    expect(accountsRes.statusCode).toBe(200);
    expect(accountsRes.json()).toEqual({ items: [], defaultAccountId: null });

    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/copilot/accounts/default',
          headers: { cookie: OWNER_COOKIE, origin: ORIGIN },
          payload: { accountId: 'cop-1' },
        })
      ).statusCode,
    ).toBe(403);

    const setDefault = await app.inject({
      method: 'PUT',
      url: '/api/copilot/accounts/default',
      headers: WRITE_HEADERS,
      payload: { accountId: 'cop-1' },
    });
    expect(setDefault.statusCode).toBe(204);
    expect(port.setDefaultCopilotAccount).toHaveBeenCalledExactlyOnceWith(OWNER, 'cop-1');

    const catalogRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/accounts/cop-1/catalog',
      headers: WRITE_HEADERS,
    });
    expect(catalogRes.statusCode).toBe(200);
    expect(catalogRes.json().models).toHaveLength(1);
    expect(port.copilotCatalog).toHaveBeenCalledExactlyOnceWith(OWNER, 'cop-1');

    const { copilotCatalog: _omitted, ...portWithoutCatalog } = port;
    const { app: noCatalogApp } = await buildIsolatedApp({ identity: portWithoutCatalog });
    const unavailable = await noCatalogApp.inject({
      method: 'POST',
      url: '/api/copilot/accounts/cop-1/catalog',
      headers: WRITE_HEADERS,
    });
    expect(unavailable.statusCode).toBe(409);
    expect(unavailable.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });
});
