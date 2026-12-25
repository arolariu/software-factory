import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { Value } from 'typebox/value';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { desktopLine, desktopMessage } from '../../../shared/core/desktop.js';
import { TelemetryRecordSchema } from '../../../shared/core/telemetry-schemas.js';
import { runDesktopSidecar, terminateOwnedProcessGroup } from './desktop-sidecar.js';
import * as main from '../../main.js';
import * as bootstrap from '../bootstrap.js';
import { lockDataDirectory } from '../persistence/instance-lock.js';
import { openDatabase } from '../persistence/open.js';
import { openMigratedFileTestDb, prepareUpgradeFailure } from '../persistence/test-db.test-helper.js';
import { openCredentialVault } from '../../slices/identity/credentials.js';
import { startBackendTelemetry } from '../telemetry/sdk.js';

const nobody = { signedIn: false, waiting: [], waitingTotal: 0, inProgress: 0, localSessions: 0 };
const statusLine = (localSessions: number) => desktopLine(desktopMessage('pipe', 'status', { ...nobody, localSessions }));

/** Sees errors that nobody handles. One would end the server. Vitest misses them, because the server's own handler takes them. */
function watchForCrashes() {
  const crashed = vi.fn();
  process.on('uncaughtException', crashed);
  onTestFinished(() => { process.off('uncaughtException', crashed); });
  return crashed;
}

const brokenPipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
/** Collects what the server logs about its pipe from here on. */
function watchPipeLog() {
  const exporter = new InMemoryLogRecordExporter();
  logs.disable();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  onTestFinished(() => logs.disable());
  return () => exporter.getFinishedLogRecords().filter(({ body }) => body === 'DESKTOP_PIPE_BROKEN')
    .map(({ attributes }) => attributes['error.code']);
}

let root: string;
let dataDir: string;
let artifactDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-sidecar-'));
  dataDir = join(root, 'data');
  artifactDir = join(root, 'dist');
  mkdirSync(dataDir);
  mkdirSync(join(artifactDir, 'web', 'assets'), { recursive: true });
  writeFileSync(join(artifactDir, 'web', 'index.html'), '<main>Portal</main>');
  writeFileSync(join(artifactDir, 'build.json'), '{"revision":null,"builtAt":null,"runUrl":null}');
});

afterEach(() => rmSync(root, { recursive: true }));

it('shuts down telemetry after desktop startup failure and server cleanup', async () => {
  const shutdown = vi.spyOn(bootstrap, 'shutdownBackendTelemetry').mockResolvedValue();
  try {
    const invalidControl = new PassThrough();
    const failed = runDesktopSidecar(invalidControl, new PassThrough(), { dataDir, artifactDir });
    invalidControl.end(Buffer.alloc(1));
    await expect(failed).rejects.toThrow();
    expect(shutdown).toHaveBeenCalledTimes(1);

    const close = vi.fn().mockRejectedValue(new Error('close failed'));
    const start = vi.spyOn(main, 'startServer').mockResolvedValueOnce({ address: 'http://127.0.0.1:1234', close });
    try {
      const control = new PassThrough();
      const readiness = new PassThrough();
      const ready = once(readiness, 'data');
      const running = runDesktopSidecar(control, readiness, { dataDir, artifactDir });
      control.write(Buffer.alloc(64));
      await ready;
      control.end();
      await expect(running).rejects.toThrow('close failed');
      expect(close).toHaveBeenCalledOnce();
      expect(shutdown).toHaveBeenCalledTimes(2);
    } finally {
      start.mockRestore();
    }
  } finally {
    shutdown.mockRestore();
  }
});

