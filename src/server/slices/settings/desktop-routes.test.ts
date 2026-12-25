import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { registerDesktopRoutes } from './desktop-routes.js';

const origin = 'https://factory.localhost';
const signedIn = { cookie: 'factory_session=session', origin, 'x-csrf-token': 'csrf' };
let app: ReturnType<typeof Fastify>;

beforeEach(() => {
  app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  registerDesktopRoutes(app, {
    guards: createSessionGuards({ origin, resolveRequester: (sid) => ({ id: sid }), verifyCsrf: (_sid, token) => token === 'csrf' }),
    assertOwner: ({ id }) => { if (id !== 'session') throw new ApiFailure('ACCESS_DENIED'); },
    workspace: (_requester, runId) => ({
      r1: { path: '/data/workspaces/r1' }, gone: { reasonCode: 'WORKSPACE_GONE' as const },
      elsewhere: { reasonCode: 'WORKSPACE_ELSEWHERE' as const }, early: { reasonCode: 'WORKSPACE_NOT_READY' as const },
    })[runId] ?? null,
  });
});
afterEach(() => app.close());

const send = (method: 'GET' | 'PUT' | 'POST', url: string, payload?: object, headers: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...signedIn, ...headers }, ...(payload && { payload }) });

it.each([
  ['GET', '/api/desktop/settings', undefined, 'settings.read', {}],
  ['PUT', '/api/desktop/settings', { keepAwake: false }, 'settings.write', { keepAwake: false }],
  ['POST', '/api/desktop/reveal', { target: 'workspace', runId: 'r1' }, 'reveal', { target: 'workspace', path: '/data/workspaces/r1' }],
  ['POST', '/api/desktop/reveal', { target: 'saved', id: 'file-7' }, 'reveal', { target: 'saved', id: 'file-7' }],
  ['POST', '/api/desktop/reveal', { target: 'logs' }, 'reveal', { target: 'logs' }],
] as const)('answers %s %s with the exact action, marked for the app', async (method, url, body, type, data) => {
  const response = await send(method, url, body);
  expect(response.statusCode).toBe(200);
  expect(response.headers['x-factory-desktop-action']).toBe('1');
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.json()).toEqual({ v: 1, type, data });
});

it.each([
  ['nobody signed in', { cookie: '' }, { target: 'data' }, 401],
  ['someone else', { cookie: 'factory_session=other' }, { target: 'data' }, 403],
  ['no CSRF token', { 'x-csrf-token': '' }, { target: 'data' }, 403],
  ['a path from the page', {}, { target: 'workspace', path: 'C:\\' }, 400],
  ['a workspace that is gone', {}, { target: 'workspace', runId: 'gone' }, 409],
  ['a workspace on another computer', {}, { target: 'workspace', runId: 'elsewhere' }, 409],
  ['a workspace that is not there yet', {}, { target: 'workspace', runId: 'early' }, 409],
  ['a run that does not exist', {}, { target: 'workspace', runId: 'nope' }, 404],
] as const)('refuses %s without a marker', async (_name, headers, body, status) => {
  const response = await send('POST', '/api/desktop/reveal', body, headers);
  expect(response.statusCode).toBe(status);
  expect(response.headers).not.toHaveProperty('x-factory-desktop-action');
});

it('refuses a change that changes nothing or names an unknown setting', async () => {
  for (const change of [{}, { keepAwake: 'no' }, { zoomPercent: 200 }]) {
    expect((await send('PUT', '/api/desktop/settings', change)).statusCode).toBe(400);
  }
});