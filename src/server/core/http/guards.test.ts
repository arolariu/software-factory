import cookiePlugin from '@fastify/cookie';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { DESKTOP_ORIGIN } from '../constants.js';
import { DESKTOP_SESSION_COOKIE_MAX_AGE, SESSION_COOKIE_NAME } from './constants.js';
import { createSessionGuards, readSessionId } from './guards.js';
import { sendProblem } from './problems.js';

const HTTPS_ORIGIN = DESKTOP_ORIGIN;
const HTTP_ORIGIN = 'http://127.0.0.1:3000';

async function buildGuardedApp(origin = HTTPS_ORIGIN, cookieMaxAge?: number) {
  const resolveRequester = vi.fn(async (sid: string) =>
    sid === 'owner-sid' ? { id: 'user-owner' } : null,
  );
  const verifyCsrf = vi.fn(async (sid: string, token: string) =>
    (sid === 'owner-sid' || sid === 'anon-sid') && token === 'csrf-ok',
  );
  const guards = createSessionGuards({ origin, cookieMaxAge, resolveRequester, verifyCsrf });
  const app = Fastify();
  await app.register(cookiePlugin);
  app.setErrorHandler(sendProblem);

  app.get('/optional', async (req) => ({
    sessionId: guards.readSessionId(req) ?? null,
    requester: await guards.optionalRequester(req),
  }));
  app.get('/session-only', async (req) => ({
    sessionId: guards.requireSession(req),
  }));
  app.post('/pre-auth', async (req) => ({
    sessionId: await guards.requireCsrf(req),
  }));
  app.get('/read', async (req) => await guards.requireRead(req));
  app.post('/write', async (req) => await guards.requireWrite(req));
  app.post<{ Body: { sid: string } }>('/login', async (req, reply) => {
    guards.setSessionCookie(reply, req.body.sid);
    return reply.code(204).send();
  });
  app.post('/logout', async (_req, reply) => {
    guards.clearSessionCookie(reply);
    return reply.code(204).send();
  });
  app.post<{ Body: { sid: string } }>('/renew', async (req, reply) => {
    guards.renewSessionCookie(reply, req.body.sid);
    return reply.code(204).send();
  });

  await app.ready();
  return { app, guards, resolveRequester, verifyCsrf };
}

