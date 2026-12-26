import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, HTTPMethods } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { openManagementRuntime } from './composition/management-runtime.js';
import { listRoutes, type RouteAccess } from './http/access.js';
import { openMigratedFileTestDb } from './persistence/test-db.test-helper.js';

const origin = 'https://factory.example';

// The server lets anyone call these. Pairing and telemetry then refuse strangers by rules of their own.
// A new one belongs here only if a stranger really may use it.
const publicRoutes = [
  'GET /api/auth/csrf',
  'GET /api/auth/github/hosts',
  'GET /api/authorization/flows',
  'GET /api/build',
  'GET /api/setup/status',
  'GET /api/telemetry/config',
  'GET /assets/*',
  'GET /healthz',
  'HEAD /api/build',
  'HEAD /assets/*',
  'HEAD /healthz',
  'POST /api/setup/pair',
  'POST /api/telemetry/ingest',
];

// These work with a session that anyone can get, because signing in comes before being signed in.
const sessionRoutes = [
  'DELETE /api/authorization/flows/:id',
  'GET /api/authorization/flows/:id',
  'GET /auth/:provider/callback',
  'POST /api/auth/:provider/start',
  'POST /api/authorization/flows',
  'POST /api/authorization/flows/:id/complete',
];

const cleanups: (() => unknown)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

/** The app as `main.ts` builds it, with every optional route. */
async function openFactory(githubClientId?: string, hosted = false): Promise<FastifyInstance> {
  const root = mkdtempSync(join(tmpdir(), 'factory-every-route-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'web', 'assets'), { recursive: true });
  writeFileSync(join(root, 'web', 'index.html'), '<p>portal</p>');
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  cleanups.push(() => db.close());
  const management = openManagementRuntime(db, root, {
    publicOrigin: origin, githubClientId, update: { kind: 'web', version: '0.1.0' },
  });
  cleanups.push(() => management.close());
  const factory = await buildApp({
    db,
    staticRoot: join(root, 'web'),
    build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
    portal: management.portal,
    management: { ...management, nativeSetup: hosted ? undefined : true },
  });
  cleanups.push(() => factory.close());
  return factory;
}

const routesAt = (factory: FastifyInstance, level: RouteAccess) => listRoutes(factory).filter(({ access }) => access === level);
const names = (routes: ReturnType<typeof routesAt>) => routes.map(({ method, url }) => `${method} ${url}`).sort();
const isChange = ({ method }: { readonly method: string }) => !['GET', 'HEAD'].includes(method);
const call = (factory: FastifyInstance, method: string, url: string, headers = {}, payload?: object) =>
  factory.inject({ method: method as HTTPMethods & 'GET', url: url.replaceAll(/:\w+/g, 'x'), headers, ...(payload && { payload }) });

/** What a browser sends once it has opened the portal, without signing in. */
async function visitor(): Promise<Record<string, string>> {
  const visit = await app.inject('/api/auth/csrf');
  return { origin, cookie: String(visit.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': visit.json().csrfToken };
}

let app: FastifyInstance;
beforeAll(async () => { app = await openFactory('factory-client'); });

it('performs desktop actions only in the desktop app', async () => {
  const actions = (factory: FastifyInstance) => names([...listRoutes(factory)]).filter((name) => name.includes('/api/desktop/'));
  expect(actions(app)).toEqual([
    'GET /api/desktop/settings', 'GET /api/desktop/update', 'POST /api/desktop/reveal', 'POST /api/desktop/update',
    'PUT /api/desktop/settings',
  ]);
  expect(actions(await openFactory('factory-client', true))).toEqual([]);
});

it('lets strangers call only the public routes', async () => {
  expect(names(routesAt(app, 'public'))).toEqual(publicRoutes);
  expect(names(routesAt(app, 'session'))).toEqual(sessionRoutes);
  expect(routesAt(app, 'owner').length).toBeGreaterThan(110);
  expect(names(routesAt(app, 'owner'))).toEqual(expect.arrayContaining(['GET /api/updates', 'POST /api/updates/check']));

  const withoutSignIn = await openFactory();
  expect(publicRoutes).toEqual(expect.arrayContaining(names(routesAt(withoutSignIn, 'public'))));
  expect(sessionRoutes).toEqual(expect.arrayContaining(names(routesAt(withoutSignIn, 'session'))));

  for (const factory of [app, withoutSignIn]) {
    for (const { method, url } of [...routesAt(factory, 'session'), ...routesAt(factory, 'owner')]) {
      expect((await call(factory, method, url)).statusCode, `${method} ${url}`).toBe(401);
    }
  }
});

it('asks for a token before every change', async () => {
  const changes = [...routesAt(app, 'session'), ...routesAt(app, 'owner')].filter(isChange);
  expect(changes.length).toBeGreaterThan(60);
  for (const { method, url } of changes) {
    const reply = await call(app, method, url, { origin, cookie: 'factory_session=well-formed' });
    expect(reply.statusCode, `${method} ${url}`).toBe(403);
  }
});

it("doesn't let a browser use the owner's routes before it signs in", async () => {
  const headers = await visitor();
  for (const { method, url } of routesAt(app, 'owner')) {
    expect((await call(app, method, url, headers)).statusCode, `${method} ${url}`).toBe(401);
  }
});

it('takes only small bodies from someone who has not signed in', async () => {
  const headers = await visitor();
  const changes = [...routesAt(app, 'public'), ...routesAt(app, 'session')].filter(isChange);
  for (const { method, url } of [...changes, { method: 'POST', url: '/api/missing' }]) {
    const reply = await call(app, method, url, headers, { text: 'a'.repeat(100_000) });
    // Fastify closes the connection when it stops reading a body.
    expect(reply.headers.connection, `${method} ${url}`).toBe('close');
  }
});
