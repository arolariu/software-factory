import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { callerOf, listRoutes, requireRouteAccess, routeAccess } from './access.js';
import { createSessionGuards } from './guards.js';
import { sendProblem } from './problems.js';

let app: FastifyInstance;
beforeEach(() => { app = Fastify(); });
afterEach(() => app.close());

it('checks a route that is added without the builder, and records its level', async () => {
  const guards = createSessionGuards({
    origin: 'https://factory.example',
    resolveRequester: (sid) => (sid === 'owner' ? { id: 'alice' } : null),
    verifyCsrf: () => false,
  });
  app.get('/stream', { ...routeAccess('owner', 'GET', guards), errorHandler: sendProblem }, async (request) => ({
    caller: callerOf<'owner'>(request), access: request.routeOptions.config.access,
  }));

  expect((await app.inject('/stream')).statusCode).toBe(401);
  expect((await app.inject({ url: '/stream', headers: { cookie: 'factory_session=owner' } })).json()).toEqual({
    caller: { requester: { id: 'alice' }, sessionId: 'owner' }, access: 'owner',
  });
});

it('refuses a route that does not say who may call it, also inside a plugin', async () => {
  requireRouteAccess(app);
  app.get('/build', routeAccess('public', 'GET'), () => 'built');
  expect(listRoutes(app)).toContainEqual({ method: 'GET', url: '/build', access: 'public' });
  expect(() => app.get('/open', () => 'hello')).toThrow("GET /open doesn't say who may call it. Give it an access level.");

  app.register(async (plugin) => { plugin.post('/hidden', () => 'hello'); });
  await expect(app.ready()).rejects.toThrow("POST /hidden doesn't say who may call it. Give it an access level.");
});