describe('createSessionGuards', () => {
  it('reads valid session IDs, ignores malformed cookies, and falls back to raw Cookie headers when @fastify/cookie is absent', async () => {
    const { app, resolveRequester } = await buildGuardedApp();
    try {
      const valid = await app.inject({
        method: 'GET',
        url: '/optional',
        headers: { cookie: `${SESSION_COOKIE_NAME}=owner-sid` },
      });
      expect(valid.statusCode).toBe(200);
      expect(valid.json()).toEqual({ sessionId: 'owner-sid', requester: { id: 'user-owner' } });

      for (const badCookie of [
        '',
        `${SESSION_COOKIE_NAME}=`,
        `${SESSION_COOKIE_NAME}=bad space`,
        `${SESSION_COOKIE_NAME}=${'x'.repeat(257)}`,
      ]) {
        const res = await app.inject({
          method: 'GET',
          url: '/optional',
          headers: badCookie ? { cookie: badCookie } : {},
        });
        expect(res.json()).toEqual({ sessionId: null, requester: null });
      }
      expect(resolveRequester).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }

    // Raw Fastify instance without @fastify/cookie registered:
    const rawGuards = createSessionGuards({
      origin: HTTPS_ORIGIN,
      resolveRequester: () => null,
      verifyCsrf: () => false,
    });
    const rawApp = Fastify();
    rawApp.get('/sid', (req) => ({
      sid: rawGuards.readSessionId(req) ?? null,
      standaloneSid: readSessionId(req) ?? null,
    }));
    try {
      const withHeader = await rawApp.inject({
        method: 'GET',
        url: '/sid',
        headers: { cookie: `other=1; ${SESSION_COOKIE_NAME}=raw_sid-99; trail=2` },
      });
      expect(withHeader.json()).toEqual({ sid: 'raw_sid-99', standaloneSid: 'raw_sid-99' });

      const withoutHeader = await rawApp.inject({ method: 'GET', url: '/sid' });
      expect(withoutHeader.json()).toEqual({ sid: null, standaloneSid: null });
    } finally {
      await rawApp.close();
    }
  });

  it('sets and clears HttpOnly SameSite=Lax cookies with Secure derived from origin, and rejects invalid session IDs with 500 INTERNAL_ERROR', async () => {
    const httpsCtx = await buildGuardedApp(HTTPS_ORIGIN);
    const httpCtx = await buildGuardedApp(HTTP_ORIGIN);
    try {
      const loginHttps = await httpsCtx.app.inject({
        method: 'POST',
        url: '/login',
        payload: { sid: 'valid_session-1' },
      });
      expect(loginHttps.statusCode).toBe(204);
      const setCookieHttps = String(loginHttps.headers['set-cookie']);
      expect(setCookieHttps).toContain(`${SESSION_COOKIE_NAME}=valid_session-1`);
      expect(setCookieHttps).toContain('HttpOnly');
      expect(setCookieHttps).toContain('Path=/');
      expect(setCookieHttps).toContain('SameSite=Lax');
      expect(setCookieHttps).toContain('Secure');

      const logoutHttps = await httpsCtx.app.inject({ method: 'POST', url: '/logout' });
      expect(logoutHttps.statusCode).toBe(204);
      expect(String(logoutHttps.headers['set-cookie'])).toContain('Secure');

      const loginHttp = await httpCtx.app.inject({
        method: 'POST',
        url: '/login',
        payload: { sid: 'valid_session-2' },
      });
      expect(loginHttp.statusCode).toBe(204);
      expect(String(loginHttp.headers['set-cookie'])).not.toContain('Secure');

      const badSet = await httpsCtx.app.inject({
        method: 'POST',
        url: '/login',
        payload: { sid: 'invalid session!' },
      });
      expect(badSet.statusCode).toBe(500);
      expect(badSet.json()).toMatchObject({ code: 'INTERNAL_ERROR', status: 500 });
    } finally {
      await httpsCtx.app.close();
      await httpCtx.app.close();
    }
  });

  it('adds only a Max-Age to the cookie when it is given one, and clears it all the same', async () => {
    const attributes = 'Path=/; HttpOnly; Secure; SameSite=Lax';
    const cleared = 'factory_session=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax';
    const saved = `factory_session=valid_session-1; Max-Age=34560000; ${attributes}`;
    for (const [cookieMaxAge, login, renewal] of [
      [undefined, `factory_session=valid_session-1; ${attributes}`, undefined],
      [DESKTOP_SESSION_COOKIE_MAX_AGE, saved, saved],
    ] as const) {
      const { app } = await buildGuardedApp(HTTPS_ORIGIN, cookieMaxAge);
      try {
        const cookieFrom = async (url: string) =>
          (await app.inject({ method: 'POST', url, payload: { sid: 'valid_session-1' } })).headers['set-cookie'];
        expect(await cookieFrom('/login')).toBe(login);
        expect(await cookieFrom('/renew')).toBe(renewal);
        expect(await cookieFrom('/logout')).toBe(cleared);
      } finally {
        await app.close();
      }
    }
  });

  it('enforces 401 AUTH_REQUIRED on requireSession and requireRead when anonymous or session expired', async () => {
    const { app } = await buildGuardedApp();
    try {
      const noCookieSession = await app.inject({ method: 'GET', url: '/session-only' });
      expect(noCookieSession.statusCode).toBe(401);
      expect(noCookieSession.json().code).toBe('AUTH_REQUIRED');

      const hasSession = await app.inject({
        method: 'GET',
        url: '/session-only',
        headers: { cookie: `${SESSION_COOKIE_NAME}=anon-sid` },
      });
      expect(hasSession.statusCode).toBe(200);
      expect(hasSession.json()).toEqual({ sessionId: 'anon-sid' });

      const anonRead = await app.inject({
        method: 'GET',
        url: '/read',
        headers: { cookie: `${SESSION_COOKIE_NAME}=anon-sid` },
      });
      expect(anonRead.statusCode).toBe(401);
      expect(anonRead.json().code).toBe('AUTH_REQUIRED');

      const ownerRead = await app.inject({
        method: 'GET',
        url: '/read',
        headers: { cookie: `${SESSION_COOKIE_NAME}=owner-sid` },
      });
      expect(ownerRead.statusCode).toBe(200);
      expect(ownerRead.json()).toEqual({ requester: { id: 'user-owner' }, sessionId: 'owner-sid' });
    } finally {
      await app.close();
    }
  });

  it('rejects requireWrite with 401 AUTH_REQUIRED without a session, 403 CSRF_INVALID on bad Origin/CSRF, and 401 AUTH_REQUIRED on anonymous pre-sessions', async () => {
    const { app, resolveRequester } = await buildGuardedApp();
    try {
      const noSession = await app.inject({
        method: 'POST',
        url: '/write',
        headers: { origin: HTTPS_ORIGIN, 'x-csrf-token': 'csrf-ok' },
      });
      expect(noSession.statusCode).toBe(401);
      expect(noSession.json().code).toBe('AUTH_REQUIRED');

      for (const headers of [
        { cookie: `${SESSION_COOKIE_NAME}=owner-sid`, 'x-csrf-token': 'csrf-ok' },
        { cookie: `${SESSION_COOKIE_NAME}=owner-sid`, origin: 'https://evil.example', 'x-csrf-token': 'csrf-ok' },
        { cookie: `${SESSION_COOKIE_NAME}=owner-sid`, origin: HTTPS_ORIGIN },
        { cookie: `${SESSION_COOKIE_NAME}=owner-sid`, origin: HTTPS_ORIGIN, 'x-csrf-token': '' },
        { cookie: `${SESSION_COOKIE_NAME}=owner-sid`, origin: HTTPS_ORIGIN, 'x-csrf-token': 'wrong-token' },
      ]) {
        const res = await app.inject({ method: 'POST', url: '/write', headers });
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe('CSRF_INVALID');
      }
      // Never resolves the principal when Origin/CSRF fails.
      expect(resolveRequester).not.toHaveBeenCalled();

      // Pre-auth CSRF endpoint succeeds for an anonymous pre-session with valid Origin + CSRF:
      const preAuth = await app.inject({
        method: 'POST',
        url: '/pre-auth',
        headers: { cookie: `${SESSION_COOKIE_NAME}=anon-sid`, origin: HTTPS_ORIGIN, 'x-csrf-token': 'csrf-ok' },
      });
      expect(preAuth.statusCode).toBe(200);
      expect(preAuth.json()).toEqual({ sessionId: 'anon-sid' });

      // Authenticated write still rejects an anonymous pre-session with 401 AUTH_REQUIRED:
      const anonWrite = await app.inject({
        method: 'POST',
        url: '/write',
        headers: { cookie: `${SESSION_COOKIE_NAME}=anon-sid`, origin: HTTPS_ORIGIN, 'x-csrf-token': 'csrf-ok' },
      });
      expect(anonWrite.statusCode).toBe(401);
      expect(anonWrite.json().code).toBe('AUTH_REQUIRED');

      const ownerWrite = await app.inject({
        method: 'POST',
        url: '/write',
        headers: { cookie: `${SESSION_COOKIE_NAME}=owner-sid`, origin: HTTPS_ORIGIN, 'x-csrf-token': 'csrf-ok' },
      });
      expect(ownerWrite.statusCode).toBe(200);
      expect(ownerWrite.json()).toEqual({ requester: { id: 'user-owner' }, sessionId: 'owner-sid' });
    } finally {
      await app.close();
    }
  });
});
