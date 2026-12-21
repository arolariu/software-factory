import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { shutdownBackendTelemetry } from '../../core/bootstrap.js';
import { domainOperation } from '../../core/telemetry/domain.js';
import { classifyStartupFailureCode, defaultGitHubClientId, desktopOrigin, startServer } from '../../main.js';
import { parseRepositoryAutoSyncPolicy } from '../repositories/sync.js';
import { inspectCatalogWithSdk } from '../identity/copilot-catalog.js';
import {
  DESKTOP_CHANNEL_TOKEN_BYTES,
  DESKTOP_STARTUP_FRAME_BYTES,
  DESKTOP_STARTUP_FRAME_TIMEOUT_MS,
  INVALID_DESKTOP_CONTROL_STREAM_MESSAGE,
  INVALID_DESKTOP_STARTUP_FRAME_MESSAGE,
} from './constants.js';
import type { DesktopSidecarOptions } from './types.js';

export type { DesktopSidecarOptions };

function startupCode(error: unknown) {
  switch (classifyStartupFailureCode(error)) {
    case 'STARTUP_ASSETS_INVALID': return 'assets';
    case 'INSTANCE_LOCKED': return 'locked';
    case 'OWNER_APP_INVALID': return 'owner';
    case 'VAULT_ERROR': return 'vault';
    case 'UPGRADE_BLOCKED': return 'upgrade';
    case 'CREDENTIAL_CLEANUP_FAILED': return 'cleanup';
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
    // Only signals processes in our own process group created by setpgid(0, 0).
    kill(-pid, 'SIGTERM');
  } catch {
    // Ignore ESRCH when not running as a process-group leader or no members remain.
  }
}

/**
 * Runs the Tauri desktop sidecar lifecycle: reads the 64-byte channel+vault startup frame from
 * `control`, boots the loopback-bound Factory server, writes `ready <port>\n` (or `error <code>\n`)
 * to `readiness`, and shuts down cleanly when `control` closes or `options.signal` aborts.
 */
export async function runDesktopSidecar(
  control: Readable,
  readiness: Writable,
  options: DesktopSidecarOptions,
) {
  const reader = control.iterator({ destroyOnReturn: false });
  const frame = Buffer.alloc(DESKTOP_STARTUP_FRAME_BYTES);
  const timeout = setTimeout(
    () => control.destroy(new Error(INVALID_DESKTOP_STARTUP_FRAME_MESSAGE)),
    DESKTOP_STARTUP_FRAME_TIMEOUT_MS,
  ).unref();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await domainOperation(
      'desktop.sidecar.ipc',
      {},
      async () => {
        let offset = 0;
        while (offset < frame.length) {
          const { value, done } = await reader.next();
          if (done || !Buffer.isBuffer(value) || offset + value.length > frame.length) {
            throw new Error(INVALID_DESKTOP_STARTUP_FRAME_MESSAGE);
          }
          offset += value.copy(frame, offset);
        }
      },
      () => false,
      false,
    );
    clearTimeout(timeout);
    let parentClosed = false;
    const shutdown = Promise.withResolvers<boolean>();
    if (options.signal) {
      onAbort = () => {
        parentClosed = true;
        shutdown.resolve(true);
      };
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    const closed = Promise.race([
      shutdown.promise,
      reader.next().then(
        (result) => {
          parentClosed = true;
          return result.done === true;
        },
        () => {
          parentClosed = true;
          return false;
        },
      ),
    ]);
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
        },
        management: {
          publicOrigin: desktopOrigin,
          loadVaultKey: () => frame.subarray(DESKTOP_CHANNEL_TOKEN_BYTES),
          githubClientId: options.githubClientId ?? defaultGitHubClientId,
          inspectCopilot: inspectCatalogWithSdk,
          repositoryAutoSync,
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
      await new Promise<void>((resolve, reject) => {
        readiness.write(`ready ${port}\n`, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
    if (!(await closed)) throw new Error(INVALID_DESKTOP_CONTROL_STREAM_MESSAGE);
  } finally {
    if (onAbort) options.signal?.removeEventListener('abort', onAbort);
    clearTimeout(timeout);
    frame.fill(0);
    control.destroy();
    try {
      await server?.close();
    } finally {
      await (options.telemetry ? options.telemetry.shutdown() : shutdownBackendTelemetry());
    }
  }
}

if (import.meta.main) {
  const [, , dataDir, githubClientId] = process.argv;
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
