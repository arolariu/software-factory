import Fastify from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { callerOf, routeAccess } from './access.js';
import { createSessionGuards } from './guards.js';

const app = Fastify();
afterEach(() => app.close());

it('checks a route that is added without the builder, and records its level', async () => {
  const guards = createSessionGuards({
    origin: 'https://factory.example',
    resolveRequester: (sid) => (sid === 'owner' ? { id: 'alice' } : null),
    verifyCsrf: () => false,
  });
  app.get('/stream', routeAccess('owner', 'GET', guards), async (request) => ({
    caller: callerOf<'owner'>(request), access: request.routeOptions.config.access,
  }));

  expect((await app.inject('/stream')).statusCode).toBe(401);
  expect((await app.inject({ url: '/stream', headers: { cookie: 'factory_session=owner' } })).json()).toEqual({
    caller: { requester: { id: 'alice' }, sessionId: 'owner' }, access: 'owner',
  });
});
