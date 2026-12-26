import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { createSessionGuards } from '../../core/http/guards.js';
import { problemHandler } from '../../core/http/problems.js';
import { registerInformationRoutes } from './routes.js';
import { evaluationFixture } from './evaluation.test-helper.js';

it('binds the authenticated command to the observed source and does not publish on reads or rechecks', async () => {
  const { service, owner, connectionId, state } = await evaluationFixture();
  const app = Fastify();
  app.setErrorHandler(problemHandler);
  const origin = 'https://factory.example';
  const guards = createSessionGuards({ origin, resolveRequester: () => owner, verifyCsrf: () => true });
  registerInformationRoutes(app, guards, service);
  const headers = { cookie: 'factory_session=one', origin, 'x-csrf-token': 'fixture' };
  const url = `/api/connections/${connectionId}/repository-information`;
  try {
    const before = await app.inject({ url, headers });
    expect(before.statusCode).toBe(200);
    expect((await app.inject({ url: `${url}/recheck`, method: 'POST', headers, payload: {} })).statusCode).toBe(200);
    expect(state.writes).toBe(0);
    const command = { requestId: 'first', action: 'index', generation: state.generation,
      expectedHead: null, expectedSource: before.json().source };
    const start = await app.inject({ url: `${url}/operations`, method: 'POST', headers, payload: command });
    expect(start.json()).toMatchObject({ state: 'current', head: state.head, phase: 'idle' });
    const cancel = await app.inject({ url: `${url}/operations/first/cancel`, method: 'POST', headers, payload: {} });
    expect(cancel.statusCode).toBeGreaterThanOrEqual(400);
    expect(state.writes).toBe(1);
  } finally { await app.close(); }
});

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