it.each([
  ['what waits for the owner', { desktop: { status: () => ({ ...nobody, localSessions: 1 }), isSignedIn: () => false, ended: () => [] } }, 1],
  ['that nobody is signed in, on a server without a GitHub App', {}, 0],
])('tells the app %s, from `ready` until the server closes', async (_what, feed, localSessions) => {
  vi.useFakeTimers();
  const close = vi.fn(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
  });
  const start = vi.spyOn(main, 'startServer').mockResolvedValueOnce({ address: 'http://127.0.0.1:1234', close, ...feed });
  try {
    const control = new PassThrough();
    const readiness = new PassThrough();
    const running = runDesktopSidecar(control, readiness, { dataDir, artifactDir });
    control.write(Buffer.alloc(64));
    await vi.advanceTimersByTimeAsync(60_000);
    const line = statusLine(localSessions);
    expect(String(readiness.read())).toBe(`ready 1234\n${line}${line}`);
    control.end();
    await running;
    expect(close).toHaveBeenCalledOnce();
    expect(readiness.read()).toBeNull();
  } finally {
    start.mockRestore();
    vi.useRealTimers();
  }
});

it('outlives a broken output pipe, logs it once, and ends when the control pipe closes', async () => {
  const crashed = watchForCrashes();
  const logged = watchPipeLog();
  const control = new PassThrough();
  const broken = Promise.withResolvers<string>();
  let ready: string | undefined;
  // The app is gone right after `ready`.
  const readiness = new Writable({
    decodeStrings: false,
    write(line: string, _encoding, done) {
      if (ready === undefined) {
        ready = line;
        return done();
      }
      done(brokenPipe());
      broken.resolve(ready);
    },
  });
  const child = runDesktopSidecar(control, readiness, { dataDir, artifactDir });
  control.write(Buffer.alloc(64, 5));
  try {
    const port = (await broken.promise).trim().split(' ')[1];
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
      headers: { 'x-factory-desktop-channel': '05'.repeat(32), origin: 'https://factory.localhost' },
    });
    expect(response.status).toBe(200);
    // `process.stdout` stays open and reports each write that fails.
    readiness.emit('error', brokenPipe());
  } finally {
    control.end();
    await child;
  }
  expect(crashed).not.toHaveBeenCalled();
  expect(logged()).toEqual(['EPIPE']);
});

it('advertises readiness only after private startup and closes when the parent pipe closes', async () => {
  const control = new PassThrough();
  const readiness = new PassThrough();
  const token = Buffer.alloc(32, 7);
  const pending = once(readiness, 'data');
  const child = runDesktopSidecar(control, readiness, { dataDir, artifactDir });
  const chunk = Buffer.concat([token, Buffer.alloc(32, 9)]);
  control.write(chunk.subarray(0, 20));
  control.write(chunk.subarray(20));
  let url: string | undefined;
  try {
    const [frame] = await pending;
    expect(frame.toString()).toMatch(/^ready [1-9][0-9]*\n$/);
    url = `http://127.0.0.1:${frame.toString().trim().split(' ')[1]}/healthz`;
    expect((await fetch(url)).status).toBe(404);
    expect((await fetch(url, {
      headers: {
        'x-factory-desktop-channel': token.toString('hex'),
        origin: 'https://factory.localhost',
      },
    })).status).toBe(200);
  } finally {
    control.end();
    await child;
  }
  if (!url) throw new Error('Expected a ready child');
  await expect(fetch(url)).rejects.toThrow();
  expect(existsSync(join(dataDir, 'management-vault.key'))).toBe(false);
});

