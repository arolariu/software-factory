import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { createSessionGuards } from '../../core/http/guards.js';
import { problemHandler } from '../../core/http/problems.js';
import { registerInformationRoutes } from './routes.js';

it('guards the information branch against anonymous reads and cross-origin commands', async () => {
  const app = Fastify();
  app.setErrorHandler(problemHandler);
  const guards = createSessionGuards({
    origin: 'https://factory.example', resolveRequester: () => ({ id: 'owner' }), verifyCsrf: () => false,
  });
  registerInformationRoutes(app, guards, undefined);
  const url = '/api/connections/one/repository-information';
  try {
    expect((await app.inject({ url })).statusCode).toBe(401);
    const headers = { cookie: 'factory_session=one', origin: 'https://other.example' };
    expect((await app.inject({ url: `${url}/recheck`, method: 'POST', headers, payload: {} })).statusCode).toBe(403);
  } finally {
    await app.close();
  }
});
