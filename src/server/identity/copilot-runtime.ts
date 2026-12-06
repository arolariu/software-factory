import { addAbortListener } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CatalogReader } from './copilot-catalog.js';
import type { CloudLaunchClient } from '../tasks/cloud-launch.js';

export interface AccessReader {
  getAuthStatus(): Promise<{ isAuthenticated: boolean; authType?: string; login?: string }>;
  listModels(): Promise<readonly { policy?: { state: string } }[]>;
}
interface RuntimeOptions {
  gitHubToken: string;
  useLoggedInUser: false;
  mode: 'empty';
  workingDirectory: string;
  baseDirectory: string;
  env: NodeJS.ProcessEnv;
  logLevel: 'none';
}
export type Runtime = AccessReader & { start(): Promise<void>; forceStop(): Promise<void> };
export type RuntimeFactory<R extends Runtime> = (options: RuntimeOptions) => Promise<R>;

type CopilotRuntime = Runtime & CatalogReader & CloudLaunchClient;
export const createSdk: RuntimeFactory<CopilotRuntime> = async (options) => {
  // The pinned SDK declaration exception is documented in the dependency baseline.
  const packageName: string = '@github/copilot-sdk';
  const { CopilotClient } = await import(packageName) as { CopilotClient: new (options: RuntimeOptions) => CopilotRuntime };
  return new CopilotClient(options);
};

export async function withCopilotRuntime<R extends Runtime, Result>(token: string,
  create: RuntimeFactory<R>, read: (runtime: R) => Promise<Result>, timeoutMs = 20_000, startTimeoutMs = 20_000,
  cancellationOrAbsoluteTimeout: AbortSignal | boolean = false) {
  const absoluteTimeout = cancellationOrAbsoluteTimeout === true;
  const signal = typeof cancellationOrAbsoluteTimeout === 'boolean' ? undefined : cancellationOrAbsoluteTimeout;
  const directory = mkdtempDisposableSync(join(tmpdir(), 'factory-copilot-'));
  const deadlineAt = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadlineAt - Date.now());
  const checkDeadline = () => {
    if (!absoluteTimeout || Date.now() < deadlineAt) return;
    const error = new Error('Copilot operation timed out.');
    error.name = 'TimeoutError';
    throw error;
  };
  let client: R | undefined;
  let abandoned = false;
  const stop = async (runtime: R) => {
    try { await deadline(runtime.forceStop(), 5_000); }
    catch { console.warn('Copilot runtime cleanup could not be confirmed.'); }
  };
  try {
    const { PATH, SystemRoot, TEMP, TMP } = process.env;
    signal?.throwIfAborted();
    const created = create({
      gitHubToken: token, useLoggedInUser: false, mode: 'empty',
      workingDirectory: directory.path, baseDirectory: directory.path,
      env: { PATH, SystemRoot, TEMP, TMP }, logLevel: 'none',
    }).then((runtime) => {
      if (abandoned) void stop(runtime);
      else client = runtime;
      return runtime;
    });
    const createdClient = await (absoluteTimeout || signal
      ? deadline(created, absoluteTimeout ? remaining() : timeoutMs, signal) : created);
    client = createdClient;
    checkDeadline();
    signal?.throwIfAborted();
    await deadline(client.start(), Math.min(startTimeoutMs, absoluteTimeout ? remaining() : timeoutMs), signal);
    checkDeadline();
    signal?.throwIfAborted();
    const result = await deadline(read(client), absoluteTimeout ? remaining() : timeoutMs, signal);
    checkDeadline();
    signal?.throwIfAborted();
    return result;
  } finally {
    abandoned = true;
    if (client) await stop(client);
    try { directory.remove(); }
    catch { console.warn('Copilot runtime temporary directory could not be removed.'); }
  }
}

async function deadline<T>(pending: Promise<T>, timeoutMs: number, parent?: AbortSignal): Promise<T> {
  if (parent?.aborted) {
    void pending.catch(() => {});
    throw parent.reason;
  }
  const cancelled = Promise.withResolvers<never>();
  const timer = setTimeout(() => cancelled.reject(new DOMException('Copilot operation timed out.', 'TimeoutError')), timeoutMs);
  const listener = parent ? addAbortListener(parent, () => cancelled.reject(parent.reason)) : undefined;
  try {
    return await Promise.race([pending, cancelled.promise]);
  } finally {
    clearTimeout(timer);
    listener?.[Symbol.dispose]();
  }
}
