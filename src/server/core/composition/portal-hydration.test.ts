import { randomBytes } from 'node:crypto';
import { logs } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import SQLite from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { migrate } from '../persistence/migrations.js';
import type { CredentialVault } from '../../slices/identity/credentials.js';
import { createRegistry } from '../../slices/identity/github-hosts.js';
import { createConfiguredPortal } from './portal.js';

const fake = vi.hoisted(() => ({
  hydrate: vi.fn(),
  recover: vi.fn(),
  runNext: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  fetcher: undefined as typeof fetch | undefined,
  catalog: undefined as unknown,
}));
vi.mock('../../slices/runs/module.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../slices/runs/module.js')>();
  return {
    ...actual,
    createRuns: (opts: { fetcher: typeof fetch; catalog?: unknown }) => {
      fake.fetcher = opts.fetcher;
      fake.catalog = opts.catalog;
      return {
        port: {}, hydrateCosts: fake.hydrate, recoverInterrupted: fake.recover, runNext: fake.runNext, close: fake.close,
      };
    },
  };
});

it('serves readiness while startup hydration is waiting, and starts only one pass', async () => {
  const pending = Promise.withResolvers<void>();
  const db = new SQLite(':memory:');
  migrate(db);
  const innerFetch = vi.fn<typeof fetch>(async () => Response.json({}));
  fake.hydrate.mockImplementation(async (signal: AbortSignal, wrap: (s: AbortSignal, fn: () => Promise<void>) => Promise<void>) => {
    await wrap(signal, async () => {
      await fake.fetcher?.('https://api.github.com/rate_limit');
    });
    return pending.promise;
  });
  const registry = createRegistry([{
    hostname: 'github.com', label: 'GitHub', deviceClientId: 'test-app', copilotEnabled: true,
  }]);
  const vault: CredentialVault = { get: () => null, put: () => 'unused', delete: () => {}, close: () => {} };
  const auth = createConfiguredPortal(db, { origin: 'https://factory.example', registry },
    vault, randomBytes(32), innerFetch, async () => ({ models: [], quota: [], credits: null }), undefined,
    { settings: () => ({ mode: 'all' }) });
  const app = await buildApp({ db, portal: auth.portal, staticRoot: 'node_modules/playwright-core/lib/vite/traceViewer',
    build: { revision: null, builtAt: null, runUrl: null } });
  try {
    expect(fake.catalog).toBeDefined();
    auth.start();
    auth.start();
    await vi.waitFor(() => expect(fake.hydrate).toHaveBeenCalledOnce());
    expect(innerFetch).toHaveBeenCalledWith('https://api.github.com/rate_limit', expect.objectContaining({ signal: expect.any(AbortSignal) }));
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

it('cancels pending startup hydration on immediate stop and logs safe errors when hydration rejects', async () => {
  const db = new SQLite(':memory:');
  migrate(db);
  const registry = createRegistry([{
    hostname: 'github.com', label: 'GitHub', deviceClientId: 'test-app', copilotEnabled: true,
  }]);
  const vault: CredentialVault = { get: () => null, put: () => 'unused', delete: () => {}, close: () => {} };
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  const cancelled = createConfiguredPortal(db, { origin: 'https://factory.example', registry },
    vault, randomBytes(32), fetch, undefined, undefined, { settings: () => ({ mode: 'all' }) });
  const failing = createConfiguredPortal(db, { origin: 'https://factory.example', registry },
    vault, randomBytes(32), fetch, undefined, undefined, { settings: () => ({ mode: 'all' }) });
  try {
    cancelled.start();
    cancelled.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fake.hydrate).not.toHaveBeenCalled();

    fake.hydrate.mockRejectedValueOnce(new Error('private upstream token'));
    failing.start();
    await vi.waitFor(() => expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'ERROR',
      body: 'OPERATION_FAILED',
      attributes: expect.objectContaining({ 'error.code': 'HYDRATION_FAILED' }),
    })));
  } finally {
    logs.disable();
    await cancelled.close();
    await failing.close();
    db.close();
    vi.clearAllMocks();
  }
});
