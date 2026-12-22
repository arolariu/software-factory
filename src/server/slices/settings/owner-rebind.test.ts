import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logs } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { expect, it, vi } from 'vitest';
import { openCredentialVault } from '../identity/credentials.js';
import { createRegistry } from '../identity/github-hosts.js';
import { openMigratedFileTestDb } from '../../core/persistence/test-db.test-helper.js';
import { openDatabase } from '../../core/persistence/open.js';
import { rebindManagedOwner } from './owner-rebind.js';
import { loadOrInitializeVaultKey } from './vault-key.js';
import { openManagementRuntime } from '../../core/composition/management-runtime.js';
import { runCli, startServer } from '../../main.js';

vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));

const origin = 'https://factory.example';
const binding = (clientId: string) => createRegistry([
  { hostname: 'github.com', label: 'GitHub', deviceClientId: clientId },
]).registration('github.com', 'portal').binding;

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'factory-rebind-'));
  const db = openMigratedFileTestDb(join(directory, 'factory.sqlite'));
  db.prepare('INSERT INTO management_owner VALUES (1,?,?,?,?)')
    .run('github', 'github.com', '42', binding('old-app'));
  db.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
  db.prepare('INSERT INTO portal_sessions VALUES (?,?,?,?,?,?,?)')
    .run('session','csrf','owner','identity','github.com', binding('old-app'), Date.now() + 60_000);
  const readBinding = () => db.prepare('SELECT registration_id FROM management_owner').pluck().get();
  const close = () => { db.close(); rmSync(directory, { recursive: true }); };
  return { directory, db, readBinding, close };
}

it('rebinds the existing owner only after fresh approval of the replacement app', async () => {
  const f = fixture();
  try {
    const key = loadOrInitializeVaultKey(join(f.directory, 'management-vault.key'), false);
    const vault = openCredentialVault(join(f.directory, 'credentials.sqlite'), key);
    key.fill(0);
    const ref = vault.put('management-flow:old-flow', { fixture: true });
    vault.close();
    f.db.prepare('INSERT INTO portal_sessions VALUES (?,?,?,?,?,?,?)')
      .run('anonymous','csrf',null,null,null,null,Date.now() + 60_000);
    f.db.prepare('INSERT INTO management_flows VALUES (?,?,?,?,?,?,?,?)')
      .run('old-flow','anonymous','ready',JSON.stringify({ host: 'github.com', binding: binding('old-app') }),
        ref,Date.now() + 60_000,0,5000);
    const approve = vi.fn(async () => '42');
    await rebindManagedOwner(f.directory, origin, 'old-app', 'new-app', true, vi.fn(), approve);
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'new-app' }), expect.any(Function));
    expect(f.readBinding()).toBe(binding('new-app'));
    expect(f.db.prepare('SELECT count(*) AS n FROM portal_sessions').get()).toEqual({ n: 0 });
    expect(f.db.prepare('SELECT expires_at,credential_ref FROM management_flows').get())
      .toEqual({ expires_at: 0, credential_ref: ref });
    expect(f.db.prepare('SELECT actor,action FROM management_audit').get()).toEqual({ actor: 'owner', action: 'GITHUB_OWNER_REBOUND' });
    expect(() => openManagementRuntime(f.db, f.directory, { publicOrigin: origin, githubClientId: 'old-app' })).toThrow('does not match');
    const restarted = openManagementRuntime(f.db, f.directory, { publicOrigin: origin, githubClientId: 'new-app' });
    await restarted.close();
  } finally { f.close(); }
});

it('holds exclusive ownership through approval and rejects rebind against a running server', async () => {
  const f = fixture();
  const artifactDir = join(f.directory, 'dist');
  mkdirSync(join(artifactDir, 'web', 'assets'), { recursive: true });
  writeFileSync(join(artifactDir, 'web', 'index.html'), '<main>Portal</main>');
  writeFileSync(join(artifactDir, 'build.json'), '{"revision":null,"builtAt":null,"runUrl":null}');
  const start = () => startServer({ dataDir: f.directory, artifactDir, port: 0 });
  const approve = vi.fn(async () => '42');
  try {
    const server = await start();
    try { await expect(rebindManagedOwner(f.directory, origin, 'old-app', 'new-app', true, vi.fn(), approve)).rejects.toThrow('already in use'); }
    finally { await server.close(); }
    expect(approve).not.toHaveBeenCalled();
    await rebindManagedOwner(f.directory, origin, 'old-app', 'new-app', true, vi.fn(), async () => {
      await expect(start()).rejects.toThrow('already in use');
      return '42';
    });
    await (await start()).close();
  } finally { f.close(); }
});

it('does not rebind when the provider account or original operator configuration does not match', async () => {
  const f = fixture();
  try {
    const approve = vi.fn(async () => 'different-account');
    const run = (current: string, terminal = true) => rebindManagedOwner(f.directory, origin, current, 'new-app', terminal, vi.fn(), approve);
    await expect(run('old-app', false)).rejects.toThrow('interactive');
    await expect(rebindManagedOwner(f.directory, 'http://factory.example', 'old-app', 'new-app', true, vi.fn(), approve)).rejects.toThrow('HTTPS');
    await expect(rebindManagedOwner(f.directory, 'http://127.0.0.1:3000', 'old-app', 'new-app', true, vi.fn(), async () => '42')).resolves.toBeUndefined();
    expect(f.readBinding()).toBe(binding('new-app'));
    await expect(rebindManagedOwner(f.directory, origin, 'new-app', 'new-app', true, vi.fn(), approve)).rejects.toThrow('different replacement');
    await expect(rebindManagedOwner(join(f.directory, 'missing'), origin, 'new-app', 'other-app', true, vi.fn(), approve)).rejects.toThrow('existing, stopped');
    await expect(run('other-app')).rejects.toThrow('current');
    expect(approve).not.toHaveBeenCalled();
    await expect(rebindManagedOwner(f.directory, origin, 'new-app', 'third-app', true, vi.fn(), approve)).rejects.toThrow('existing owner');
    expect(f.readBinding()).toBe(binding('new-app'));
  } finally { f.close(); }
});

