import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { logs } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChildProcessLike } from '../../slices/runners/module.js';
import { openCredentialVault } from '../../slices/identity/credentials.js';
import { createRegistry } from '../../slices/identity/github-hosts.js';
import { migrate } from '../persistence/migrations.js';
import { openDatabase } from '../persistence/open.js';
import { ManagementVaultError, openManagementRuntime } from './management-runtime.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'factory-runtime-'));
  const db = openDatabase(join(root, 'factory.sqlite'));
  migrate(db);
  cleanups.push(() => {
    if (db.open) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, db };
}

it('propagates hosted key/vault errors directly and wraps native loadVaultKey failures', () => {
  const { root, db } = workspace();
  const publicOrigin = 'https://factory.example';

  // Native loadVaultKey throwing wraps in ManagementVaultError
  expect(() => openManagementRuntime(db, root, {
    publicOrigin,
    loadVaultKey: () => { throw new Error('keychain locked'); },
  })).toThrow(ManagementVaultError);

  // Hosted key file invalid rethrows original error directly
  writeFileSync(join(root, 'management-vault.key'), 'too-short', { mode: 0o600 });
  expect(() => openManagementRuntime(db, root, { publicOrigin }))
    .toThrow('Credential encryption key must contain 32 bytes.');

  // Hosted key mismatch against existing vault rethrows original openCredentialVault error
  writeFileSync(join(root, 'management-vault.key'), Buffer.alloc(32, 1));
  openCredentialVault(join(root, 'credentials.sqlite'), Buffer.alloc(32, 2)).close();
  expect(() => openManagementRuntime(db, root, { publicOrigin })).toThrow();

  // Native loadVaultKey mismatch against existing vault wraps in ManagementVaultError
  expect(() => openManagementRuntime(db, root, {
    publicOrigin,
    loadVaultKey: () => Buffer.alloc(32, 1),
  })).toThrow(ManagementVaultError);
});

it('resolves Copilot tokens for skill generation through the configured identity service', async () => {
  const { root, db } = workspace();
  const runtime = openManagementRuntime(db, root, {
    publicOrigin: 'https://factory.example',
    githubClientId: 'client-1',
    inspectCopilot: async () => ({ models: [], quota: null, credits: null }),
  });
  try {
    db.exec(`
      INSERT INTO users VALUES ('owner');
      INSERT INTO identities (id,user_id,provider,issuer,subject)
        VALUES ('owner-id','owner','github','github.com','42');
    `);
    await expect(runtime.generateSkill!({ id: 'owner' }, 'Help review PRs.'))
      .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

    const binding = createRegistry([{
      hostname: 'github.com', label: 'GitHub', deviceClientId: 'client-1', copilotEnabled: true,
    }]).registration('github.com', 'copilot').binding;
    db.prepare(`
      INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('copilot-grant','owner','owner-id','github.com','copilot',?,'missing-vault-ref')
    `).run(binding);
    db.exec("INSERT INTO copilot_defaults (user_id,account_id) VALUES ('owner','copilot-grant')");

    await expect(runtime.generateSkill!({ id: 'owner' }, 'Help review PRs.'))
      .rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
  } finally {
    await runtime.close();
  }
});

it('forwards fetch calls without an explicit signal and handles syncConnection errors safely', async () => {
  const { root, db } = workspace();
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({
    device_code: 'd1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device',
    expires_in: 900, interval: 5,
  }));
  const runtime = openManagementRuntime(db, root, {
    publicOrigin: 'https://factory.example',
    githubClientId: 'client-1',
  }, fetcher);
  try {
    // Calling syncConnection for a nonexistent connection swallows rejection cleanly
    expect(runtime.syncConnection).toBeDefined();
    runtime.syncConnection!({ id: 'missing-user' }, 'missing-connection');
    await Promise.resolve();
    await Promise.resolve();

    // Exercise fetchWhileOpen when caller does not pass options.signal
    const { sessionId } = runtime.setup.preSession();
    const { code } = runtime.setup.issueCode();
    runtime.setup.pair(sessionId!, code);
    await runtime.authorization!.start(sessionId!, { intent: 'sign_in', hostId: 'github.com' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  } finally {
    await runtime.close();
  }
});

it('skips overlapping authorization polls and logs worker errors when polling fails', async () => {
  vi.useFakeTimers();
  const { root, db } = workspace();
  const releasePoll = Promise.withResolvers<Response>();
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({
      device_code: 'd1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device',
      expires_in: 900, interval: 5,
    }))
    .mockImplementationOnce(() => releasePoll.promise);

  const runtime = openManagementRuntime(db, root, {
    publicOrigin: 'https://factory.example',
    githubClientId: 'client-1',
  }, fetcher);
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  try {
    const { sessionId } = runtime.setup.preSession();
    const { code } = runtime.setup.issueCode();
    runtime.setup.pair(sessionId!, code);
    const flow = await runtime.authorization!.start(sessionId!, { intent: 'sign_in', hostId: 'github.com' });
    db.prepare('UPDATE management_flows SET next_poll=0 WHERE id=?').run(flow.flowId);

    runtime.start();
    // First tick starts pollNext (which hangs on releasePoll)
    await vi.advanceTimersByTimeAsync(1_000);
    // Second tick while first is still pending -> hits `if (pending) return;`
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetcher).toHaveBeenCalledTimes(2);

    releasePoll.resolve(Response.json({ error: 'authorization_pending' }));
    await Promise.resolve();
    await Promise.resolve();

    // Close DB so next pollNext rejects and the worker failure logger runs.
    db.close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'ERROR',
      body: 'OPERATION_FAILED',
      attributes: expect.objectContaining({ 'error.code': 'AUTHORIZATION_WORKER_FAILED' }),
    }));
  } finally {
    logs.disable();
    await runtime.close();
  }
});

it('routes BYOC gateway diagnostics through structured OTel logEvent without console output', async () => {
  const { root, db } = workspace();
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child: ChildProcessLike = {
    stdin,
    stdout,
    stderr,
    exitCode: null,
    kill: () => true,
    on(event, listener) {
      emitter.on(event, listener);
      return this;
    },
  };
  stdin.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (text.includes('"shutdown"')) {
      queueMicrotask(() => {
        emitter.emit('exit', 0, null);
        emitter.emit('close', 0, null);
      });
    }
  });

  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const runtime = openManagementRuntime(db, root, {
    publicOrigin: 'https://factory.example',
    githubClientId: 'client-1',
    gatewayBin: process.execPath,
    gatewaySpawn: () => child,
  });
  try {
    runtime.start();
    stdout.write('{malformed-json\n');
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'WARN',
      body: 'BYOC_GATEWAY_MALFORMED_STDOUT',
      attributes: expect.objectContaining({ 'byoc.event': 'malformed_json' }),
    }));
    expect(runtime.portal?.slices.runs?.answerQuestion).toBeDefined();
    expect(runtime.stores?.runLoadouts).toBeDefined();
  } finally {
    consoleWarn.mockRestore();
    logs.disable();
    await runtime.close();
  }
});