it('pairs first-run setup through the private desktop channel', async () => {
  const control = new PassThrough();
  const readiness = new PassThrough();
  const token = Buffer.alloc(32, 7);
  const pending = once(readiness, 'data');
  const child = runDesktopSidecar(control, readiness, { dataDir, artifactDir });
  control.write(Buffer.concat([token, Buffer.alloc(32, 9)]));
  try {
    const [frame] = await pending;
    const port = frame.toString().trim().split(' ')[1];
    const response = await fetch(`http://127.0.0.1:${port}/api/setup/status`, {
      headers: {
        'x-factory-desktop-channel': token.toString('hex'),
        origin: 'https://factory.localhost',
      },
    });

    expect(await response.json()).toMatchObject({
      state: 'unclaimed',
      paired: true,
      signInAvailable: true,
    });
    expect(response.headers.get('set-cookie')).toMatch(/^factory_session=[^;]+; Max-Age=34560000; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
  } finally {
    control.end();
    await child;
  }
});

it('keeps Copilot authorization available in the packaged sidecar', async () => {
  const control = new PassThrough();
  const readiness = new PassThrough();
  const token = Buffer.alloc(32, 7);
  const pending = once(readiness, 'data');
  const child = runDesktopSidecar(control, readiness, { dataDir, artifactDir });
  const desktopHeaders = {
    'x-factory-desktop-channel': token.toString('hex'),
    origin: 'https://factory.localhost',
  };
  control.write(Buffer.concat([token, Buffer.alloc(32, 9)]));
  try {
    const [frame] = await pending;
    const base = `http://127.0.0.1:${frame.toString().trim().split(' ')[1]}`;
    const setup = await fetch(`${base}/api/setup/status`, { headers: desktopHeaders });
    const cookie = setup.headers.get('set-cookie')?.split(';')[0];
    if (!cookie) throw new Error('Expected a desktop setup session');
    const csrf = await fetch(`${base}/api/auth/csrf`, {
      headers: { ...desktopHeaders, cookie },
    }).then((response) => response.json() as Promise<{ csrfToken: string }>);
    const response = await fetch(`${base}/api/authorization/flows`, {
      method: 'POST',
      headers: {
        ...desktopHeaders,
        cookie,
        'content-type': 'application/json',
        'x-csrf-token': csrf.csrfToken,
      },
      body: JSON.stringify({ intent: 'link_copilot', hostId: 'github.com' }),
    });

    await expect(response.json()).resolves.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(response.status).toBe(401);
  } finally {
    control.end();
    await child;
  }
});

it('does not expose a production route for smoke readiness', async () => {
  const control = new PassThrough();
  const readiness = new PassThrough();
  const token = Buffer.alloc(32, 7);
  const marker = join(root, 'smoke-ready');
  const pending = once(readiness, 'data');
  const child = runDesktopSidecar(control, readiness, {
    dataDir,
    artifactDir,
    env: { FACTORY_DESKTOP_SMOKE_READY_FILE: marker },
  });
  control.write(Buffer.concat([token, Buffer.alloc(32, 9)]));
  try {
    const [frame] = await pending;
    const url = `http://127.0.0.1:${frame.toString().trim().split(' ')[1]}`;
    const response = await fetch(`${url}/__factory_desktop_ready`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-factory-desktop-channel': token.toString('hex'),
        origin: 'https://factory.localhost',
      },
      body: JSON.stringify({
        marker: 'factory-dom-ready',
        origin: `${url}/`,
      }),
    });
    expect(response.status).toBe(404);
    expect(existsSync(marker)).toBe(false);
  } finally {
    control.end();
    await child;
  }
});

it.each([20, 65])('rejects a %s-byte startup frame without touching Factory data', async (size) => {
  const control = new PassThrough();
  const readiness = new PassThrough();
  const child = runDesktopSidecar(control, readiness, { dataDir, artifactDir });
  control.end(Buffer.alloc(size));
  await expect(child).rejects.toThrow('Invalid desktop startup frame');
  expect(readiness.read()).toBeNull();
  expect(existsSync(join(dataDir, 'factory.sqlite'))).toBe(false);
});

it('tells the app if Git is missing', async () => {
  vi.stubEnv('PATH', dataDir);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const control = new PassThrough();
  const readiness = new PassThrough();
  const failed = expect(runDesktopSidecar(control, readiness, { dataDir, artifactDir })).rejects.toThrow('Git');
  control.write(Buffer.alloc(64, 5));
  await failed;
  expect(String(readiness.read())).toBe('error git\n');
});

