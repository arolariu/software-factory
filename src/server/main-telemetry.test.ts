import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { Value } from 'typebox/value';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TelemetryRecordSchema } from '../shared/core/telemetry-schemas.js';
import { classifyStartupFailureCode, DataDirectoryUnavailableError, runCli, startServer, StartupAssetsError } from './main.js';
import { InstanceLockError, lockDataDirectory } from './core/persistence/instance-lock.js';
import { GitUnavailableError } from './slices/agents/module.js';
import { ManagementVaultError, OwnerAppError } from './slices/settings/types.js';
import { openDatabase } from './core/persistence/open.js';
import { prepareUpgradeFailure } from './core/persistence/test-db.test-helper.js';
import { startBackendTelemetry } from './core/telemetry/sdk.js';

let root: string;
let dataDir: string;
let artifactDir: string;

beforeEach(() => {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  root = mkdtempSync(join(tmpdir(), 'factory-main-telemetry-'));
  dataDir = join(root, 'data');
  artifactDir = join(root, 'dist');
  mkdirSync(dataDir);
  mkdirSync(join(artifactDir, 'web', 'assets'), { recursive: true });
  writeFileSync(join(artifactDir, 'web', 'index.html'), '<main>Portal</main>');
  writeFileSync(join(artifactDir, 'build.json'), '{"revision":null,"builtAt":null,"runUrl":null}');
});

