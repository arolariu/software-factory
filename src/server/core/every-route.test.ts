import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, HTTPMethods } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { openManagementRuntime } from './composition/management-runtime.js';
import { listRoutes } from './http/access.js';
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
  'POST /api/setup/pair',
  'POST /api/telemetry/ingest',
];

let app: FastifyInstance;
let close: () => Promise<void>;

// The app as `main.ts` builds it, with every optional route.
beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-every-route-'));
  mkdirSync(join(root, 'web', 'assets'), { recursive: true });
  writeFileSync(join(root, 'web', 'index.html'), '<p>portal</p>');
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  const management = openManagementRuntime(db, root, { publicOrigin: origin, githubClientId: 'factory-client' });
  app = await buildApp({
    db,
    staticRoot: join(root, 'web'),
    build: { revision: null, builtAt: null, runUrl: null },
    portal: management.portal,
    management: { ...management, nativeSetup: true },
  });
  close = async () => {
    await app.close();
    await management.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
});
afterAll(() => close());

const protectedRoutes = () => listRoutes(app).filter(({ method, access }) => method !== 'HEAD' && access !== 'public');
const call = (method: string, url: string, headers = {}) =>
  app.inject({ method: method as HTTPMethods & 'GET', url: url.replaceAll(/:\w+/g, 'x'), headers });

it('lets strangers call only the public routes', async () => {
  const open = listRoutes(app).filter(({ method, access }) => method !== 'HEAD' && access === 'public');
  expect(open.map(({ method, url }) => `${method} ${url}`).sort()).toEqual(publicRoutes);
  expect(protectedRoutes().length).toBeGreaterThan(120);
  for (const { method, url } of protectedRoutes()) {
    expect((await call(method, url)).statusCode, `${method} ${url}`).toBe(401);
  }
});

it('asks for a token before every change', async () => {
  const changes = protectedRoutes().filter(({ method }) => method !== 'GET');
  expect(changes.length).toBeGreaterThan(60);
  for (const { method, url } of changes) {
    const reply = await call(method, url, { origin, cookie: 'factory_session=well-formed' });
    expect(reply.statusCode, `${method} ${url}`).toBe(403);
  }
});
