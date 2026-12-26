import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli, startServer, verifyContainerData } from './main.js';
import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { openDatabase } from './core/persistence/open.js';
import { SCHEMA_VERSION } from './core/persistence/migrations.js';
import { sha256Hex } from './core/security/digest.js';
import { openMigratedFileTestDb, openV56TestDb, prepareUpgradeFailure } from './core/persistence/test-db.test-helper.js';
import { openCredentialVault } from './slices/identity/credentials.js';
import { createRegistry } from './slices/identity/github-hosts.js';
import * as ownerRebind from './slices/settings/owner-rebind.js';
import { startBackendTelemetry } from './core/telemetry/sdk.js';

function createTestTelemetry() {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  return startBackendTelemetry({ NODE_ENV: 'test' }, { instrumentations: [] });
}

let root: string;
let dataDir: string;
let artifactDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-start-'));
  dataDir = join(root, 'data');
  artifactDir = join(root, 'dist');
  mkdirSync(dataDir);
  mkdirSync(join(artifactDir, 'web', 'assets'), { recursive: true });
  writeFileSync(join(artifactDir, 'web', 'index.html'), '<main>Portal</main>');
  writeFileSync(join(artifactDir, 'build.json'), '{"version":"0.4.0","revision":null,"builtAt":null,"runUrl":null}');
});

afterEach(() => rmSync(root, { recursive: true }));

it('loads the telemetry bootstrap before application dependencies', () => {
  const source = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
  expect(source).toMatch(/^import\s+\{[^}]*backendTelemetryReady[^}]*\}\s+from\s+'\.\/core\/bootstrap\.js';/s);
});

it('migrates before listening and releases the database on shutdown', async () => {
  const server = await startServer({ dataDir, artifactDir, port: 0 });
  try {
    const response = await fetch(`${server.address}/healthz`);
    expect(await response.json()).toEqual({ status: 'ok' });
  } finally {
    await server.close();
  }
  await server.close();
  await expect(fetch(`${server.address}/healthz`)).rejects.toThrow();
  const db = openDatabase(join(dataDir, 'factory.sqlite'));
  try {
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  } finally {
    db.close();
  }
});

it('rejects an invalid port, a file data location, and an ephemeral container location', async () => {
  await expect(startServer({ dataDir, artifactDir, port: 65536 })).rejects.toThrow('PORT');
  await expect(startServer({ dataDir, artifactDir, port: -1 })).rejects.toThrow('PORT');
  await expect(startServer({ dataDir: join(artifactDir, 'build.json'), artifactDir, port: 0 })).rejects.toThrow('directory');
  if (process.platform === 'linux') {
    await expect(startServer({ dataDir, artifactDir, port: 3000, container: true })).rejects.toThrow('private');
  }
});

it('refuses a version marker with a missing schema before binding a port', async () => {
  const db = openDatabase(join(dataDir, 'factory.sqlite'));
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
  db.close();
  await expect(startServer({ dataDir, artifactDir, port: 0 })).rejects.toThrow('required schema objects');
});

it('refuses overlapping server listeners without disturbing the original', async () => {
  const first = await startServer({ dataDir, artifactDir, port: 0 });
  try {
    const port = Number(new URL(first.address).port);
    const otherDir = join(root, 'other');
    mkdirSync(otherDir);
    await expect(startServer({ dataDir: otherDir, artifactDir, port })).rejects.toThrow(/EADDRINUSE/);
    expect((await fetch(`${first.address}/healthz`)).ok).toBe(true);
  } finally {
    await first.close();
  }
});

const nativeKey = () => Buffer.alloc(32, 7);
const desktopOrigin = 'https://factory.localhost';
const desktop = { channelToken: 'ab'.repeat(32) };

function preparePendingCleanup(appPath: string, retired: string) {
  const db = openMigratedFileTestDb(appPath);
  try {
    db.prepare('INSERT INTO identity_retired_credentials (credential_ref) VALUES (?)').run(retired);
  } finally { db.close(); }
}

async function expectVaultStartupFailure(code: string, ref: string) {
  const previous = process.exitCode;
  const telemetry = createTestTelemetry();
  let message = '';
  try {
    const server = await runCli({ FACTORY_DATA_DIR: dataDir, PORT: await unusedPort() }, [], artifactDir, {
      telemetry, stderr: { write: (chunk) => { message += String(chunk); return true; } },
    });
    await server?.close();
    expect(server).toBeUndefined();
    expect(process.exitCode).toBe(1);
    expect(message).toContain(`Factory startup failed: ${code}\n`);
    expect(message).toContain('restore both databases from the same backup and use the matching vault key');
    expect(message).not.toContain(ref);
    expect(message).not.toContain(dataDir);
  } finally {
    process.exitCode = previous;
    await telemetry.shutdown();
  }
}