it('refuses native key publication for a restored application database alone, also when cleanup is retried', async () => {
  const path = join(dataDir, 'factory.sqlite');
  const db = openMigratedFileTestDb(path);
  try {
    db.exec("INSERT INTO identity_retired_credentials (credential_ref) VALUES ('retired-ref')");
  } finally { db.close(); }
  for (let attempt = 0; attempt < 2; attempt++) {
    const control = new PassThrough();
    const readiness = new PassThrough();
    const failed = expect(runDesktopSidecar(control, readiness, { dataDir, artifactDir, vaultKeyPreflight: true }))
      .rejects.toThrow('Credential cleanup failed');
    control.write(Buffer.alloc(32, 5));
    await failed;
    expect(String(readiness.read())).toBe('error cleanup\n');
    expect(existsSync(join(dataDir, 'credentials.sqlite'))).toBe(false);
    const upgraded = openDatabase(path);
    try {
      expect(upgraded.prepare('SELECT credential_ref FROM identity_retired_credentials').pluck().all()).toEqual(['retired-ref']);
    } finally { upgraded.close(); }
  }
});

it('requests a first native key under the DB lock for an initialized app with no credential references', async () => {
  const db = openMigratedFileTestDb(join(dataDir, 'factory.sqlite'));
  try {
    db.exec("INSERT INTO management_flows VALUES ('reserved','session','pending','github.com','app','portal',NULL,'{}',NULL,1,1,1)");
  } finally { db.close(); }
  const control = new PassThrough();
  const readiness = new PassThrough();
  const request = once(readiness, 'data');
  const running = runDesktopSidecar(control, readiness, { dataDir, artifactDir, vaultKeyPreflight: true });
  control.write(Buffer.alloc(32, 5));
  try {
    expect(String((await Promise.race([request, running.then(() => [])]))[0])).toBe('key\n');
    expect(() => lockDataDirectory(dataDir)).toThrow('already in use');
    expect(existsSync(join(dataDir, 'credentials.sqlite'))).toBe(false);
    const ready = once(readiness, 'data');
    control.write(Buffer.alloc(32, 7));
    expect(String((await ready)[0])).toMatch(/^ready [1-9][0-9]*\n$/);
  } finally {
    control.end();
    await running;
  }
  openCredentialVault(join(dataDir, 'credentials.sqlite'), Buffer.alloc(32, 7), true).close();
});

it.each(['missing', 'retained'])('refuses a missing referenced vault with a %s native key', async (key) => {
  const db = openMigratedFileTestDb(join(dataDir, 'factory.sqlite'));
  try {
    db.exec(`INSERT INTO management_flows VALUES ('flow','session','pending','github.com','app','portal',NULL,'{}','live-ref',1,1,1)`);
  } finally { db.close(); }
  const control = new PassThrough();
  const readiness = new PassThrough();
  const response = once(readiness, 'data');
  const stopped = expect(runDesktopSidecar(control, readiness, { dataDir, artifactDir, vaultKeyPreflight: key === 'missing' }))
    .rejects.toThrow('restore both databases from the same backup');
  control.write(Buffer.alloc(key === 'missing' ? 32 : 64, 5));
  const [line] = await response;
  control.end();
  await stopped;
  expect(String(line)).toBe('error vault\n');
  expect(existsSync(join(dataDir, 'credentials.sqlite'))).toBe(false);
});

