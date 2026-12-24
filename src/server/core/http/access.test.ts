import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { callerOf, guardRoutes, listRoutes } from './access.js';
import { createSessionGuards } from './guards.js';
import { problemHandler } from './problems.js';

const guards = createSessionGuards({
  origin: 'https://factory.example',
  resolveRequester: (sid) => (sid === 'owner' ? { id: 'alice' } : null),
  verifyCsrf: () => false,
});

let app: FastifyInstance;
beforeEach(() => { app = Fastify(); });
afterEach(() => app.close());

it('checks a route that only names its level, and records it', async () => {
  guardRoutes(app, guards);
  app.get('/stream', { config: { access: 'owner' }, errorHandler: problemHandler }, async (request) => callerOf<'owner'>(request));

  expect(listRoutes(app)).toContainEqual({ method: 'GET', url: '/stream', access: 'owner' });
  expect((await app.inject('/stream')).statusCode).toBe(401);
  expect((await app.inject({ url: '/stream', headers: { cookie: 'factory_session=owner' } })).json()).toEqual({
    requester: { id: 'alice' }, sessionId: 'owner',
  });
});

it('checks before the steps that a route brings along', async () => {
  guardRoutes(app, guards);
  const step = vi.fn(async () => {});
  app.post('/notes', { config: { access: 'owner' }, onRequest: step, preHandler: [step], errorHandler: problemHandler }, () => 'saved');
  expect((await app.inject({ method: 'POST', url: '/notes' })).statusCode).toBe(401);
  expect(step).not.toHaveBeenCalled();
});

it('refuses a route that does not say who may call it, also inside a plugin', async () => {
  guardRoutes(app, guards);
  app.get('/build', { config: { access: 'public' } }, () => 'built');
  expect(() => app.get('/open', () => 'hello')).toThrow("GET /open doesn't say who may call it. Give it an access level.");

  app.register(async (plugin) => { plugin.post('/hidden', () => 'hello'); });
  await expect(app.ready()).rejects.toThrow("POST /hidden doesn't say who may call it. Give it an access level.");
});

it('keeps to one set of guards, so that no route is checked by the wrong one', () => {
  guardRoutes(app, guards);
  expect(() => guardRoutes(app, guards)).not.toThrow();
  expect(() => guardRoutes(app, { ...guards })).toThrow('This app already has other guards.');
});
