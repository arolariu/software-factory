import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { onlyForHost } from './host.js';

const hosted = 'https://factory.example';
const local = 'http://127.0.0.1:3000';
const pageVisit = { accept: 'text/html', 'sec-fetch-mode': 'navigate' };

let app: FastifyInstance;
afterEach(() => app.close());

function factoryAt(publicOrigin: string) {
  app = Fastify();
  app.addHook('onRequest', onlyForHost(publicOrigin));
  app.get('/healthz', () => 'ok');
  app.get('/*', () => 'answered');
  return app;
}

// Only the name counts, because it is what a page elsewhere would have to change to reach the factory.
it.each([
  [hosted, 'factory.example', '/api/me', 200],
  [hosted, 'factory.example:8443', '/api/me', 200],
  [hosted, 'FACTORY.EXAMPLE', '/api/me', 200],
  [hosted, 'evil.example', '/api/me', 421],
  [hosted, 'factory.example.evil.example', '/api/me', 421],
  [hosted, '127.0.0.1:3000', '/api/me', 421],
  [hosted, 'not a host', '/api/me', 421],
  [hosted, 'localhost', '/healthz?probe=1', 200],
  [local, '127.0.0.1:4000', '/api/me', 200],
  [local, 'localhost:3000', '/api/me', 421],
])('at %s, a request for %s%s gets %i', async (publicOrigin, host, url, status) => {
  expect((await factoryAt(publicOrigin).inject({ url, headers: { host } })).statusCode).toBe(status);
});

it('sends a page visit from another local name to the right address, but no other', async () => {
  const visit = (host: string, url: string) => app.inject({ url, headers: { ...pageVisit, host } });
  factoryAt(local);
  for (const host of ['localhost:3000', '[::1]:3000']) {
    const reply = await visit(host, '/issues?repo=1');
    expect([reply.statusCode, reply.headers.location]).toEqual([307, 'http://127.0.0.1:3000/issues?repo=1']);
  }
  // It can't be used to send someone to another site.
  expect((await visit('localhost:3000', '//evil/issues')).headers.location).toBe('http://127.0.0.1:3000//evil/issues');

  const refused = await visit('evil.example', '/issues');
  expect(refused.statusCode).toBe(421);
  expect(refused.json()).toMatchObject({
    code: 'HOST_NOT_ALLOWED', title: 'Open the factory at its public address, or set the proxy to keep the host name',
  });
  await app.close();

  factoryAt(hosted);
  expect((await visit('localhost:3000', '/issues')).statusCode).toBe(421);
});