it('does not open the vault when the parent leaves startup incomplete', async () => {
  vi.useFakeTimers();
  try {
    const control = new PassThrough();
    const readiness = new PassThrough();
    const result = expect(runDesktopSidecar(control, readiness, { dataDir, artifactDir }))
      .rejects.toThrow('Invalid desktop startup frame');
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
    expect(existsSync(join(dataDir, 'factory.sqlite'))).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('reports a sanitized startup reason over the private readiness pipe', async () => {
  const control = new PassThrough();
  const readiness = new PassThrough();
  const pending = once(readiness, 'data');
  const child = expect(runDesktopSidecar(control, readiness, { dataDir, artifactDir: join(root, 'missing-private-path') }))
    .rejects.toThrow();
  control.write(Buffer.alloc(64, 5));
  await child;
  expect(String((await pending)[0])).toBe('error assets\n');
});

it('rejects invalid automatic repository Sync policy before desktop startup opens Factory data', async () => {
  const control = new PassThrough();
  const readiness = new PassThrough();
  const pending = once(readiness, 'data');
  const child = expect(runDesktopSidecar(control, readiness, {
    dataDir, artifactDir,
    env: { FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS: '0' },
  })).rejects.toThrow('FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS');
  control.write(Buffer.alloc(64, 5));
  await child;
  expect(String((await pending)[0])).toBe('error startup\n');
  expect(existsSync(join(dataDir, 'factory.sqlite'))).toBe(false);
});

it.each(['locked', 'owner', 'vault', 'startup', 'too-new', 'too-old', 'upgrade', 'cleanup'] as const)('reports only an allowlisted %s readiness failure', async (code) => {
  let release: (() => void) | undefined;
  let path = dataDir;
  if (code === 'locked') release = lockDataDirectory(dataDir);
  else if (code === 'startup') path = join(root, 'missing-private-data');
  else if (code === 'vault') openCredentialVault(join(dataDir, 'credentials.sqlite'), Buffer.alloc(32, 3)).close();
  else if (code === 'too-new' || code === 'too-old' || code === 'upgrade' || code === 'cleanup') prepareUpgradeFailure(join(dataDir, 'factory.sqlite'), code);
  else {
    const db = openMigratedFileTestDb(join(dataDir, 'factory.sqlite'));
    try {
      db.exec("INSERT INTO management_owner VALUES(1,'github','github.com','42','not-this-app')");
    } finally { db.close(); }
  }
  try {
    const control = new PassThrough();
    const readiness = new PassThrough();
    const child = expect(runDesktopSidecar(control, readiness, { dataDir: path, artifactDir, githubClientId: 'app' }))
      .rejects.toThrow();
    control.write(Buffer.alloc(64, 5));
    await child;
    // The app gives a start less time than an upgrade can take, so it has to know. Only an upgrade can be blocked.
    expect(String(readiness.read())).toBe(`${code === 'upgrade' ? 'upgrading\n' : ''}error ${code}\n`);
  } finally { release?.(); }
});

it('drains instead of accepting any commands sent on the lifetime pipe', async () => {
  const control = new PassThrough();
  const readiness = new PassThrough();
  const pending = once(readiness, 'data');
  const result = expect(runDesktopSidecar(control, readiness, { dataDir, artifactDir, githubClientId: 'factory-client' }))
    .rejects.toThrow('Invalid desktop control stream');
  control.write(Buffer.alloc(64, 5));
  const [frame] = await pending;
  const url = `http://127.0.0.1:${frame.toString().trim().split(' ')[1]}/api/setup/status`;
  const response = await fetch(url, {
    headers: {
      'x-factory-desktop-channel': '05'.repeat(32),
      origin: 'https://factory.localhost',
    },
  });
  expect(await response.json()).toMatchObject({ signInAvailable: true });
  control.write(Buffer.from([1]));
  await result;
  await expect(fetch(url)).rejects.toThrow();
});

it('omits readiness frames when the parent closes during startup and rejects readiness write failures', async () => {
  // Parent closes before a failing startup finishes -> does not write error frame
  {
    const control = new PassThrough();
    const readiness = new PassThrough();
    const spy = vi.spyOn(main, 'startServer').mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      throw new Error('late startup failure');
    });
    try {
      const child = expect(runDesktopSidecar(control, readiness, { dataDir, artifactDir }))
        .rejects.toThrow('late startup failure');
      control.end(Buffer.alloc(64, 5));
      await child;
      expect(readiness.read()).toBeNull();
    } finally {
      spy.mockRestore();
    }
  }

  // Parent closes while server is starting -> succeeds cleanly without writing ready frame
  {
    const control = new PassThrough();
    const readiness = new PassThrough();
    const original = main.startServer;
    const spy = vi.spyOn(main, 'startServer').mockImplementationOnce(async (options) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return original(options);
    });
    try {
      const child = runDesktopSidecar(control, readiness, { dataDir, artifactDir });
      control.end(Buffer.alloc(64, 5));
      await child;
      expect(readiness.read()).toBeNull();
    } finally {
      spy.mockRestore();
    }
  }

  // Readiness pipe write failure rejects and closes the server
  {
    const crashed = watchForCrashes();
    const logged = watchPipeLog();
    const control = new PassThrough();
    const failingReadiness = new Writable({
      write(_chunk, _encoding, callback) {
        callback(brokenPipe());
      },
    });
    const child = expect(runDesktopSidecar(control, failingReadiness, { dataDir, artifactDir }))
      .rejects.toThrow('write EPIPE');
    control.write(Buffer.alloc(64, 5));
    await child;
    expect(crashed).not.toHaveBeenCalled();
    // `process.stdout` would report the next line that fails as well.
    expect(() => failingReadiness.emit('error', brokenPipe())).not.toThrow();
    expect(logged()).toEqual(['EPIPE']);
  }
});