it('verifies the GitHub identity with the replacement device grant before switching', async () => {
  const f = fixture();
  const wire = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({
      device_code: 'fixture-device', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device', expires_in: 30, interval: 1,
    }))
    .mockResolvedValueOnce(Response.json({ error: 'slow_down' }))
    .mockResolvedValueOnce(Response.json({ error: 'authorization_pending' }))
    .mockResolvedValueOnce(Response.json({ access_token: 'ghu_fixture', refresh_token: 'fixture-refresh', expires_in: 600, token_type: 'bearer' }))
    .mockResolvedValueOnce(Response.json({ id: 42, login: 'owner' }));
  vi.stubGlobal('fetch', wire);
  try {
    const show = vi.fn();
    await rebindManagedOwner(f.directory, origin, 'old-app', 'new-app', true, show);
    expect(f.readBinding()).toBe(binding('new-app'));
    expect(wire.mock.calls.map(([url]) => url)).toEqual([
      'https://github.com/login/device/code', 'https://github.com/login/oauth/access_token',
      'https://github.com/login/oauth/access_token', 'https://github.com/login/oauth/access_token', 'https://api.github.com/user',
    ]);
    expect(show).toHaveBeenCalledExactlyOnceWith('Open https://github.com/login/device and enter ABCD-EFGH.');
  } finally { vi.unstubAllGlobals(); f.close(); }
});

it.each([
  ['access_denied', 'denied replacement authorization'], ['expired_token', 'approval expired'],
] as const)('leaves the owner unchanged when GitHub reports %s', async (error, message) => {
  const f = fixture();
  vi.stubGlobal('fetch', vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({
      device_code: 'fixture-device', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device', expires_in: 30, interval: 1,
    }))
    .mockResolvedValueOnce(Response.json({ error })));
  try {
    await expect(rebindManagedOwner(f.directory, origin, 'old-app', 'new-app', true, vi.fn())).rejects.toThrow(message);
    expect(f.readBinding()).toBe(binding('old-app'));
  } finally { vi.unstubAllGlobals(); f.close(); }
});

it('rejects rebind from the CLI with legacy config or without a terminal', async () => {
  const exitCode = process.exitCode;
  const exporter = new InMemoryLogRecordExporter();
  logs.disable();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  const argv = ['node', 'factory', 'rebind-github-app'];
  try {
    await runCli({ FACTORY_IDENTITY_CONFIG_FILE: 'legacy' }, argv);
    expect(exporter.getFinishedLogRecords().at(-1)).toMatchObject({
      severityText: 'ERROR',
      body: 'OPERATION_FAILED',
      attributes: expect.objectContaining({ 'error.code': 'LEGACY_IDENTITY_UNSUPPORTED' }),
    });
    await runCli({}, argv);
    expect(exporter.getFinishedLogRecords().at(-1)).toMatchObject({
      severityText: 'ERROR',
      body: 'OPERATION_FAILED',
      attributes: expect.objectContaining({ 'error.code': 'REBIND_TERMINAL_REQUIRED' }),
    });
    expect(process.exitCode).toBe(1);
  } finally { process.exitCode = exitCode; logs.disable(); }
});

it('does not overwrite a successful concurrent owner rebind', async () => {
  const f = fixture();
  try {
    await expect(rebindManagedOwner(f.directory, origin, 'old-app', 'new-app', true, vi.fn(), async () => {
      f.db.prepare('UPDATE management_owner SET registration_id=?').run(binding('winner'));
      return '42';
    })).rejects.toThrow('changed');
    expect(f.readBinding()).toBe(binding('winner'));
  } finally { f.close(); }
});

it('rejects rebinding an unmigrated database', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-rebind-unmigrated-'));
  const db = openDatabase(join(directory, 'factory.sqlite'));
  db.close();
  try {
    await expect(rebindManagedOwner(directory, origin, 'old-app', 'new-app', true, vi.fn(), vi.fn()))
      .rejects.toThrow('Migrate the Factory database before rebinding.');
  } finally { rmSync(directory, { recursive: true }); }
});

it('stops polling when the device code expires while waiting for the next poll interval', async () => {
  const f = fixture();
  let started = false;
  const wire = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    started = true;
    return Response.json({
      device_code: 'fixture-device', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device', expires_in: 30, interval: 1,
    });
  });
  vi.stubGlobal('fetch', wire);
  let afterStartCalls = 0;
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
    if (!started) return 1_000;
    afterStartCalls += 1;
    return afterStartCalls <= 2 ? 1_000 : 31_000;
  });
  try {
    await expect(rebindManagedOwner(f.directory, origin, 'old-app', 'new-app', true, vi.fn()))
      .rejects.toThrow('Replacement approval expired.');
    expect(wire).toHaveBeenCalledTimes(1);
    expect(f.readBinding()).toBe(binding('old-app'));
  } finally {
    nowSpy.mockRestore();
    vi.unstubAllGlobals();
    f.close();
  }
});
