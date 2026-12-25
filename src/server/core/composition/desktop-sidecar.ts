import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { classifyStartupFailureCode, defaultGitHubClientId, desktopOrigin, startServer } from '../../main.js';
import { inspectCatalogWithSdk } from '../../slices/identity/module.js';
import { parseRepositoryAutoSyncPolicy } from '../../slices/repositories/module.js';
import { shutdownBackendTelemetry } from '../bootstrap.js';
import { domainOperation } from '../telemetry/domain.js';
import { logEvent } from '../telemetry/logger.js';
import type { BackendTelemetry } from '../telemetry/sdk.js';
import { startDesktopStatus } from './desktop-status.js';

/** Exact byte length of the private binary startup frame piped into `desktop-sidecar` (`32 + 32`). */
const DESKTOP_STARTUP_FRAME_BYTES = 64;

/** Byte offset splitting the 32-byte desktop channel token from the 32-byte vault key. */
const DESKTOP_CHANNEL_TOKEN_BYTES = 32;

/** Maximum wait time (ms) for the parent supervisor to deliver the 64-byte desktop startup frame. */
const DESKTOP_STARTUP_FRAME_TIMEOUT_MS = 10_000;

/** Error message raised when the desktop sidecar startup frame is truncated, oversized, or timed out. */
const INVALID_DESKTOP_STARTUP_FRAME_MESSAGE = 'Invalid desktop startup frame.';

/** Error message raised when unexpected bytes arrive on the desktop sidecar lifetime control pipe. */
const INVALID_DESKTOP_CONTROL_STREAM_MESSAGE = 'Invalid desktop control stream.';

/** Startup configuration for the Tauri desktop sidecar process (`runDesktopSidecar`). */
interface DesktopSidecarOptions {
  dataDir: string;
  artifactDir: string;
  /** The supervisor needs permission to create a first key for an existing application DB. */
  vaultKeyPreflight?: boolean;
  githubClientId?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  signal?: AbortSignal | undefined;
  telemetry?: BackendTelemetry | undefined;
  attachTelemetryFile?: boolean | undefined;
}

function startupCode(error: unknown) {
  switch (classifyStartupFailureCode(error)) {
    case 'STARTUP_ASSETS_INVALID': return 'assets';
    case 'INSTANCE_LOCKED': return 'locked';
    case 'OWNER_APP_INVALID': return 'owner';
    case 'VAULT_ERROR': return 'vault';
    case 'DATABASE_TOO_NEW': return 'too-new';
    case 'UPGRADE_TOO_OLD': return 'too-old';
    case 'UPGRADE_BLOCKED': return 'upgrade';
    case 'CREDENTIAL_CLEANUP_FAILED': return 'cleanup';
    case 'GIT_UNAVAILABLE': return 'git';
    default: return 'startup';
  }
}

/**
 * Signals `SIGTERM` to the owned Unix process group (`-pid`) during sidecar shutdown.
 * No-ops on Windows or PID `<= 1` and ignores `ESRCH`.
 */
export function terminateOwnedProcessGroup(
  pid = process.pid,
  platform: NodeJS.Platform = process.platform,
  kill: (target: number, signal?: NodeJS.Signals) => boolean = process.kill.bind(process),
): void {
  if (platform === 'win32' || pid <= 1) return;
  try {
    // Only signals processes in our own process group, which the supervisor made with setsid().
    kill(-pid, 'SIGTERM');
  } catch {
    // Ignore ESRCH when not running as a process-group leader or no members remain.
  }
}

/**
 * Runs the Tauri desktop sidecar lifecycle: reads the 64-byte channel+vault startup frame from
 * `control`, boots the loopback-bound Factory server, writes `ready <port>\n` (or `error <code>\n`)
 * to `readiness`, and shuts down cleanly when `control` closes or `options.signal` aborts.
 * After `ready`, `readiness` carries only the messages of `startDesktopStatus`, one per line.
 * For a vault-key preflight the supervisor waits for `key\n` before sending the second 32 bytes.
 * `upgrading\n` can come before either. From then on, the supervisor has no time limit.
 */
