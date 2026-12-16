import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { shutdownBackendTelemetry } from '../bootstrap.js';
import { inspectCatalogWithSdk } from '../slices/identity/copilot-catalog.js';
import { defaultGitHubClientId, desktopOrigin, startServer, StartupAssetsError } from '../main.js';
import { InstanceLockError } from '../persistence/instance-lock.js';
import { parseRepositoryAutoSyncPolicy } from '../repositories/sync.js';
import { domainOperation } from '../telemetry/domain.js';
import type { BackendTelemetry } from '../telemetry/sdk.js';
import { ManagementVaultError, OwnerAppError } from './runtime.js';

type SidecarOptions = {
  dataDir: string;
  artifactDir: string;
  githubClientId?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  telemetry?: BackendTelemetry;
  attachTelemetryFile?: boolean;
};
const invalidFrame = 'Invalid desktop startup frame.';
const startupCode = (error: unknown) => error instanceof StartupAssetsError ? 'assets'
  : error instanceof InstanceLockError ? 'locked' : error instanceof OwnerAppError ? 'owner'
    : error instanceof ManagementVaultError ? 'vault' : 'startup';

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

export async function runDesktopSidecar(control: Readable, readiness: Writable, options: SidecarOptions) {
  const reader = control.iterator({ destroyOnReturn: false });
  const frame = Buffer.alloc(64);
  const timeout = setTimeout(() => control.destroy(new Error(invalidFrame)), 10_000).unref();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await domainOperation('desktop.sidecar.ipc', {}, async () => {
      let offset = 0;
      while (offset < frame.length) {
        const { value, done } = await reader.next();
        if (done || !Buffer.isBuffer(value) || offset + value.length > frame.length) throw new Error(invalidFrame);
        offset += value.copy(frame, offset);
      }
    }, () => false, false);
    clearTimeout(timeout);
    let parentClosed = false;
    const shutdown = Promise.withResolvers<boolean>();
    if (options.signal) {
      onAbort = () => { parentClosed = true; shutdown.resolve(true); };
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    const closed = Promise.race([
      shutdown.promise,
      reader.next().then(
        (result) => { parentClosed = true; return result.done === true; },
        () => { parentClosed = true; return false; },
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
          channelToken: frame.toString('hex', 0, 32),
        },
        management: {
          publicOrigin: desktopOrigin,
          loadVaultKey: () => frame.subarray(32),
          githubClientId: options.githubClientId ?? defaultGitHubClientId,
          inspectCopilot: inspectCatalogWithSdk,
          repositoryAutoSync,
        },
      });
    }
    catch (error) {
      if (!parentClosed) await new Promise<void>((resolve) => readiness.write(`error ${startupCode(error)}\n`, () => resolve()));
      throw error;
    }
    frame.fill(0);
    if (!parentClosed) {
      const port = new URL(server.address).port;
      await new Promise<void>((resolve, reject) => {
        readiness.write(`ready ${port}\n`, (error) => { if (error) reject(error); else resolve(); });
      });
    }
    if (!await closed) throw new Error('Invalid desktop control stream.');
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
  }
  else {
    const controller = new AbortController();
    // Handle SIGTERM (including Linux PR_SET_PDEATHSIG) via the same graceful shutdown path as stdin EOF.
    process.on('SIGTERM', () => controller.abort());
    try {
      await runDesktopSidecar(process.stdin, process.stdout, {
        dataDir,
        artifactDir: fileURLToPath(new URL('../../', import.meta.url)),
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