it.each(['missing', 'zero-byte', 'same-key replacement'])('refuses a %s hosted vault for a saved owner MCP secret on every start', async (failure) => {
  const appPath = join(dataDir, 'factory.sqlite');
  const keyPath = join(dataDir, 'management-vault.key');
  const vaultPath = join(dataDir, 'credentials.sqlite');
  const original = join(root, 'original.sqlite');
  const vault = openCredentialVault(original, nativeKey());
  const ref = vault.put('mcp-secret:mine:DOCS', 'fixture');
  vault.close();
  const db = openMigratedFileTestDb(appPath);
  try {
    db.exec(`
      INSERT INTO mcp_servers VALUES ('mine','tools-docs','owner',NULL,1,NULL);
      INSERT INTO mcp_server_versions VALUES ('mine',1,'http','{}',30000,'https://example.org','[]','owner',NULL,NULL,1);
    `);
    db.prepare("INSERT INTO mcp_server_secrets VALUES ('mine','DOCS',?,'https://example.org',1)").run(ref);
  } finally { db.close(); }

  if (failure !== 'missing') writeFileSync(keyPath, nativeKey(), { mode: 0o600 });
  if (failure === 'zero-byte') writeFileSync(vaultPath, '');
  if (failure === 'same-key replacement') {
    const replacement = openCredentialVault(vaultPath, nativeKey());
    replacement.put('unrelated', { fixture: true });
    replacement.close();
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    await expectVaultStartupFailure('VAULT_ERROR', ref);
    expect(existsSync(keyPath)).toBe(failure !== 'missing');
    if (failure === 'missing') expect(existsSync(vaultPath)).toBe(false);
    if (failure === 'zero-byte') expect(readFileSync(vaultPath)).toHaveLength(0);
  }
  const upgraded = openDatabase(appPath);
  try {
    expect(upgraded.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(upgraded.prepare('SELECT vault_ref FROM mcp_server_secrets').pluck().all()).toEqual([ref]);
    expect(upgraded.prepare('SELECT 1 FROM identity_retired_credentials').get()).toBeUndefined();
  } finally { upgraded.close(); }
  rmSync(vaultPath, { force: true });
  renameSync(original, vaultPath);
  if (failure === 'missing') writeFileSync(keyPath, nativeKey(), { mode: 0o600 });
  const server = await startServer({ dataDir, artifactDir, port: 0, management: { publicOrigin: 'https://factory.example' } });
  await server.close();
  const restored = openCredentialVault(vaultPath, nativeKey(), true);
  try { expect(restored.get<string>(ref, 'mcp-secret:mine:DOCS')).toBe('fixture'); }
  finally { restored.close(); }
});

it.each(['missing', 'unreadable'])('reports cleanup recovery when the hosted vault key is %s', async (failure) => {
  const appPath = join(dataDir, 'factory.sqlite');
  const vaultPath = join(dataDir, 'credentials.sqlite');
  const keyPath = join(dataDir, 'management-vault.key');
  const vault = openCredentialVault(vaultPath, nativeKey());
  const retired = vault.put('retired', { fixture: 1 });
  vault.close();
  preparePendingCleanup(appPath, retired);
  if (failure === 'unreadable') mkdirSync(keyPath);

  await expectVaultStartupFailure('CREDENTIAL_CLEANUP_FAILED', retired);
  expect(existsSync(keyPath)).toBe(failure === 'unreadable');
  const upgraded = openDatabase(appPath);
  try {
    expect(upgraded.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(upgraded.prepare('SELECT credential_ref FROM identity_retired_credentials').pluck().all()).toEqual([retired]);
  } finally { upgraded.close(); }
  const retained = openCredentialVault(vaultPath, nativeKey(), true);
  try { expect(retained.get(retired, 'retired')).toEqual({ fixture: 1 }); }
  finally { retained.close(); }
});

it.each(['missing', 'empty', 'unmarked', 'wrong key', 'same key', 'same key hosted'])('retains pending cleanup until the original vault returns (%s)', async (failure) => {
  const original = join(root, 'original.sqlite');
  const vaultPath = join(dataDir, 'credentials.sqlite');
  const appPath = join(dataDir, 'factory.sqlite');
  const vault = openCredentialVault(original, nativeKey());
  const retired = vault.put('retired', { fixture: 1 });
  const owner = vault.put('owner', { fixture: 2 });
  vault.close();
  preparePendingCleanup(appPath, retired);
  if (failure === 'empty') openDatabase(vaultPath).close();
  if (failure === 'unmarked') {
    openCredentialVault(vaultPath, nativeKey()).close();
    const invalid = openDatabase(vaultPath);
    invalid.exec('DELETE FROM vault_marker');
    invalid.close();
  }
  if (failure === 'wrong key') openCredentialVault(vaultPath, Buffer.alloc(32, 4)).close();
  if (failure.startsWith('same key')) openCredentialVault(vaultPath, nativeKey()).close();
  const hosted = failure === 'same key hosted';
  if (hosted) writeFileSync(join(dataDir, 'management-vault.key'), nativeKey(), { mode: 0o600 });
  const options = hosted
    ? { dataDir, artifactDir, port: 0, management: { publicOrigin: 'https://factory.example' } }
    : { dataDir, artifactDir, port: 0, desktop, management: { publicOrigin: desktopOrigin, loadVaultKey: nativeKey } };
  await expect(startServer(options).then((server) => server.close())).rejects.toThrow(/vault|credential/i);
  const upgraded = openDatabase(appPath);
  try {
    expect(upgraded.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(upgraded.prepare('SELECT credential_ref FROM identity_retired_credentials').pluck().all()).toEqual([retired]);
  } finally { upgraded.close(); }
  if (failure === 'missing') expect(existsSync(vaultPath)).toBe(false);
  else {
    const invalid = openDatabase(vaultPath);
    try {
      if (failure === 'empty') expect(invalid.prepare("SELECT 1 FROM sqlite_schema WHERE name='vault_marker'").get()).toBeUndefined();
      if (failure === 'unmarked') expect(invalid.prepare('SELECT 1 FROM vault_marker').get()).toBeUndefined();
    } finally { invalid.close(); }
    renameSync(vaultPath, join(root, 'invalid.sqlite'));
  }
  renameSync(original, vaultPath);
  const server = await startServer(options);
  await server.close();
  const recovered = openCredentialVault(vaultPath, nativeKey());
  try {
    expect(recovered.get(retired, 'retired')).toBeNull();
    expect(recovered.get(owner, 'owner')).toEqual({ fixture: 2 });
  } finally { recovered.close(); }
});

it('fails startup on interrupted vault cleanup and retries before serving even without a configured App', async () => {
  const vaultPath = join(dataDir, 'credentials.sqlite');
  const appPath = join(dataDir, 'factory.sqlite');
  const vault = openCredentialVault(vaultPath, nativeKey());
  const retired = vault.put('retired', { fixture: 1 });
  const owner = vault.put('owner', { fixture: 2 });
  vault.close();
  preparePendingCleanup(appPath, retired);
  const blocked = openDatabase(vaultPath);
  blocked.exec(`CREATE TRIGGER interrupt BEFORE DELETE ON credential_entries
    BEGIN SELECT RAISE(ABORT, 'private cleanup detail'); END`);
  blocked.close();
  const options = { dataDir, artifactDir, port: 0, desktop, management: { publicOrigin: desktopOrigin, loadVaultKey: nativeKey } };
  const failed = startServer(options).then((server) => server.close());
  await expect(failed).rejects.toThrow('Credential cleanup failed');
  await expect(failed).rejects.not.toHaveProperty('cause.message', 'private cleanup detail');
  const upgraded = openDatabase(appPath);
  try {
    expect(upgraded.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(upgraded.prepare('SELECT credential_ref FROM identity_retired_credentials').pluck().all()).toEqual([retired]);
  } finally { upgraded.close(); }
  const recovered = openDatabase(vaultPath);
  recovered.exec('DROP TRIGGER interrupt');
  recovered.close();
  const server = await startServer(options);
  try {
    const reader = openCredentialVault(vaultPath, nativeKey());
    try {
      expect(reader.get(retired, 'retired')).toBeNull();
      expect(reader.get(owner, 'owner')).toEqual({ fixture: 2 });
    } finally { reader.close(); }
  } finally { await server.close(); }
});

it('serves desktop setup only on ephemeral IPv4 loopback and through the native channel', async () => {
  const server = await startServer({
    dataDir, artifactDir, port: 0, desktop, management: { publicOrigin: desktopOrigin, loadVaultKey: nativeKey },
  });
  try {
    const address = new URL(server.address);
    expect(address.hostname).toBe('127.0.0.1');
    expect(Number(address.port)).toBeGreaterThan(0);
    const channel = { 'x-factory-desktop-channel': desktop.channelToken };
    for (const [path, headers] of [
      ['/api/auth/csrf', {}],
      ['/api/setup/status', { 'x-factory-desktop-channel': '00'.repeat(32) }],
      ['/api/setup/status', channel],
      ['/api/setup/status', { ...channel, origin: 'https://other.example' }],
    ] as const) {
      const denied = await fetch(new URL(path, address), { headers });
      expect(denied.status).toBe(404);
      expect(denied.headers.get('set-cookie')).toBeNull();
    }
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
      get(new URL('/api/setup/status', address), { headers: { ...channel, host: 'factory.example' } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    expect(wrongHost).toBe(404);
    const allowed = await fetch(new URL('/api/setup/status', address), { headers: { ...channel, origin: desktopOrigin } });
    expect(await allowed.json()).toMatchObject({ state: 'unclaimed' });
  } finally {
    await server.close();
  }
});

it('rejects desktop startup with a fixed port, in a container, or with no native key', async () => {
  const options = { dataDir, artifactDir, port: 0, desktop, management: { publicOrigin: desktopOrigin, loadVaultKey: nativeKey } };
  await expect(startServer({ ...options, port: 3000 })).rejects.toThrow('Desktop runtime');
  await expect(startServer({ ...options, container: true })).rejects.toThrow('Desktop runtime');
  await expect(startServer({ ...options, management: { publicOrigin: 'https://factory.example', loadVaultKey: nativeKey } }))
    .rejects.toThrow('Desktop runtime');
  await expect(startServer({ ...options, management: { publicOrigin: desktopOrigin } })).rejects.toThrow('Desktop runtime');
  await expect(startServer({ ...options, desktop: { channelToken: 'too short' } })).rejects.toThrow('Desktop runtime');
});

it('requires an exact /data mount and private permissions for container storage', () => {
  const mount = '67 12 0:51 /factory /data rw - ext4 /dev/example rw';
  expect(() => verifyContainerData('/data', 0o700, mount)).not.toThrow();
  expect(() => verifyContainerData('/data', 0o755, mount)).toThrow('private');
  expect(() => verifyContainerData('/data', 0o700, mount.replace(' /data ', ' /data-other '))).toThrow('private');
  for (const filesystem of ['tmpfs', 'ramfs']) {
    expect(() => verifyContainerData('/data', 0o700, mount.replace('ext4', filesystem))).toThrow('private');
  }
});

it.each(['nfs', 'nfs4', 'cifs', 'fuse.sshfs'])('rejects container storage on %s before opening SQLite', (filesystem) => {
  const mount = `67 12 0:51 /factory /data rw - ${filesystem} storage.example:/factory rw`;
  expect(() => verifyContainerData('/data', 0o700, mount)).toThrow();
});

async function unusedPort() {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address();
  if (!port || typeof port === 'string') throw new Error('Expected a TCP port.');
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return String(port.port);
}

it.each(['default', 'explicit'] as const)('starts the native CLI in live mode on loopback with the %s data directory', async (mode) => {
  rmdirSync(dataDir);
  const options: NodeJS.ProcessEnv = { PORT: await unusedPort() };
  const expected = mode === 'default' ? dataDir : join(root, 'chosen-data');
  if (mode === 'explicit') {
    mkdirSync(expected);
    options['FACTORY_DATA_DIR'] = expected;
  }
  const previous = process.exitCode;
  const server = await runCli(options, [], artifactDir);
  try {
    expect(server).toBeDefined();
    if (!server) return;
    expect(new URL(server.address).hostname).toBe('127.0.0.1');
    expect(await (await fetch(`${server.address}/healthz`)).json()).toEqual({ status: 'ok' });
    expect(await (await fetch(`${server.address}/api/setup/status`)).json()).toMatchObject({
      state: 'unclaimed', pairingAvailable: true, signInAvailable: true,
    });
    // Every server has it, but only the desktop app's entry point reads it.
    expect(server.desktop?.status()).toEqual({ signedIn: false, waiting: [], waitingTotal: 0, inProgress: 0, localSessions: 0 });
    // Only the desktop app's cookie outlives the browser.
    expect((await fetch(`${server.address}/api/auth/csrf`)).headers.get('set-cookie'))
      .toMatch(/^factory_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax$/);
    expect(existsSync(join(expected, 'factory.sqlite'))).toBe(true);
    if (mode === 'explicit') expect(existsSync(dataDir)).toBe(false);
  } finally {
    process.exitCode = previous;
    await server?.close();
  }
});

it.each(['FACTORY_GITHUB_CLIENT_ID', 'FACTORY_GITHUB_PORTAL_CLIENT_ID'])('allows overriding the baked-in GitHub Client ID with %s and removes CLI shutdown handlers', async (key) => {
  const port = await unusedPort();
  const before = process.listenerCount('SIGTERM');
  const server = await runCli({
    FACTORY_DATA_DIR: dataDir, PORT: port, [key]: 'factory-client',
  }, [], artifactDir);
  if (!server) throw new Error('Expected a running server');
  try {
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    expect(await (await fetch(`${server.address}/api/setup/status`)).json()).toMatchObject({ signInAvailable: true });
  } finally {
    await server.close();
  }
  expect(process.listenerCount('SIGTERM')).toBe(before);
});

it('returns a nonzero CLI status for unusable configuration', async () => {
  const previous = process.exitCode;
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    vi.stubEnv('PORT', 'invalid');
    expect(await runCli()).toBeUndefined();
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = previous;
    vi.unstubAllEnvs();
    report.mockRestore();
  }
});

it.each(['', ' ', '0', '3e3', '0xbb8', ' 3000 '])('rejects CLI PORT=%j rather than accepting an unsupported value', async (port) => {
  const previous = process.exitCode;
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const server = await runCli({ FACTORY_DATA_DIR: dataDir, PORT: port }, [], artifactDir);
    await server?.close();
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = previous;
    report.mockRestore();
  }
});

it.each([
  { FACTORY_REPOSITORY_AUTO_SYNC: 'sometimes' },
  { FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS: '0' },
])('rejects invalid automatic repository Sync policy at startup: %j', async (configuration) => {
  const previous = process.exitCode;
  const telemetry = createTestTelemetry();
  try {
    expect(await runCli({
      FACTORY_DATA_DIR: dataDir, PORT: await unusedPort(), ...configuration,
    }, [], artifactDir, { telemetry })).toBeUndefined();
    expect(process.exitCode).toBe(1);
    const failed = telemetry.sink.query({ signal: 'log' }).at(-1);
    expect(failed?.signal).toBe('log');
    if (failed?.signal === 'log') {
      expect(failed.event).toBe('OPERATION_FAILED');
    }
  } finally {
    process.exitCode = previous;
    await telemetry.shutdown();
  }
});

it.each(['portal', 'repository', 'copilot'])('requires the original vault for an existing %s grant with or without its key', async (purpose) => {
  const { binding } = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
    .registration('github.com', 'portal');
  const db = openMigratedFileTestDb(join(dataDir, 'factory.sqlite'));
  try {
    db.exec(`INSERT INTO users VALUES ('u');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i','u','github','portal:github.com','42')`);
    db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
    db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('g','u','i','github.com',?,?,'grant-ref')`).run(purpose, binding);
  } finally { db.close(); }
  const start = () => startServer({
    dataDir, artifactDir, port: 0, management: { publicOrigin: 'https://factory.example', githubClientId: 'factory-client' },
  }).then((server) => server.close());
  await expect(start()).rejects.toThrow('restore both databases from the same backup');
  writeFileSync(join(dataDir, 'management-vault.key'), nativeKey(), { mode: 0o600 });
  await expect(start()).rejects.toThrow('restore both databases from the same backup');
  expect(existsSync(join(dataDir, 'credentials.sqlite'))).toBe(false);
});

it.each([
  ['pending', null, 'current-ref', null],
  ['failed', 'AUTHORIZATION_EXPIRED', null, 'cleanup-ref'],
] as const)('cannot serve a %s linked flow with a vault reference but no key source', async (state, reason, ref, cleanup) => {
  const db = openMigratedFileTestDb(join(dataDir, 'factory.sqlite'));
  try {
    db.exec("INSERT INTO users VALUES ('u')");
    db.prepare(`INSERT INTO identity_linked_flows
      (id,user_id,session_hash,profile_id,profile_generation,purpose,host_id,registration_binding,
       state,reason_code,credential_ref,cleanup_ref,expires_at,next_poll,interval_ms,created_at)
      VALUES ('flow','u','session','profile',1,'repository','github.com',?,?,?,?,?,1,1,1,1)`)
      .run('a'.repeat(64), state, reason, ref, cleanup);
  } finally { db.close(); }
  await expect(startServer({ dataDir, artifactDir, port: 0 }).then((server) => server.close()))
    .rejects.toThrow('restore both databases from the same backup');
  expect(existsSync(join(dataDir, 'credentials.sqlite'))).toBe(false);
});

it('starts management mode without credentials', async () => {
  const server = await startServer({ dataDir, artifactDir, port: 0, management: { publicOrigin: 'http://127.0.0.1' } });
  try {
    const status = await fetch(`${server.address}/api/setup/status`);
    expect(await status.json()).toEqual({ state: 'unclaimed', pairingAvailable: true, paired: false, signInAvailable: false });
  } finally {
    await server.close();
  }
});

it('answers only for the host in its public address', async () => {
  const server = await startServer({ dataDir, artifactDir, port: 0, management: { publicOrigin: 'https://factory.example' } });
  const status = (path: string, host: string) => new Promise((resolve, reject) => {
    get(new URL(path, server.address), { headers: { host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  try {
    expect(await status('/api/setup/status', 'factory.example')).toBe(200);
    expect(await status('/api/setup/status', 'evil.example')).toBe(421);
    expect(await status('/healthz', '127.0.0.1')).toBe(200);
  } finally {
    await server.close();
  }
});

it('offers the owner the update state, and starts although GitHub never answers', async () => {
  const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }])
    .registration('github.com', 'portal').binding;
  const vault = openCredentialVault(join(dataDir, 'credentials.sqlite'), nativeKey());
  const credential = vault.put('grant', { fixture: 1 });
  vault.close();
  writeFileSync(join(dataDir, 'management-vault.key'), nativeKey(), { mode: 0o600 });
  const seed = openMigratedFileTestDb(join(dataDir, 'factory.sqlite'));
  seed.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(binding);
  seed.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42')`);
  seed.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('grant','owner','identity','github.com','portal',?,?)`).run(binding, credential);
  seed.prepare("INSERT INTO portal_sessions VALUES (?,'csrf-fixture','owner','identity','github.com',?,?)")
    .run(sha256Hex('owner-session'), binding, Date.now() + 60_000);
  seed.close();
  const github = vi.fn<typeof fetch>(() => new Promise<Response>(() => undefined));
  const server = await startServer({
    dataDir, artifactDir, port: 0, fetch: github,
    management: { publicOrigin: 'https://factory.example', githubClientId: 'factory-client' },
  });
  const read = (headers: Record<string, string>) => new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    get(new URL('/api/updates', server.address), { headers: { host: 'factory.example', ...headers } }, (response) => {
      let body = '';
      response.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    }).on('error', reject);
  });
  try {
    expect(github).not.toHaveBeenCalled();
    expect((await read({})).status).toBe(401);
    const owner = await read({ cookie: 'factory_session=owner-session' });
    expect(owner.status).toBe(200);
    expect(JSON.parse(owner.body)).toMatchObject({ kind: 'web', current: '0.4.0', latest: null, available: false });
  } finally {
    await server.close();
  }
});

it('ignores a retired identity file with one warning that does not reveal its path', async () => {
  const configFile = join(root, 'private-identity.json');
  writeFileSync(configFile, JSON.stringify({
    publicOrigin: 'https://other.example',
    github: [{
      hostname: 'tenant.ghe.com', label: 'Tenant',
      registrations: { portal: { id: 'portal', clientId: 'client', secret: 'fixture-secret' } },
    }],
  }));
  const telemetry = createTestTelemetry();
  const output: string[] = [];
  const collect = { write: (chunk: string | Uint8Array) => { output.push(String(chunk)); return true; } };
  try {
    const server = await runCli({
      FACTORY_DATA_DIR: dataDir, PORT: await unusedPort(), FACTORY_IDENTITY_CONFIG_FILE: configFile,
    }, [], artifactDir, { telemetry, stdout: collect, stderr: collect });
    if (!server) throw new Error('Expected a running server');
    try {
      expect(await (await fetch(`${server.address}/api/setup/status`)).json())
        .toMatchObject({ state: 'unclaimed', pairingAvailable: true, signInAvailable: true });
      expect(await (await fetch(`${server.address}/api/auth/github/hosts`)).json())
        .toEqual({ items: [{ id: 'github.com', label: 'GitHub', hostname: 'github.com' }] });
      expect((await fetch(`${server.address}/api/me`)).status).toBe(401);
      const warnings = telemetry.sink.query({ signal: 'log' })
        .filter((record) => record.signal === 'log' && record.event === 'LEGACY_IDENTITY_IGNORED');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({ level: 'warn' });
      expect(JSON.stringify(telemetry.sink.query({}))).not.toContain('private-identity');
      expect(output.join('')).toContain('LEGACY_IDENTITY_IGNORED');
      expect(output.join('')).not.toMatch(/private-identity|fixture-secret|other\.example/);
    } finally { await server.close(); }
  } finally { await telemetry.shutdown(); }
});

it('never lets setup claim a database that has users but no owner', async () => {
  const appPath = join(dataDir, 'factory.sqlite');
  const db = openMigratedFileTestDb(appPath);
  try {
    db.exec(`INSERT INTO users VALUES ('u');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES
        ('i','u','github','github.com','42'), ('p','u','github','portal:github.com','42')`);
  } finally { db.close(); }
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(startServer({
      dataDir, artifactDir, port: 0, management: { publicOrigin: 'https://factory.example', githubClientId: 'factory-client' },
    }).then((server) => server.close())).rejects.toThrow('Management setup cannot claim a populated legacy instance.');
  }
  const refused = openDatabase(appPath);
  try {
    expect(refused.prepare('SELECT count(*) FROM management_owner').pluck().get()).toBe(0);
    expect(refused.prepare('SELECT id FROM users').pluck().all()).toEqual(['u']);
    expect(refused.prepare('SELECT issuer FROM identities ORDER BY issuer').pluck().all()).toEqual(['github.com', 'portal:github.com']);
  } finally { refused.close(); }
});

it('seeds the built-in skills and server with the build revision as their release', async () => {
  const revision = '0123456789abcdef0123456789abcdef01234567';
  writeFileSync(join(artifactDir, 'build.json'), JSON.stringify({ version: '0.4.0', revision, builtAt: null, runUrl: null }));
  const server = await startServer({
    dataDir, artifactDir, port: 0, loopback: true,
    management: { publicOrigin: 'https://factory.example', githubClientId: 'factory-client' },
  });
  await server.close();
  const db = openDatabase(join(dataDir, 'factory.sqlite'));
  try {
    expect(db.prepare('SELECT source_release FROM skill_versions UNION SELECT source_release FROM mcp_server_versions').pluck().all())
      .toEqual([revision]);
  } finally {
    db.close();
  }
});

it('rejects non-loopback HTTP origins and non-interactive setup-code issuance', async () => {
  const previous = process.exitCode;
  const args = ['node', 'factory', 'setup-code'];
  const expectFailureCode = async (env: NodeJS.ProcessEnv, cliArgs: string[], expected: string) => {
    const telemetry = createTestTelemetry();
    try {
      await runCli(env, cliArgs, artifactDir, { telemetry });
      const log = telemetry.sink.query({ signal: 'log' }).at(-1);
      expect(log?.signal).toBe('log');
      if (log?.signal === 'log') {
        expect(log.attrs['reason.code']).toBe(expected);
        expect(log.error?.code).toBe(expected);
      }
    } finally {
      await telemetry.shutdown();
    }
  };
  try {
    await expectFailureCode({ FACTORY_DATA_DIR: dataDir }, args, 'SETUP_TERMINAL_REQUIRED');
    await expectFailureCode({ FACTORY_DATA_DIR: join(artifactDir, 'build.json') },
      ['node', 'factory', 'register-local-repo'], 'LOCAL_GIT_TERMINAL_REQUIRED');
    await expectFailureCode({ FACTORY_DATA_DIR: dataDir, FACTORY_IDENTITY_CONFIG_FILE: 'legacy' }, args, 'SETUP_TERMINAL_REQUIRED');
    await expectFailureCode({
      FACTORY_DATA_DIR: dataDir, FACTORY_PUBLIC_ORIGIN: 'http://factory.example',
    }, [], 'INVALID_PUBLIC_ORIGIN');
  } finally {
    process.exitCode = previous;
  }
});

it.each([true, false])('backs up a v56 database, and its vault if there is one, before upgrading it (vault: %s)', async (hasVault) => {
  // Without an owner or credentials, the fixture starts without a vault that matches it.
  const db = openV56TestDb(join(dataDir, 'factory.sqlite'));
  db.exec(`PRAGMA foreign_keys = OFF; DELETE FROM management_owner; DELETE FROM identity_retired_credentials; DELETE FROM mcp_server_secrets;
    DELETE FROM management_flows; DELETE FROM connection_access; DELETE FROM copilot_defaults; DELETE FROM repo_connector_bindings;
    DELETE FROM identity_grant_bindings; DELETE FROM delegated_grants`);
  db.close();
  if (hasVault) {
    const vault = openDatabase(join(dataDir, 'credentials.sqlite'));
    vault.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (7);');
    vault.close();
  }

  const server = await startServer({ dataDir, artifactDir, port: 0 });
  await server.close();

  const backups = readdirSync(join(dataDir, 'backups'));
  expect(backups).toEqual([expect.stringMatching(new RegExp(`^pre-migration-v56-to-v${SCHEMA_VERSION}-`))]);
  const backupDir = join(dataDir, 'backups', backups[0]!);
  expect(readdirSync(backupDir).sort()).toEqual(hasVault ? ['credentials.sqlite', 'factory.sqlite'] : ['factory.sqlite']);
  const describeFile = (path: string) => {
    const file = openDatabase(path);
    try { return ['user_version', 'auto_vacuum'].map((name) => file.pragma(name, { simple: true })); } finally { file.close(); }
  };
  expect(describeFile(join(backupDir, 'factory.sqlite'))).toEqual([56, 2]);
  expect(describeFile(join(dataDir, 'factory.sqlite'))).toEqual([SCHEMA_VERSION, 2]);
});

it.each([
  ['too old to upgrade', 'too-old', 'too old to upgrade'],
  ['from a newer version', 'too-new', 'requires a newer'],
] as const)('refuses a database %s without touching it or making a backup', async (_what, failure, message) => {
  const path = join(dataDir, 'factory.sqlite');
  prepareUpgradeFailure(path, failure);
  const before = readFileSync(path);
  await expect(startServer({ dataDir, artifactDir, port: 0 })).rejects.toThrow(message);
  expect(readFileSync(path).equals(before)).toBe(true);
  expect(existsSync(join(dataDir, 'backups'))).toBe(false);
});

it('rejects non-file index.html assets, and container port 0 / mount verification', async () => {
  // index.html as a directory triggers readAssets invalid compiled asset path check
  rmSync(join(artifactDir, 'web', 'index.html'));
  mkdirSync(join(artifactDir, 'web', 'index.html'));
  await expect(startServer({ dataDir, artifactDir, port: 0 })).rejects.toThrow('compiled portal assets');
  rmdirSync(join(artifactDir, 'web', 'index.html'));
  writeFileSync(join(artifactDir, 'web', 'index.html'), '<main>Portal</main>');

  // Container mode rejects port 0 and verifies /proc/self/mountinfo on port >= 1
  await expect(startServer({ dataDir, artifactDir, port: 0, container: true })).rejects.toThrow('PORT');
  await expect(startServer({ dataDir, artifactDir, port: 3000, container: true })).rejects.toThrow();

});

it('handles CLI container defaults, rebind-github-app command, and shutdown deadline exit', async () => {
  const previous = process.exitCode;
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const rebindSpy = vi.spyOn(ownerRebind, 'rebindManagedOwner').mockResolvedValueOnce(undefined);
  try {
    // --container with default dataDir and empty publicOrigin fails cleanly
    expect(await runCli({}, ['node', 'factory', '--container'], artifactDir)).toBeUndefined();
    expect(process.exitCode).toBe(1);

    // rebind-github-app command runs rebindManagedOwner and logs guidance
    process.exitCode = 0;
    expect(await runCli({
      FACTORY_DATA_DIR: dataDir,
      FACTORY_PUBLIC_ORIGIN: 'https://factory.example',
      FACTORY_GITHUB_REBIND_CLIENT_ID: 'replacement-client',
    }, ['node', 'factory', 'rebind-github-app'], artifactDir)).toBeUndefined();
    expect(rebindSpy).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Owner verified'));
  } finally {
    rebindSpy.mockRestore();
    log.mockRestore();
    report.mockRestore();
    process.exitCode = previous;
  }

  // Shutdown deadline triggers process.exit(1) if server.close stalls past 8 seconds
  const port = await unusedPort();
  const server = await runCli({ FACTORY_DATA_DIR: dataDir, PORT: port }, [], artifactDir);
  if (!server) throw new Error('Expected CLI server');
  vi.useFakeTimers();
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  try {
    const closing = server.close();
    vi.advanceTimersByTime(8_000);
    expect(exitSpy).toHaveBeenCalledWith(1);
    vi.useRealTimers();
    await closing;
  } finally {
    exitSpy.mockRestore();
    vi.useRealTimers();
  }
});
