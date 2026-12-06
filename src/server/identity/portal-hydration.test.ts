import { randomBytes } from 'node:crypto';
import SQLite from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../build-app.js';
import { migrate } from '../persistence/migrations.js';
import type { CredentialVault } from './credentials.js';
import { createRegistry } from './github-hosts.js';
import { createConfiguredPortal } from './portal.js';

const fake = vi.hoisted(() => ({
  hydrate: vi.fn(),
  recover: vi.fn(),
  runNext: vi.fn(async () => {}),
}));
vi.mock('../runs/module.js', () => ({
  createRuns: () => ({ port: {}, hydrateCosts: fake.hydrate, recoverInterrupted: fake.recover, runNext: fake.runNext }),
}));

it('serves readiness while startup hydration is waiting, and starts only one pass', async () => {
  const pending = Promise.withResolvers<void>();
  const db = new SQLite(':memory:');
  migrate(db);
  fake.hydrate.mockImplementation(() => pending.promise);
  const registry = createRegistry([{
    hostname: 'github.com', label: 'GitHub', deviceClientId: 'test-app', copilotEnabled: true,
  }]);
  const vault: CredentialVault = { get: () => null, put: () => 'unused', delete: () => {}, close: () => {} };
  const auth = createConfiguredPortal(db, { origin: 'https://factory.example', registry },
    vault, randomBytes(32), fetch, undefined, undefined,
    { settings: () => ({ mode: 'all' }) });
  const app = await buildApp({ db, portal: auth.portal, staticRoot: 'node_modules/playwright-core/lib/vite/traceViewer',
    build: { revision: null, builtAt: null, runUrl: null } });
  try {
    auth.start();
    auth.start();
    await vi.waitFor(() => expect(fake.hydrate).toHaveBeenCalledOnce());
    const response = await app.inject({ url: '/healthz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    expect(fake.hydrate).toHaveReturnedTimes(1);
    expect(fake.recover).toHaveBeenCalledOnce();
  } finally {
    pending.resolve();
    await app.close();
    await auth.close();
    db.close();
    vi.clearAllMocks();
  }
});
