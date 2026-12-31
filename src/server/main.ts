import {
  attachTelemetryFileSink,
  attachTelemetryStdout,
  backendTelemetry,
  backendTelemetryReady,
  shutdownBackendTelemetry,
} from './core/bootstrap.js';
import { timingSafeEqual } from 'node:crypto';
import { accessSync, constants, copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { context, ROOT_CONTEXT, SpanStatusCode, trace } from '@opentelemetry/api';
import type { onRequestAsyncHookHandler } from 'fastify';
import type { BuildDto } from '../shared/core/schemas.js';
import { buildApp } from './core/app.js';
import {
  CLI_STOP_DEADLINE_MS,
  DEFAULT_GITHUB_CLIENT_ID,
  DEFAULT_HTTP_PORT,
  DESKTOP_CHANNEL_TOKEN_PATTERN,
  DESKTOP_ORIGIN,
  SUPPORTED_CONTAINER_FILESYSTEMS,
} from './core/constants.js';
import { InstanceLockError, lockDataDirectory } from './core/persistence/instance-lock.js';
import { INVALID_SCHEMA_MESSAGE } from './core/persistence/constants.js';
import {
  assertUpgradable, DatabaseTooNewError, hasCurrentSchema, migrate, SCHEMA_VERSION, UpgradeBlockedError, UpgradeTooOldError,
} from './core/persistence/migrations.js';
import { openDatabase } from './core/persistence/open.js';
import { startDatabaseUpkeep } from './core/persistence/upkeep.js';
import { recordSafeFailure } from './core/telemetry/errors.js';
import { logEvent } from './core/telemetry/logger.js';
import type { BackendTelemetry } from './core/telemetry/sdk.js';
import type { TelemetryStdoutStream } from './core/telemetry/sink.js';
import {
  assertCanStartWithoutVault,
  CredentialCleanupError,
  CredentialRestoreError,
  inspectCatalogWithSdk,
} from './slices/identity/module.js';
import {
  openManagementRuntime,
  type ManagementOptions,
} from './core/composition/management-runtime.js';
import {
  createFactoryInstanceStore,
  issueOperatorCode,
  ManagementVaultError,
  OwnerAppError,
  rebindManagedOwner,
} from './slices/settings/module.js';
import { GitUnavailableError } from './slices/agents/module.js';
import { parseRepositoryAutoSyncPolicy } from './slices/repositories/module.js';
import { registerLocalRepository } from './slices/repo-connectors/module.js';
import { updateKind } from './slices/updates/module.js';
import { onlyForHost } from './core/http/host.js';
import { ApiFailure, sendProblem } from './core/http/problems.js';

await backendTelemetryReady;

interface StartupOptions {
  dataDir: string;
  artifactDir: string;
  port: number;
  container?: boolean;
  loopback?: boolean;
  logger?: boolean;
  management?: ManagementOptions;
  desktop?: {
    channelToken: string;
    requestVaultKey?: () => Promise<void>;
    /** Called before an upgrade begins. It can take minutes, and the app gives a start less time than that. */
    announceUpgrade?: () => Promise<void>;
  };
  telemetry?: BackendTelemetry;
  attachTelemetryFile?: boolean;
  /** Replaces the global `fetch` for everything the managed runtime asks of the network, so tests can answer for GitHub. */
  fetch?: typeof fetch;
}

/** Optional telemetry and stdio stream overrides supplied to {@link runCli}. */
interface CliRuntimeOptions {
  telemetry?: BackendTelemetry;
  stdout?: TelemetryStdoutStream;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  attachTelemetryFile?: boolean;
}

const supportedDataFilesystems = new Set<string>(SUPPORTED_CONTAINER_FILESYSTEMS);
const dataDirErrorCodes = new Set(['ENOENT', 'EACCES', 'EPERM']);
const invalidPort = 'PORT must be a valid TCP port.';
const invalidDataDirectory = 'Factory data path must be a directory.';
const invalidContainerDataMount = 'The container requires a private, writable mount at /data on ext4, XFS, Btrfs, or ZFS.';
const startupFailureCodes: Readonly<Record<string, string>> = {
  [invalidPort]: 'INVALID_PORT',
  [invalidDataDirectory]: 'INVALID_DATA_DIRECTORY',
  [invalidContainerDataMount]: 'INVALID_CONTAINER_DATA_MOUNT',
  [INVALID_SCHEMA_MESSAGE]: 'DATABASE_SCHEMA_INVALID',
  'Management mode requires a canonical HTTPS public origin.': 'INVALID_PUBLIC_ORIGIN',
  'Setup codes require an interactive operator terminal.': 'SETUP_TERMINAL_REQUIRED',
  'Local repository registration requires a terminal.': 'LOCAL_GIT_TERMINAL_REQUIRED',
  'Owner rebind requires an interactive operator terminal.': 'REBIND_TERMINAL_REQUIRED',
};
export const desktopOrigin = DESKTOP_ORIGIN;
// Public Client ID of the arolariu-software-factory GitHub App (device flow enabled; not a secret).
export const defaultGitHubClientId = DEFAULT_GITHUB_CLIENT_ID;
const channelPattern = DESKTOP_CHANNEL_TOKEN_PATTERN;
export class StartupAssetsError extends Error {}
export class DataDirectoryUnavailableError extends Error {}

function isDataDirFsError(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && typeof (error as { code?: unknown }).code === 'string'
    && dataDirErrorCodes.has((error as { code: string }).code);
}

/** Maps a known startup exception or invariant failure to its machine-readable reason code. */
export function classifyStartupFailureCode(error: unknown): string | undefined {
  if (error instanceof ApiFailure) return error.code;
  if (error instanceof StartupAssetsError) return 'STARTUP_ASSETS_INVALID';
  if (error instanceof InstanceLockError) return 'INSTANCE_LOCKED';
  if (error instanceof DatabaseTooNewError) return 'DATABASE_TOO_NEW';
  if (error instanceof UpgradeTooOldError) return 'UPGRADE_TOO_OLD';
  if (error instanceof UpgradeBlockedError) return 'UPGRADE_BLOCKED';
  if (error instanceof CredentialCleanupError) return 'CREDENTIAL_CLEANUP_FAILED';
  if (error instanceof OwnerAppError) return 'OWNER_APP_INVALID';
  if (error instanceof CredentialRestoreError || error instanceof ManagementVaultError) return 'VAULT_ERROR';
  if (error instanceof DataDirectoryUnavailableError) return 'DATA_DIRECTORY_UNAVAILABLE';
  if (error instanceof GitUnavailableError) return 'GIT_UNAVAILABLE';
  if (error instanceof Error && Object.hasOwn(startupFailureCodes, error.message)) {
    return startupFailureCodes[error.message];
  }
  return undefined;
}

function readAssets(artifactDir: string) {
  try {
    if (!statSync(join(artifactDir, 'web', 'index.html')).isFile() || !statSync(join(artifactDir, 'web', 'assets')).isDirectory()) {
      throw new Error('Invalid compiled asset path.');
    }
    return JSON.parse(readFileSync(join(artifactDir, 'build.json'), 'utf8')) as BuildDto;
  } catch {
    throw new StartupAssetsError('The compiled portal assets or build metadata are missing or invalid.');
  }
}

/** Answers only the desktop app, which proves itself with `token` on every request. */
function onlyForDesktop(token: string): onRequestAsyncHookHandler {
  const expected = Buffer.from(token, 'hex');
  return async (request, reply) => {
    const { headers, raw } = request;
    const supplied = headers['x-factory-desktop-channel'];
    const allowed = headers.host === `127.0.0.1:${raw.socket.localPort}` &&
      headers.origin === desktopOrigin && typeof supplied === 'string' &&
      channelPattern.test(supplied) && timingSafeEqual(expected, Buffer.from(supplied, 'hex'));
    if (!allowed) return sendProblem(new ApiFailure('NOT_FOUND'), request, reply);
  };
}

/** Asserts `/data` is a private (`0700`) container mount backed by ext4, XFS, Btrfs, or ZFS. */
export function verifyContainerData(dataDir: string, mode: number, mountInfo: string): void {
  const filesystem = mountInfo.split('\n')
    .findLast((line) => line.split(' ')[4] === '/data')?.split(' - ')[1]?.split(' ')[0];
  if (dataDir !== '/data' || !filesystem || !supportedDataFilesystems.has(filesystem) || (mode & 0o077) !== 0) {
    throw new Error(invalidContainerDataMount);
  }
}

function verifyDataDirectory(dataDir: string, container: boolean | undefined): void {
  let info;
  try {
    info = statSync(dataDir);
  } catch (error) {
    if (isDataDirFsError(error)) {
      throw new DataDirectoryUnavailableError('Factory data directory is missing or not writable.', { cause: error });
    }
    throw error;
  }
  if (!info.isDirectory()) throw new Error(invalidDataDirectory);
  if (container) verifyContainerData(dataDir, info.mode, readFileSync('/proc/self/mountinfo', 'utf8'));
  try {
    accessSync(dataDir, constants.W_OK);
  } catch (error) {
    if (isDataDirFsError(error)) {
      throw new DataDirectoryUnavailableError('Factory data directory is missing or not writable.', { cause: error });
    }
    throw error;
  }
}

function parsePort(value: string): number {
  if (!/^[0-9]+$/.test(value) || Number(value) === 0) throw new Error(invalidPort);
  return Number(value);
}

function withSpan<T>(
  name: string,
  attributes: Record<string, string>,
  fn: () => Promise<T>,
): Promise<T> {
  return trace.getTracer('software-factory').startActiveSpan(name, { attributes }, async (span) => {
    try {
      const result = await fn();
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}

/**
 * Locks the data directory, migrates SQLite, composes the Factory runtime, and binds the HTTP listener.
 * `desktop` tells what waits for the owner. Only the desktop app's entry point reads it.
 */
export async function startServer(options: StartupOptions) {
  const { port, artifactDir, logger = false } = options;
  const { desktop, management: managed } = options;
  if (desktop && (port !== 0 || options.container ||
    options.management?.publicOrigin !== desktopOrigin || !options.management.loadVaultKey ||
    !channelPattern.test(desktop.channelToken))) {
    throw new Error('Desktop runtime requires ephemeral loopback, a native channel and a native vault key.');
  }
  const dataDir = resolve(options.dataDir);
  if (!Number.isInteger(port) || port < (options.container ? 1 : 0) || port > 65535) throw new Error(invalidPort);
  verifyDataDirectory(dataDir, options.container);

  const release = lockDataDirectory(dataDir);
  const telemetry = options.telemetry ?? backendTelemetry;
  const shouldAttachFile = options.attachTelemetryFile ?? !telemetry.config.isTestRuntime;
  if (shouldAttachFile) {
    if (options.telemetry) options.telemetry.attachFileSink(dataDir);
    else attachTelemetryFileSink(dataDir);
  }

  let db: ReturnType<typeof openDatabase> | undefined;
  let management: ReturnType<typeof openManagementRuntime> | undefined;
  let stopUpkeep: (() => void) | undefined;
  let draining = false;

  return withSpan('server.startup', {}, async () => {
    try {
      const build = readAssets(artifactDir);
      const opened = openDatabase(join(dataDir, 'factory.sqlite'), 'factory', { inspect: (file) => { assertUpgradable(file); } });
      db = opened;
      const currentVersion = db.pragma('user_version', { simple: true }) as number;
      if (currentVersion > 0 && currentVersion < SCHEMA_VERSION) {
        await desktop?.announceUpgrade?.();
        await withSpan('db.pre_migration_backup', {
          'db.system': 'sqlite',
          'db.operation': 'backup',
        }, async () => {
          const backupDir = join(dataDir, 'backups', `pre-migration-v${currentVersion}-to-v${SCHEMA_VERSION}-${Date.now()}`);
          mkdirSync(backupDir, { recursive: true, mode: 0o700 });
          await opened.backup(join(backupDir, 'factory.sqlite'));
          const vaultFile = join(dataDir, 'credentials.sqlite');
          const vaultInfo = statSync(vaultFile, { throwIfNoEntry: false });
          if (vaultInfo) {
            const destination = join(backupDir, 'credentials.sqlite');
            // Enabling WAL on an empty file would initialize it before checking application references.
            if (vaultInfo.size === 0) return copyFileSync(vaultFile, destination);
            const vaultDb = openDatabase(vaultFile, 'vault', { fileMustExist: true });
            try {
              await vaultDb.backup(destination);
            } finally {
              vaultDb.close();
            }
          }
        });
      }
      await withSpan('db.migrate', {
        'db.system': 'sqlite',
        'db.instance': 'factory',
        'db.operation': 'migrate',
      }, async () => {
        migrate(opened);
      });
      if (!hasCurrentSchema(db)) throw new Error(INVALID_SCHEMA_MESSAGE);
      stopUpkeep = startDatabaseUpkeep(db);
      createFactoryInstanceStore(db).get();
      if (desktop?.requestVaultKey || !managed) assertCanStartWithoutVault(db);
      if (desktop?.requestVaultKey) await desktop.requestVaultKey();
      if (managed) management = openManagementRuntime(db, dataDir, {
        ...managed,
        release: build.revision ?? 'development',
        update: { kind: updateKind({ container: options.container, desktop: desktop !== undefined }), version: build.version },
      }, options.fetch);
      const portal = management?.portal;
      const app = await buildApp({
        db, staticRoot: join(artifactDir, 'web'), build, isDraining: () => draining, logger, telemetry,
        ...(portal && { portal }),
        ...(management && { management: desktop ? { ...management, nativeSetup: true } : management }),
        gate: desktop ? onlyForDesktop(desktop.channelToken) : management && onlyForHost(management.origin),
      });
      // Bind the TCP listener and recurring background workers under ROOT_CONTEXT so incoming HTTP
      // requests and timers never inherit the transient server.startup AsyncLocalStorage span.
      const address = await context.with(ROOT_CONTEXT, () =>
        app.listen({ host: desktop || options.loopback ? '127.0.0.1' : '0.0.0.0', port }),
      );
      context.with(ROOT_CONTEXT, () => management?.start());
      const close = async () => {
        if (draining) return;
        draining = true;
        await withSpan('server.shutdown', {}, async () => {
          telemetry.sink.closeAllStreams();
          management?.stop();
          try {
            await app.close();
          } finally {
            try {
              await management?.close();
            } finally {
              stopUpkeep?.();
              try { opened.close(); } finally { release(); }
            }
          }
        });
      };
      return { address, close, ...(management?.desktop && { desktop: management.desktop }) };
    } catch (error) {
      try {
        await management?.close();
      } finally {
        stopUpkeep?.();
        try { db?.close(); } finally { release(); }
      }
      throw error;
    }
  });
}

/** Parses CLI flags and environment variables, executes operator subcommands, or starts the Factory server. */
export async function runCli(
  env = process.env,
  args = process.argv,
  artifactDir = fileURLToPath(new URL('../', import.meta.url)),
  runtimeOptions?: CliRuntimeOptions,
) {
  const shutdownTelemetry = () => runtimeOptions?.telemetry
    ? runtimeOptions.telemetry.shutdown()
    : shutdownBackendTelemetry();
  try {
    // File-based sign-in is retired. The value is a private path, so never log it.
    if (env['FACTORY_IDENTITY_CONFIG_FILE'] !== undefined) {
      logEvent('warn', 'LEGACY_IDENTITY_IGNORED');
    }
    const container = args.includes('--container');
    const port = parsePort(env['PORT'] ?? String(DEFAULT_HTTP_PORT));
    const configuredDir = env['FACTORY_DATA_DIR'];
    const dataDir = configuredDir ?? (container ? '/data' : resolve(artifactDir, '..', 'data'));
    const publicOrigin = env['FACTORY_PUBLIC_ORIGIN'] ?? (container ? '' : `http://127.0.0.1:${port}`);
    const githubClientId = env['FACTORY_GITHUB_CLIENT_ID'] ?? env['FACTORY_GITHUB_PORTAL_CLIENT_ID'] ?? defaultGitHubClientId;
    if (args[2] === 'setup-code') {
      const code = issueOperatorCode(dataDir, publicOrigin, process.stdout.isTTY === true);
      process.stdout.write(`${code.code}\n`);
      return undefined;
    }
    if (args[2] === 'register-local-repo') {
      if (!process.stdout.isTTY) throw new Error('Local repository registration requires a terminal.');
      await registerLocalRepository(dataDir, process.cwd());
      process.stdout.write('Repository available for 10 minutes in Repositories > Connect repository > Classic Git.\n');
      return undefined;
    }
    if (args[2] === 'rebind-github-app') {
      await rebindManagedOwner(dataDir, publicOrigin, githubClientId, env['FACTORY_GITHUB_REBIND_CLIENT_ID'],
        process.stdout.isTTY === true, console.log);
      console.log('Owner verified. Start Factory with the replacement Client ID and sign in again.');
      return undefined;
    }
    const repositoryAutoSync = parseRepositoryAutoSyncPolicy(env);
    if (!container && configuredDir === undefined) mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const activeTelemetry = runtimeOptions?.telemetry ?? backendTelemetry;
    const shouldAttachStdout = runtimeOptions?.stdout !== undefined || !activeTelemetry.config.isTestRuntime;
    if (shouldAttachStdout) {
      if (runtimeOptions?.telemetry) runtimeOptions.telemetry.attachStdout(runtimeOptions.stdout);
      else attachTelemetryStdout(runtimeOptions?.stdout);
    }
    const server = await startServer({
      dataDir,
      port,
      artifactDir,
      container,
      loopback: !container,
      logger: true,
      ...(runtimeOptions?.telemetry ? { telemetry: runtimeOptions.telemetry } : {}),
      ...(runtimeOptions?.attachTelemetryFile !== undefined
        ? { attachTelemetryFile: runtimeOptions.attachTelemetryFile }
        : {}),
      management: {
        publicOrigin,
        githubClientId,
        inspectCopilot: inspectCatalogWithSdk,
        repositoryAutoSync,
      },
    });
    const onSignal = () => { void stop(); };
    const stop = async () => {
      process.off('SIGTERM', onSignal).off('SIGINT', onSignal);
      const deadline = setTimeout(() => process.exit(1), CLI_STOP_DEADLINE_MS).unref();
      try {
        try {
          await server.close();
        } finally {
          await shutdownTelemetry();
        }
      } finally {
        clearTimeout(deadline);
      }
    };
    process.once('SIGTERM', onSignal).once('SIGINT', onSignal);
    return { ...server, close: stop };
  } catch (error) {
    const knownCode = classifyStartupFailureCode(error);
    let failureCode: string;
    if (knownCode) {
      failureCode = knownCode;
      recordSafeFailure(knownCode, 'error', { 'reason.code': knownCode });
    } else {
      const info = recordSafeFailure(error, 'error', {
        'error.code': 'SERVER_START_FAILED',
        'reason.code': 'SERVER_START_FAILED',
      });
      failureCode = info.code;
    }
    const stderrStream = runtimeOptions?.stderr ?? process.stderr;
    try {
      stderrStream.write(`Factory startup failed: ${failureCode}\n`);
      if (failureCode === 'DATABASE_TOO_NEW') {
        stderrStream.write('A newer version has used this data. Start that version, or restore the backup from before its upgrade. Nothing was changed.\n');
      } else if (failureCode === 'UPGRADE_TOO_OLD') {
        stderrStream.write("This database is from an older version, so this build can't upgrade it. Start a build of commit a87f8565f once, then start this one. Nothing was changed.\n");
      } else if (error instanceof UpgradeBlockedError) {
        stderrStream.write(`Some stored data doesn't fit this version, so nothing was changed. Keep using the previous version.${error.table ? ` Table: ${error.table}.` : ''}\n`);
      } else if (failureCode === 'CREDENTIAL_CLEANUP_FAILED') {
        stderrStream.write(`${CredentialCleanupError.recovery}\n`);
      } else if (error instanceof CredentialRestoreError) {
        stderrStream.write(`${CredentialRestoreError.recovery}\n`);
      }
    } catch {
      // Never fail CLI error reporting if stderr is closed or unwritable.
    }
    await shutdownTelemetry();
    process.exitCode = 1;
    return undefined;
  }
}

if (import.meta.main) await runCli();
