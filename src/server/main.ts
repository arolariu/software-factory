import {
  attachTelemetryFileSink,
  attachTelemetryStdout,
  backendTelemetry,
  backendTelemetryReady,
  shutdownBackendTelemetry,
} from './core/bootstrap.js';
import { timingSafeEqual } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { context, ROOT_CONTEXT, SpanStatusCode, trace } from '@opentelemetry/api';
import { parseAdvertiseAddresses } from './slices/runners/module.js';
import { buildApp, type BuildAppOptions, type BuildMetadata } from './core/app.js';
import {
  CLI_STOP_DEADLINE_MS,
  DEFAULT_GITHUB_CLIENT_ID,
  DEFAULT_HTTP_PORT,
  DESKTOP_CHANNEL_TOKEN_PATTERN,
  DESKTOP_ORIGIN,
  MAX_TCP_PORT,
  MIN_TCP_PORT,
  SUPPORTED_CONTAINER_FILESYSTEMS,
} from './core/constants.js';
import { InstanceLockError, lockDataDirectory } from './core/persistence/instance-lock.js';
import { hasCurrentSchema, migrate, schemaVersion } from './core/persistence/migrations.js';
import { openDatabase } from './core/persistence/open.js';
import { recordSafeFailure } from './core/telemetry/errors.js';
import type { BackendTelemetry } from './core/telemetry/sdk.js';
import type { TelemetryStdoutStream } from './core/telemetry/sink.js';
import { inspectCatalogWithSdk } from './slices/identity/module.js';
import { openIdentityPortal, type IdentityFiles } from './core/composition/portal.js';
import {
  openManagementRuntime,
  type ManagementOptions,
} from './core/composition/management-runtime.js';
import {
  createFactoryInstanceStore,
  createSetupStore,
  issueOperatorCode,
  ManagementVaultError,
  OwnerAppError,
  rebindManagedOwner,
} from './slices/settings/module.js';
import { parseRepositoryAutoSyncPolicy } from './slices/repositories/module.js';
import { registerLocalRepository } from './slices/repo-connectors/module.js';
import { ApiFailure } from './core/http/problems.js';
import { cloudTrialOrigin, type TrialTarget } from './slices/tasks/module.js';

await backendTelemetryReady;

interface StartupOptions {
  dataDir: string;
  artifactDir: string;
  port: number;
  container?: boolean;
  loopback?: boolean;
  logger?: boolean;
  identity?: IdentityFiles;
  management?: ManagementOptions;
  desktop?: { channelToken: string };
  cloudTrial?: TrialTarget;
  telemetry?: BackendTelemetry;
  attachTelemetryFile?: boolean;
}

/** Optional telemetry and stdio stream overrides supplied to {@link runCli}. */
export interface CliRuntimeOptions {
  telemetry?: BackendTelemetry;
  stdout?: TelemetryStdoutStream;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  attachTelemetryFile?: boolean;
}

const supportedDataFilesystems = new Set<string>(SUPPORTED_CONTAINER_FILESYSTEMS);
const dataDirErrorCodes = new Set(['ENOENT', 'EACCES', 'EPERM']);
const invalidPort = 'PORT must be a valid TCP port.';
const invalidGatewayPort = 'FACTORY_GATEWAY_PORT must be a valid UDP port.';
const invalidDataDirectory = 'Factory data path must be a directory.';
const invalidContainerDataMount = 'The container requires a private, writable mount at /data on ext4, XFS, Btrfs, or ZFS.';
const invalidDatabaseSchema = 'The database is missing required schema objects.';
const conflictingIdentityMode = 'Configure either management mode or legacy identity, not both.';
const claimedLegacyIdentityUnsupported = 'A claimed management instance cannot use legacy identity.';
const startupFailureCodes: Readonly<Record<string, string>> = {
  [invalidPort]: 'INVALID_PORT',
  [invalidGatewayPort]: 'INVALID_GATEWAY_PORT',
  [invalidDataDirectory]: 'INVALID_DATA_DIRECTORY',
  [invalidContainerDataMount]: 'INVALID_CONTAINER_DATA_MOUNT',
  [invalidDatabaseSchema]: 'DATABASE_SCHEMA_INVALID',
  [conflictingIdentityMode]: 'CONFLICTING_IDENTITY_MODE',
  [claimedLegacyIdentityUnsupported]: 'CLAIMED_LEGACY_IDENTITY_UNSUPPORTED',
  'FACTORY_GATEWAY_ADVERTISE_ADDR must contain comma-separated IP:port or [IPv6]:port socket addresses.': 'INVALID_GATEWAY_ADVERTISE_ADDR',
  'Legacy file-configured identity mode is not supported. Software Factory runs in live mode only.': 'LEGACY_IDENTITY_UNSUPPORTED',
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
  if (error instanceof OwnerAppError) return 'OWNER_APP_INVALID';
  if (error instanceof ManagementVaultError) return 'VAULT_ERROR';
  if (error instanceof DataDirectoryUnavailableError) return 'DATA_DIRECTORY_UNAVAILABLE';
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
    return JSON.parse(readFileSync(join(artifactDir, 'build.json'), 'utf8')) as BuildMetadata;
  } catch {
    throw new StartupAssetsError('The compiled portal assets or build metadata are missing or invalid.');
  }
}

