import cookiePlugin from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  CSRF_HEADER_NAME,
  RAW_SESSION_COOKIE_PATTERN,
  SESSION_COOKIE_NAME,
  SESSION_ID_PATTERN,
} from './constants.js';
import { ApiFailure } from './problems.js';

const registeredCookieApps = new WeakSet<FastifyInstance>();

/**
 * Idempotently registers `@fastify/cookie` at most once on `app`, even when multiple slice route
 * modules mount synchronously before `await app.ready()`.
 */
export function ensureCookiePlugin(app: FastifyInstance): void {
  if (!registeredCookieApps.has(app) && !app.hasReplyDecorator('setCookie')) {
    registeredCookieApps.add(app);
    app.register(cookiePlugin);
  }
}

/** Dependencies required to construct {@link HttpSessionGuards}. */
interface SessionGuardsDeps {
  /** Expected `Origin` header for state-changing requests; `https:` origins also enable `Secure` session cookies. */
  readonly origin: string;
  /** Seconds a browser keeps the session cookie. Without it, the cookie goes when the app closes. */
  readonly cookieMaxAge?: number | undefined;
  /** Resolves the signed-in owner principal for `sid`, or `null` when anonymous/expired. */
  resolveRequester(sid: string): MaybePromise<Requester | null>;
  /** Verifies that `token` matches the CSRF secret bound to `sid`. */
  verifyCsrf(sid: string, token: string): MaybePromise<boolean>;
}

/** Verified portal session and resolved owner principal returned by {@link HttpSessionGuards.requireRead} and {@link HttpSessionGuards.requireWrite}. */
export interface AuthenticatedSession {
  readonly requester: Requester;
  readonly sessionId: string;
}

/** Unified cookie, session, principal, and Origin/CSRF guards shared across portal HTTP route modules. */
export interface HttpSessionGuards {
  /** Extracts a syntactically valid session ID from `factory_session`, or `undefined` when absent/malformed. */
  readSessionId(req: FastifyRequest): string | undefined;
  /** Returns the request's session ID or throws `ApiFailure('AUTH_REQUIRED')` (`401`). */
  requireSession(req: FastifyRequest): string;
  /** Verifies session presence, `Origin`, and `X-CSRF-Token`, returning `sessionId` (supports pre-auth flows). */
  requireCsrf(req: FastifyRequest): Promise<string>;
  /** Writes the `HttpOnly; SameSite=Lax; Path=/` session cookie (`Secure` on `https:` origins). */
  setSessionCookie(reply: FastifyReply, sid: string): void;
  /** Writes the cookie again so it doesn't run out. Does nothing without `cookieMaxAge`. */
  renewSessionCookie(reply: FastifyReply, sid: string): void;
  /** Clears the `factory_session` cookie with matching security attributes. */
  clearSessionCookie(reply: FastifyReply): void;
  /** Resolves the current {@link Requester} when signed in, or `null` when anonymous/expired. */
  optionalRequester(req: FastifyRequest): Promise<Requester | null>;
  /** Requires a signed-in session and returns `{ requester, sessionId }`, throwing `AUTH_REQUIRED` (`401`) otherwise. */
  requireRead(req: FastifyRequest): Promise<AuthenticatedSession>;
  /** Requires a valid session, matching `Origin` + `X-CSRF-Token` (`CSRF_INVALID`), and signed-in `requester` (`AUTH_REQUIRED`). */
  requireWrite(req: FastifyRequest): Promise<AuthenticatedSession>;
}

const sessionCookieOptions = (secure: boolean) =>
  ({ httpOnly: true, secure, sameSite: 'lax', path: '/' }) as const;

/** Extracts a syntactically valid session ID from `factory_session`, or `undefined` when absent/malformed. */
export function readSessionId(req: FastifyRequest): string | undefined {
  const parsedCookies = (req as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies;
  const raw =
    parsedCookies !== undefined
      ? parsedCookies[SESSION_COOKIE_NAME]
      : RAW_SESSION_COOKIE_PATTERN.exec(req.headers.cookie ?? '')?.[1];
  return raw && SESSION_ID_PATTERN.test(raw) ? raw : undefined;
}

/**
 * Writes the `HttpOnly; SameSite=Lax; Path=/` session cookie (`Secure` when `secure` is `true`). A browser saves it for
 * `maxAge` seconds, or without that until it closes.
 */
export function writeSessionCookie(reply: FastifyReply, sid: string, secure: boolean, maxAge?: number): void {
  if (!SESSION_ID_PATTERN.test(sid)) throw new ApiFailure('INTERNAL_ERROR');
  reply.setCookie(SESSION_COOKIE_NAME, sid, { ...sessionCookieOptions(secure), ...(maxAge !== undefined && { maxAge }) });
}

/** Builds unified session cookie and Origin/CSRF request guards bound to `deps.origin`. */
export function createSessionGuards(deps: SessionGuardsDeps): HttpSessionGuards {
  const secure = deps.origin.startsWith('https:');
  const cookieOpts = sessionCookieOptions(secure);

  function requireSession(req: FastifyRequest): string {
    const sid = readSessionId(req);
    if (!sid) throw new ApiFailure('AUTH_REQUIRED');
    return sid;
  }

  async function requireCsrf(req: FastifyRequest): Promise<string> {
    const sid = requireSession(req);
    const token = req.headers[CSRF_HEADER_NAME];
    if (
      req.headers.origin !== deps.origin ||
      typeof token !== 'string' ||
      token.length === 0 ||
      !(await deps.verifyCsrf(sid, token))
    ) {
      throw new ApiFailure('CSRF_INVALID');
    }
    return sid;
  }

  function setSessionCookie(reply: FastifyReply, sid: string): void {
    writeSessionCookie(reply, sid, secure, deps.cookieMaxAge);
  }

  function renewSessionCookie(reply: FastifyReply, sid: string): void {
    if (deps.cookieMaxAge !== undefined) setSessionCookie(reply, sid);
  }

  function clearSessionCookie(reply: FastifyReply): void {
    reply.clearCookie(SESSION_COOKIE_NAME, cookieOpts);
  }

  async function optionalRequester(req: FastifyRequest): Promise<Requester | null> {
    const sid = readSessionId(req);
    return sid ? await deps.resolveRequester(sid) : null;
  }

  async function requireRead(req: FastifyRequest): Promise<AuthenticatedSession> {
    const sid = requireSession(req);
    const requester = await deps.resolveRequester(sid);
    if (!requester) throw new ApiFailure('AUTH_REQUIRED');
    return { requester, sessionId: sid };
  }

  async function requireWrite(req: FastifyRequest): Promise<AuthenticatedSession> {
    const sid = await requireCsrf(req);
    const requester = await deps.resolveRequester(sid);
    if (!requester) throw new ApiFailure('AUTH_REQUIRED');
    return { requester, sessionId: sid };
  }

  return {
    readSessionId,
    requireSession,
    requireCsrf,
    setSessionCookie,
    renewSessionCookie,
    clearSessionCookie,
    optionalRequester,
    requireRead,
    requireWrite,
  };
}