afterEach(() => {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function unusedPort(): Promise<string> {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  await new Promise<void>((resolve, reject) => socket.close((err) => err ? reject(err) : resolve()));
  return String(address.port);
}

it('records a safe startup failure in telemetry and writes a sanitized failure code line to stderr before shutting down', async () => {
  const telemetry = startBackendTelemetry({ NODE_ENV: 'development' }, { instrumentations: [] });
  const shutdownSpy = vi.spyOn(telemetry, 'shutdown');
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const stderrChunks: string[] = [];
  const stdoutChunks: string[] = [];
  const stderr = { write: (chunk: string | Uint8Array) => { stderrChunks.push(String(chunk)); return true; } };
  const stdout = { write: (chunk: string | Uint8Array) => { stdoutChunks.push(String(chunk)); return true; } };
  const previous = process.exitCode;
  try {
    await runCli({ PORT: 'invalid' }, [], artifactDir, { telemetry, stderr, stdout });
    expect(shutdownSpy).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
    expect(consoleError).not.toHaveBeenCalled();
    expect(stdoutChunks).toEqual([]);
    expect(stderrChunks.join('')).toBe('Factory startup failed: INVALID_PORT\n');

    const log = telemetry.sink.query({ signal: 'log' }).at(-1);
    expect(log?.signal).toBe('log');
    if (log?.signal === 'log') {
      expect(log.event).toBe('OPERATION_FAILED');
      expect(log.attrs['reason.code']).toBe('INVALID_PORT');
      expect(log.error?.code).toBe('INVALID_PORT');
    }
    const span = telemetry.sink.query({ signal: 'trace' }).at(-1);
    expect(span?.signal).toBe('trace');
    if (span?.signal === 'trace') {
      expect(span.error?.code).toBe('INVALID_PORT');
    }
  } finally {
    process.exitCode = previous;
    await telemetry.shutdown();
  }
});

it.each([
  ['too-new', 'DATABASE_TOO_NEW', 'A newer version has used this data. Start that version, or restore the backup from before its upgrade. Nothing was changed.'],
  ['too-old', 'UPGRADE_TOO_OLD', "This database is from an older version, so this build can't upgrade it. Start a build of commit a87f8565f once, then start this one. Nothing was changed."],
  ['upgrade', 'UPGRADE_BLOCKED', "Some stored data doesn't fit this version, so nothing was changed. Keep using the previous version. Table: management_audit."],
  ['cleanup', 'CREDENTIAL_CLEANUP_FAILED', 'restore both databases from the same backup and use the matching vault key'],
] as const)('reports safe recovery instructions for a failed %s', async (failure, code, remedy) => {
  prepareUpgradeFailure(join(dataDir, 'factory.sqlite'), failure);
  const previous = process.exitCode;
  const telemetry = startBackendTelemetry({ NODE_ENV: 'test' }, { instrumentations: [] });
  let message = '';
  try {
    const server = await runCli({ FACTORY_DATA_DIR: dataDir, PORT: await unusedPort() }, ['node', 'factory'], artifactDir, {
      telemetry, stderr: { write: (chunk) => { message += String(chunk); return true; } },
    });
    await server?.close();
    expect(process.exitCode).toBe(1);
    expect(message).toContain(`Factory startup failed: ${code}\n`);
    expect(message).toContain(remedy);
    expect(message).not.toMatch(/private cleanup failure|private value|pending-ref|SQLITE|users/);
    if (failure === 'cleanup') {
      expect(existsSync(join(dataDir, 'management-vault.key'))).toBe(false);
      expect(existsSync(join(dataDir, 'credentials.sqlite'))).toBe(false);
    }
  } finally {
    process.exitCode = previous;
    await telemetry.shutdown();
  }
});

it('leaves every byte of a database that is too old, also when it is not in WAL mode', async () => {
  const path = join(dataDir, 'factory.sqlite');
  prepareUpgradeFailure(path, 'too-old');
  const old = openDatabase(path);
  old.pragma('journal_mode = DELETE');
  old.close();
  const before = readFileSync(path);
  await expect(startServer({ dataDir, artifactDir, port: 0, loopback: true })).rejects.toThrow('too old');
  expect(readFileSync(path).equals(before)).toBe(true);
  expect(existsSync(`${path}-wal`)).toBe(false);
});

it('assigns distinct bounded startup failure codes and writes stderr even when OTEL_SDK_DISABLED=true', async () => {
  expect(classifyStartupFailureCode(new StartupAssetsError('missing'))).toBe('STARTUP_ASSETS_INVALID');
  expect(classifyStartupFailureCode(new InstanceLockError('locked'))).toBe('INSTANCE_LOCKED');
  expect(classifyStartupFailureCode(new OwnerAppError('bad app'))).toBe('OWNER_APP_INVALID');
  expect(classifyStartupFailureCode(new ManagementVaultError('vault failed'))).toBe('VAULT_ERROR');
  expect(classifyStartupFailureCode(new DataDirectoryUnavailableError('missing dir'))).toBe('DATA_DIRECTORY_UNAVAILABLE');
  expect(classifyStartupFailureCode(new GitUnavailableError('no git'))).toBe('GIT_UNAVAILABLE');
  expect(classifyStartupFailureCode(new Error('Factory data path must be a directory.'))).toBe('INVALID_DATA_DIRECTORY');
  expect(classifyStartupFailureCode(new Error('The container requires a private, writable mount at /data on ext4, XFS, Btrfs, or ZFS.')))
    .toBe('INVALID_CONTAINER_DATA_MOUNT');
  expect(classifyStartupFailureCode(new Error('The database is missing required schema objects.'))).toBe('DATABASE_SCHEMA_INVALID');

  const previous = process.exitCode;
  const disabledTelemetry = startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' }, { instrumentations: [] });
  try {
    // Missing data directory -> DATA_DIRECTORY_UNAVAILABLE on stderr even with OTEL_SDK_DISABLED=true
    const missingChunks: string[] = [];
    await runCli(
      { FACTORY_DATA_DIR: join(root, 'does-not-exist'), PORT: await unusedPort() },
      ['node', 'factory'],
      artifactDir,
      {
        telemetry: disabledTelemetry,
        stderr: { write: (chunk) => { missingChunks.push(String(chunk)); return true; } },
      },
    );
    expect(process.exitCode).toBe(1);
    expect(missingChunks.join('')).toBe('Factory startup failed: DATA_DIRECTORY_UNAVAILABLE\n');

    // Locked data directory -> INSTANCE_LOCKED
    const release = lockDataDirectory(dataDir);
    try {
      const lockChunks: string[] = [];
      const lockTelemetry = startBackendTelemetry({ NODE_ENV: 'development' }, { instrumentations: [] });
      try {
        await runCli(
          { FACTORY_DATA_DIR: dataDir, PORT: await unusedPort() },
          ['node', 'factory'],
          artifactDir,
          {
            telemetry: lockTelemetry,
            stderr: { write: (chunk) => { lockChunks.push(String(chunk)); return true; } },
            stdout: { write: () => true },
          },
        );
        expect(lockChunks.join('')).toBe('Factory startup failed: INSTANCE_LOCKED\n');
        const log = lockTelemetry.sink.query({ signal: 'log' }).at(-1);
        expect(log?.signal === 'log' && log.attrs['reason.code']).toBe('INSTANCE_LOCKED');
      } finally {
        await lockTelemetry.shutdown();
        trace.disable(); logs.disable(); metrics.disable(); propagation.disable(); context.disable();
      }
    } finally {
      release();
    }

    // Missing compiled assets -> STARTUP_ASSETS_INVALID
    const assetChunks: string[] = [];
    const assetTelemetry = startBackendTelemetry({ NODE_ENV: 'development' }, { instrumentations: [] });
    try {
      await runCli(
        { FACTORY_DATA_DIR: dataDir, PORT: await unusedPort() },
        ['node', 'factory'],
        join(root, 'missing-dist'),
        {
          telemetry: assetTelemetry,
          stderr: { write: (chunk) => { assetChunks.push(String(chunk)); return true; } },
          stdout: { write: () => true },
        },
      );
      expect(assetChunks.join('')).toBe('Factory startup failed: STARTUP_ASSETS_INVALID\n');
      const log = assetTelemetry.sink.query({ signal: 'log' }).at(-1);
      expect(log?.signal === 'log' && log.attrs['reason.code']).toBe('STARTUP_ASSETS_INVALID');
    } finally {
      await assetTelemetry.shutdown();
    }
  } finally {
    process.exitCode = previous;
    await disabledTelemetry.shutdown();
  }
});

it('writes ONLY the bare setup code to stdout for setup-code (zero NDJSON lines)', async () => {
  const { migrate } = await import('./core/persistence/migrations.js');
  const db = openDatabase(join(dataDir, 'factory.sqlite'));
  try {
    migrate(db);
  } finally {
    db.close();
  }

  const telemetry = startBackendTelemetry({ NODE_ENV: 'development' }, { instrumentations: [] });
  const chunks: string[] = [];
  const origIsTTY = process.stdout.isTTY;
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write);
  const previous = process.exitCode;
  try {
    const result = await runCli(
      { FACTORY_DATA_DIR: dataDir, PORT: '3000', FACTORY_IDENTITY_CONFIG_FILE: 'retired.json' },
      ['node', 'factory', 'setup-code'],
      artifactDir,
      { telemetry },
    );
    expect(result).toBeUndefined();
    const output = chunks.join('');
    expect(output).toMatch(/^[A-Za-z0-9_-]+\n$/);
    expect(output).not.toContain('{');
    expect(output).not.toContain('"signal"');
    expect(existsSync(join(dataDir, 'telemetry', 'otel.ndjson'))).toBe(false);
  } finally {
    writeSpy.mockRestore();
    Object.defineProperty(process.stdout, 'isTTY', { value: origIsTTY, configurable: true });
    process.exitCode = previous;
    await telemetry.shutdown();
  }
});

it('attaches stdout NDJSON and rolling file sink in normal HTTP server mode and emits startup/shutdown spans', async () => {
  const telemetry = startBackendTelemetry({ NODE_ENV: 'development' }, { instrumentations: [] });
  const stdoutChunks: string[] = [];
  const stdoutStream = {
    write(chunk: string | Uint8Array): boolean {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    },
  };
  const streamClosed = vi.fn();
  telemetry.sink.trackStream(streamClosed);

  const server = await runCli(
    { FACTORY_DATA_DIR: dataDir, PORT: await unusedPort() },
    ['node', 'factory'],
    artifactDir,
    { telemetry, stdout: stdoutStream, attachTelemetryFile: true },
  );
  expect(server).toBeDefined();
  if (!server) throw new Error('Expected server');

  await server.close();

  expect(streamClosed).toHaveBeenCalledOnce();

  const stdoutLines = stdoutChunks.join('').trim().split('\n').filter(Boolean);
  expect(stdoutLines.length).toBeGreaterThan(0);
  const parsedStdout = stdoutLines.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(parsedStdout.every((record) => Value.Check(TelemetryRecordSchema, record))).toBe(true);

  const spanNames = parsedStdout
    .filter((r) => r['signal'] === 'trace')
    .map((r) => r['name']);
  expect(spanNames).toContain('server.startup');
  expect(spanNames).toContain('db.migrate');
  expect(spanNames).toContain('server.shutdown');

  const filePath = join(dataDir, 'telemetry', 'otel.ndjson');
  expect(existsSync(filePath)).toBe(true);
  const fileLines = readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
  const parsedFile = fileLines.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(parsedFile.every((record) => Value.Check(TelemetryRecordSchema, record))).toBe(true);
  expect(parsedFile.some((r) => r['signal'] === 'trace' && r['name'] === 'server.startup')).toBe(true);
  expect(parsedFile.some((r) => r['signal'] === 'trace' && r['name'] === 'server.shutdown')).toBe(true);
});

it('emits db.pre_migration_backup span when upgrading an older database schema', async () => {
  const telemetry = startBackendTelemetry({ NODE_ENV: 'development' }, { instrumentations: [] });
  prepareUpgradeFailure(join(dataDir, 'factory.sqlite'), 'upgrade');

  await expect(startServer({ dataDir, artifactDir, port: 0, telemetry, attachTelemetryFile: true })).rejects.toThrow('blocked');
  await telemetry.shutdown();

  const spanNames = telemetry.sink.query({ signal: 'trace' })
    .map((r) => r.signal === 'trace' ? r.name : '');
  expect(spanNames).toContain('db.pre_migration_backup');
  expect(spanNames).toContain('db.migrate');
});

it('exposes deferred attach helpers from bootstrap.ts without eagerly attaching stdout', async () => {
  const bootstrap = await import('./core/bootstrap.js');
  const stdoutSpy = vi.spyOn(bootstrap.backendTelemetry, 'attachStdout').mockImplementation(() => undefined);
  const fileSpy = vi.spyOn(bootstrap.backendTelemetry, 'attachFileSink').mockImplementation(() => undefined);
  const shutdownSpy = vi.spyOn(bootstrap.backendTelemetry, 'shutdown').mockResolvedValue(undefined);
  const stream = { write: () => true };
  bootstrap.attachTelemetryStdout(stream);
  bootstrap.attachTelemetryFileSink(dataDir);
  await bootstrap.shutdownBackendTelemetry();
  expect(stdoutSpy).toHaveBeenCalledExactlyOnceWith(stream);
  expect(fileSpy).toHaveBeenCalledExactlyOnceWith(dataDir);
  expect(shutdownSpy).toHaveBeenCalledOnce();

  // Verify the process-level error callbacks wired by bootstrap.ts write bounded stderr,
  // flush telemetry, and exit once without rethrowing unhandledRejection
  const stderrChunks: string[] = [];
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  const immediateSpy = vi.spyOn(globalThis, 'setImmediate');
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const timeoutCallbacks: Array<() => void> = [];
  const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
    timeoutCallbacks.push(fn);
    return 0 as unknown as NodeJS.Timeout;
  }) as typeof setTimeout);
  try {
    const rejListener = process.listeners('unhandledRejection').at(-1) as ((reason: unknown) => void) | undefined;
    expect(rejListener).toBeDefined();
    shutdownSpy.mockClear();
    rejListener?.(new Error('rejection-canary'));
    expect(immediateSpy).not.toHaveBeenCalled();
    expect(stderrChunks.join('')).toBe('Factory fatal error: UNHANDLED_REJECTION\n');
    expect(shutdownSpy).toHaveBeenCalledOnce();

    // Overlapping uncaughtException must not double-flush or double-write stderr
    const excListener = process.listeners('uncaughtException').at(-1) as ((err: Error) => void) | undefined;
    expect(excListener).toBeDefined();
    excListener?.(new Error('exception-canary'));
    expect(shutdownSpy).toHaveBeenCalledOnce();
    expect(stderrChunks.join('')).toBe('Factory fatal error: UNHANDLED_REJECTION\n');

    timeoutCallbacks.forEach((cb) => cb());
    await Promise.resolve();
    await Promise.resolve();
    expect(exitSpy).toHaveBeenCalledWith(1);
  } finally {
    timeoutSpy.mockRestore();
    immediateSpy.mockRestore();
    exitSpy.mockRestore();
    stderrSpy.mockRestore();
  }

  // Also verify bounded stderr output works even when OTEL_SDK_DISABLED=true
  const { EventEmitter } = await import('node:events');
  const { installProcessErrorLogging } = await import('./core/telemetry/errors.js');
  const disabledTelemetry = startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' }, { instrumentations: [] });
  const disabledEvents = new EventEmitter();
  const disabledStderr: string[] = [];
  const disabledTerminate = vi.fn();
  const removeDisabled = installProcessErrorLogging(disabledEvents, {
    stderr: { write: (chunk: string | Uint8Array) => { disabledStderr.push(String(chunk)); return true; } },
    terminate: disabledTerminate,
  });
  try {
    disabledEvents.emit('unhandledRejection', new Error('disabled-rejection-canary'));
    expect(disabledStderr.join('')).toBe('Factory fatal error: UNHANDLED_REJECTION\n');
    expect(disabledTerminate).toHaveBeenCalledExactlyOnceWith('UNHANDLED_REJECTION');
  } finally {
    removeDisabled();
    await disabledTelemetry.shutdown();
  }
});