function desktopChannel(token: string): NonNullable<BuildAppOptions['allowRequest']> {
  const expected = Buffer.from(token, 'hex');
  return ({ headers, raw }) => {
    const supplied = headers['x-factory-desktop-channel'];
    const origin = headers.origin;
    return headers.host === `127.0.0.1:${raw.socket.localPort}` &&
      origin === desktopOrigin && typeof supplied === 'string' &&
      channelPattern.test(supplied) && timingSafeEqual(expected, Buffer.from(supplied, 'hex'));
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

/** Parses and validates an optional `FACTORY_GATEWAY_PORT` UDP port string (`1..65535`). */
export function parseGatewayPort(value: string | undefined): number | null {
  if (value === undefined) return null;
  if (!/^[0-9]+$/.test(value)) throw new Error(invalidGatewayPort);
  const port = Number(value);
  if (!Number.isInteger(port) || port < MIN_TCP_PORT || port > MAX_TCP_PORT) throw new Error(invalidGatewayPort);
  return port;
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

/** Locks the data directory, migrates SQLite, composes the Factory runtime, and binds the HTTP listener. */
export async function startServer(options: StartupOptions) {
  const { port, artifactDir, logger = false } = options;
  const { desktop, cloudTrial, management: managed } = options;
  if (desktop && (port !== 0 || options.container || options.identity ||
    options.management?.publicOrigin !== desktopOrigin || !options.management.loadVaultKey ||
    !channelPattern.test(desktop.channelToken))) {
    throw new Error('Desktop runtime requires ephemeral loopback, a native channel and a native vault key.');
  }
  if (cloudTrial && (port !== 0 || desktop || options.container || options.identity ||
    !managed?.githubClientId || !managed.inspectCopilot || managed.publicOrigin !== cloudTrialOrigin)) {
    throw new Error('The Cloud trial requires isolated loopback and managed GitHub authorization.');
  }
  const expectedHost = cloudTrial && new URL(cloudTrialOrigin).host;
  const allowRequest = desktop ? desktopChannel(desktop.channelToken)
    : expectedHost ? ((request) => request.headers.host === expectedHost) satisfies NonNullable<BuildAppOptions['allowRequest']>
      : undefined;
  const dataDir = resolve(options.dataDir);
  if (!Number.isInteger(port) || port < (options.container ? 1 : 0) || port > 65535) throw new Error(invalidPort);
  parseAdvertiseAddresses(managed?.gatewayAdvertiseAddr);
  verifyDataDirectory(dataDir, options.container);
  if (cloudTrial && readdirSync(dataDir).length !== 0) throw new Error('The Cloud trial requires an empty data directory.');

  const release = lockDataDirectory(dataDir);
  const telemetry = options.telemetry ?? backendTelemetry;
  const shouldAttachFile = options.attachTelemetryFile ?? !telemetry.config.isTestRuntime;
  if (shouldAttachFile) {
    if (options.telemetry) options.telemetry.attachFileSink(dataDir);
    else attachTelemetryFileSink(dataDir);
  }

  let db: ReturnType<typeof openDatabase> | undefined;
  let auth: ReturnType<typeof openIdentityPortal> | undefined;
  let management: ReturnType<typeof openManagementRuntime> | undefined;
  let draining = false;

  return withSpan('server.startup', {}, async () => {
    try {
      const build = readAssets(artifactDir);
      const opened = openDatabase(join(dataDir, 'factory.sqlite'));
      db = opened;
      const currentVersion = db.pragma('user_version', { simple: true }) as number;
      if (currentVersion > 0 && currentVersion < schemaVersion) {
        await withSpan('db.pre_migration_backup', {
          'db.system': 'sqlite',
          'db.operation': 'backup',
        }, async () => {
          const backupDir = join(dataDir, 'backups', `pre-migration-v${currentVersion}-to-v${schemaVersion}-${Date.now()}`);
          mkdirSync(backupDir, { recursive: true, mode: 0o700 });
          await opened.backup(join(backupDir, 'factory.sqlite'));
          const vaultFile = join(dataDir, 'credentials.sqlite');
          if (existsSync(vaultFile)) {
            const vaultDb = openDatabase(vaultFile);
            try {
              await vaultDb.backup(join(backupDir, 'credentials.sqlite'));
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
      if (!hasCurrentSchema(db)) throw new Error(invalidDatabaseSchema);
      createFactoryInstanceStore(db).get();
      if (options.management && options.identity) throw new Error(conflictingIdentityMode);
      if (options.identity && createSetupStore(db).owner()) throw new Error(claimedLegacyIdentityUnsupported);
      if (managed) management = openManagementRuntime(db, dataDir, {
        ...managed,
        artifactDir: managed.artifactDir ?? artifactDir,
        container: managed.container ?? Boolean(options.container),
        release: build.revision ?? 'development',
      }, undefined, cloudTrial);
      if (options.identity) auth = openIdentityPortal(db, dataDir, options.identity);
      const portal = auth?.portal ?? management?.portal;
      const app = await buildApp({
        db, staticRoot: join(artifactDir, 'web'), build, isDraining: () => draining, logger, telemetry,
        ...(portal && { portal }),
        ...(management && { management: desktop ? { ...management, nativeSetup: true } : management }),
        ...(allowRequest && { allowRequest }),
      });
      // Bind the TCP listener and recurring background workers under ROOT_CONTEXT so incoming HTTP
      // requests and timers never inherit the transient server.startup AsyncLocalStorage span.
      const address = await context.with(ROOT_CONTEXT, () =>
        app.listen({ host: desktop || cloudTrial || options.loopback ? '127.0.0.1' : '0.0.0.0', port }),
      );
      context.with(ROOT_CONTEXT, () => {
        auth?.start();
        management?.start();
      });
      const close = async () => {
        if (draining) return;
        draining = true;
        await withSpan('server.shutdown', {}, async () => {
          telemetry.sink.closeAllStreams();
          auth?.stop();
          management?.stop();
          try {
            await app.close();
          } finally {
            try {
              await auth?.close();
              await management?.close();
            } finally {
              try { opened.close(); } finally { release(); }
            }
          }
        });
      };
      return { address, close };
    } catch (error) {
      try {
        await auth?.close();
        await management?.close();
      } finally {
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
    if (env['FACTORY_IDENTITY_CONFIG_FILE'] !== undefined) {
      throw new Error('Legacy file-configured identity mode is not supported. Software Factory runs in live mode only.');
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
      process.stdout.write('Repository available for 10 minutes in Settings > Connections > Classic Git.\n');
      return undefined;
    }
    if (args[2] === 'rebind-github-app') {
      await rebindManagedOwner(dataDir, publicOrigin, githubClientId, env['FACTORY_GITHUB_REBIND_CLIENT_ID'],
        process.stdout.isTTY === true, console.log);
      console.log('Owner verified. Start Factory with the replacement Client ID and sign in again.');
      return undefined;
    }
    const repositoryAutoSync = parseRepositoryAutoSyncPolicy(env);
    const gatewayPort = parseGatewayPort(env['FACTORY_GATEWAY_PORT']);
    const gatewayBin = env['FACTORY_GATEWAY_BIN'];
    const gatewayAdvertiseAddr = env['FACTORY_GATEWAY_ADVERTISE_ADDR'];
    parseAdvertiseAddresses(gatewayAdvertiseAddr);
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
        ...(gatewayBin !== undefined && { gatewayBin }),
        ...(gatewayPort !== null && { gatewayPort }),
        ...(gatewayAdvertiseAddr !== undefined && { gatewayAdvertiseAddr }),
      },
    });
    const stop = async () => {
      process.off('SIGTERM', stop).off('SIGINT', stop);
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
    process.once('SIGTERM', stop).once('SIGINT', stop);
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
    } catch {
      // Never fail CLI error reporting if stderr is closed or unwritable.
    }
    await shutdownTelemetry();
    process.exitCode = 1;
    return undefined;
  }
}

if (import.meta.main) await runCli();