export async function runDesktopSidecar(
  control: Readable,
  readiness: Writable,
  options: DesktopSidecarOptions,
) {
  const reader = control.iterator({ destroyOnReturn: false });
  const frame = Buffer.alloc(DESKTOP_STARTUP_FRAME_BYTES);
  const shutdown = Promise.withResolvers<boolean>();
  let parentClosed = false;
  const finish = (clean: boolean) => {
    parentClosed = true;
    shutdown.resolve(clean);
  };
  // Without a listener, a pipe that breaks would end the process before the server has closed. Every write that fails
  // reports it again, but the log needs it only once.
  readiness.once('error', (error) => logEvent('error', 'DESKTOP_PIPE_BROKEN', {}, error));
  readiness.on('error', () => {});
  const writeReadiness = (line: string) => new Promise<void>((resolve, reject) => {
    readiness.write(line, (error) => error ? reject(error) : resolve());
  });
  let offset = 0;
  const readFrameThrough = async (end: number) => {
    const timeout = setTimeout(
      () => control.destroy(new Error(INVALID_DESKTOP_STARTUP_FRAME_MESSAGE)),
      DESKTOP_STARTUP_FRAME_TIMEOUT_MS,
    ).unref();
    try {
      await domainOperation('desktop.sidecar.ipc', {}, async () => {
        while (offset < end) {
          const { value, done } = await reader.next();
          if (done || !Buffer.isBuffer(value) || offset + value.length > end) {
            throw new Error(INVALID_DESKTOP_STARTUP_FRAME_MESSAGE);
          }
          offset += value.copy(frame, offset);
        }
      }, () => false, false);
    } finally {
      clearTimeout(timeout);
    }
    if (offset === frame.length) {
      void reader.next().then((result) => finish(result.done === true), () => finish(false));
    }
  };
  const requestVaultKey = async () => {
    if (parentClosed) throw new Error(INVALID_DESKTOP_CONTROL_STREAM_MESSAGE);
    await writeReadiness('key\n');
    await readFrameThrough(frame.length);
  };
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let status: ReturnType<typeof startDesktopStatus> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await readFrameThrough(options.vaultKeyPreflight ? DESKTOP_CHANNEL_TOKEN_BYTES : frame.length);
    if (options.signal) {
      onAbort = () => finish(true);
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const env = options.env ?? process.env;
      const repositoryAutoSync = parseRepositoryAutoSyncPolicy(env);
      server = await startServer({
        artifactDir: options.artifactDir,
        dataDir: options.dataDir,
        port: 0,
        ...(options.telemetry ? { telemetry: options.telemetry } : {}),
        ...(options.attachTelemetryFile !== undefined
          ? { attachTelemetryFile: options.attachTelemetryFile }
          : {}),
        desktop: {
          channelToken: frame.toString('hex', 0, DESKTOP_CHANNEL_TOKEN_BYTES),
          ...(options.vaultKeyPreflight ? { requestVaultKey } : {}),
          announceUpgrade: () => writeReadiness('upgrading\n'),
        },
        management: {
          publicOrigin: desktopOrigin,
          loadVaultKey: () => frame.subarray(DESKTOP_CHANNEL_TOKEN_BYTES),
          githubClientId: options.githubClientId ?? defaultGitHubClientId,
          inspectCopilot: inspectCatalogWithSdk,
          repositoryAutoSync,
          keepSignedIn: true,
        },
      });
    } catch (error) {
      if (!parentClosed) {
        await new Promise<void>((resolve) =>
          readiness.write(`error ${startupCode(error)}\n`, () => resolve()),
        );
      }
      throw error;
    }
    frame.fill(0);
    if (!parentClosed) {
      const port = new URL(server.address).port;
      await writeReadiness(`ready ${port}\n`);
      status = startDesktopStatus(server.desktop, readiness);
    }
    if (!(await shutdown.promise)) throw new Error(INVALID_DESKTOP_CONTROL_STREAM_MESSAGE);
  } finally {
    if (onAbort) options.signal?.removeEventListener('abort', onAbort);
    frame.fill(0);
    control.destroy();
    status?.stop();
    try {
      await server?.close();
    } finally {
      await (options.telemetry ? options.telemetry.shutdown() : shutdownBackendTelemetry());
    }
  }
}

if (import.meta.main) {
  const vaultKeyPreflight = process.argv[2] === '--vault-key-preflight';
  const [dataDir, githubClientId] = process.argv.slice(vaultKeyPreflight ? 3 : 2);
  if (!dataDir) {
    process.exitCode = 1;
    await shutdownBackendTelemetry();
  } else {
    const controller = new AbortController();
    // Handle SIGTERM (including Linux PR_SET_PDEATHSIG) via the same graceful shutdown path as stdin EOF.
    process.on('SIGTERM', () => controller.abort());
    try {
      await runDesktopSidecar(process.stdin, process.stdout, {
        dataDir,
        vaultKeyPreflight,
        artifactDir: fileURLToPath(new URL('../../../', import.meta.url)),
        signal: controller.signal,
        ...(githubClientId === undefined ? {} : { githubClientId }),
      });
    } catch {
      process.exitCode = 1;
    } finally {
      terminateOwnedProcessGroup();
    }
  }
}
