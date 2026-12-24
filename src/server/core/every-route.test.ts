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

// Anyone can call these. A new one belongs here only if a stranger really may use it.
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
  const management = openManagementRuntime(db, root, { publicOrigin: origin, githubClientId });
  cleanups.push(() => management.close());
  const factory = await buildApp({
    db,
    staticRoot: join(root, 'web'),
    build: { revision: null, builtAt: null, runUrl: null },
    portal: management.portal,
    management: { ...management, nativeSetup: hosted ? undefined : true },
  });
  cleanups.push(() => factory.close());
  return factory;
}

const routesAt = (factory: FastifyInstance, level: RouteAccess) => listRoutes(factory).filter(({ access }) => access === level);
const names = (routes: ReturnType<typeof routesAt>) => routes.map(({ method, url }) => `${method} ${url}`).sort();
const call = (factory: FastifyInstance, method: string, url: string, headers = {}) =>
  factory.inject({ method: method as HTTPMethods & 'GET', url: url.replaceAll(/:\w+/g, 'x'), headers });

let app: FastifyInstance;
beforeAll(async () => { app = await openFactory('factory-client'); });

it('performs desktop actions only in the desktop app', async () => {
  const actions = (factory: FastifyInstance) => names([...listRoutes(factory)]).filter((name) => name.includes('/api/desktop/'));
  expect(actions(app)).toEqual(['GET /api/desktop/settings', 'POST /api/desktop/reveal', 'PUT /api/desktop/settings']);
  expect(actions(await openFactory('factory-client', true))).toEqual([]);
});

it('lets strangers call only the public routes', async () => {
  expect(names(routesAt(app, 'public'))).toEqual(publicRoutes);
  expect(names(routesAt(app, 'session'))).toEqual(sessionRoutes);
  expect(routesAt(app, 'owner').length).toBeGreaterThan(110);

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
  const changes = [...routesAt(app, 'session'), ...routesAt(app, 'owner')].filter(({ method }) => !['GET', 'HEAD'].includes(method));
  expect(changes.length).toBeGreaterThan(60);
  for (const { method, url } of changes) {
    const reply = await call(app, method, url, { origin, cookie: 'factory_session=well-formed' });
    expect(reply.statusCode, `${method} ${url}`).toBe(403);
  }
});

it("doesn't let a browser use the owner's routes before it signs in", async () => {
  const visit = await app.inject('/api/auth/csrf');
  const headers = { origin, cookie: String(visit.headers['set-cookie']).split(';')[0], 'x-csrf-token': visit.json().csrfToken };
  for (const { method, url } of routesAt(app, 'owner')) {
    expect((await call(app, method, url, headers)).statusCode, `${method} ${url}`).toBe(401);
  }
});