it('starts background workers in ROOT_CONTEXT so recurring timer spans do not inherit server.startup traceId or parentSpanId', async () => {
  const telemetry = startBackendTelemetry({
    NODE_ENV: 'development',
    OTEL_TRACES_SAMPLER: 'always_on',
  }, { instrumentations: [] });

  const origSetInterval = globalThis.setInterval;
  let acceleratedTimers = 0;
  const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms === 1_000) {
      acceleratedTimers += 1;
      return origSetInterval(callback, 10, ...args);
    }
    return origSetInterval(callback, ms, ...args);
  }) as typeof setInterval);

  const server = await startServer({
    dataDir,
    artifactDir,
    port: 0,
    loopback: true,
    telemetry,
    attachTelemetryFile: false,
    management: {
      publicOrigin: 'http://127.0.0.1:3000',
      githubClientId: 'Iv23liltv4OpmsNxSuQU',
    },
  });
  try {
    expect(acceleratedTimers).toBeGreaterThan(0);
    const afterStartSeq = telemetry.sink.lastSeq();
    await vi.waitFor(() => {
      const workerSpans = telemetry.sink.query({ signal: 'trace', afterSeq: afterStartSeq }).filter(
        (r) => r.signal === 'trace' && r.name === 'sqlite.select.management_flows',
      );
      expect(workerSpans.length).toBeGreaterThan(0);
    }, { timeout: 2_000 });
  } finally {
    setIntervalSpy.mockRestore();
    await server.close();
    await telemetry.shutdown();
  }

  const traceRecords = telemetry.sink.query({ signal: 'trace' }).filter((r) => r.signal === 'trace');
  const startupSpan = traceRecords.find((r) => r.name === 'server.startup');
  expect(startupSpan).toBeDefined();

  const workerSpans = traceRecords.filter((r) => r.name === 'sqlite.select.management_flows');
  expect(workerSpans.length).toBeGreaterThan(0);
  for (const span of workerSpans) {
    expect(span.traceId).not.toBe(startupSpan!.traceId);
    expect(span.parentSpanId).not.toBe(startupSpan!.spanId);
    expect(span.parentSpanId).toBeUndefined();
  }
});