it('shuts down gracefully on abort signal and signals only an owned Unix process group', async () => {
  const control = new PassThrough();
  const readiness = new PassThrough();
  const controller = new AbortController();
  const pending = once(readiness, 'data');
  const running = runDesktopSidecar(control, readiness, {
    dataDir,
    artifactDir,
    signal: controller.signal,
  });
  control.write(Buffer.alloc(64, 5));
  const [frame] = await pending;
  const port = frame.toString().trim().split(' ')[1];
  controller.abort();
  await running;
  await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();

  // Pre-aborted signal exits cleanly without writing readiness
  const preAbortedControl = new PassThrough();
  const preAbortedReadiness = new PassThrough();
  const preAborted = runDesktopSidecar(preAbortedControl, preAbortedReadiness, {
    dataDir,
    artifactDir,
    signal: AbortSignal.abort(),
  });
  preAbortedControl.write(Buffer.alloc(64, 5));
  await preAborted;
  expect(preAbortedReadiness.read()).toBeNull();

  const kill = vi.fn(() => true);
  terminateOwnedProcessGroup(4242, 'linux', kill);
  expect(kill).toHaveBeenCalledExactlyOnceWith(-4242, 'SIGTERM');
  kill.mockClear();
  terminateOwnedProcessGroup(4242, 'win32', kill);
  terminateOwnedProcessGroup(1, 'linux', kill);
  expect(kill).not.toHaveBeenCalled();
  expect(() => terminateOwnedProcessGroup(4242, 'darwin', () => { throw new Error('ESRCH'); })).not.toThrow();
});

it('keeps telemetry in <dataDir>/telemetry/otel.ndjson, off process.stdout and off the pipe to the app', async () => {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  const telemetry = startBackendTelemetry({ NODE_ENV: 'production' }, { instrumentations: [] });
  const stdoutChunks: string[] = [];
  const readinessChunks: string[] = [];
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write);

  const control = new PassThrough();
  const readiness = new PassThrough();
  readiness.on('data', (chunk: Buffer) => {
    readinessChunks.push(chunk.toString('utf8'));
  });
  const pending = once(readiness, 'data');
  const child = runDesktopSidecar(control, readiness, {
    dataDir,
    artifactDir,
    telemetry,
  });
  control.write(Buffer.alloc(64, 5));
  try {
    await pending;
  } finally {
    control.end();
    await child;
    stdoutSpy.mockRestore();
    trace.disable();
    logs.disable();
    metrics.disable();
    propagation.disable();
    context.disable();
  }

  const [ready, ...messages] = readinessChunks.join('').split(/(?<=\n)/);
  expect(ready).toMatch(/^ready [1-9][0-9]*\n$/);
  expect(messages).toEqual([statusLine(0)]);
  expect(stdoutChunks.join('')).toBe('');

  const telemetryFile = join(dataDir, 'telemetry', 'otel.ndjson');
  expect(existsSync(telemetryFile)).toBe(true);
  const lines = readFileSync(telemetryFile, 'utf8').trim().split('\n').filter(Boolean);
  expect(lines.length).toBeGreaterThan(0);
  const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(records.every((record) => Value.Check(TelemetryRecordSchema, record))).toBe(true);
  expect(records.some((record) => record['signal'] === 'trace' && record['name'] === 'server.startup')).toBe(true);
  expect(records.some((record) => record['signal'] === 'trace' && record['name'] === 'server.shutdown')).toBe(true);
});
