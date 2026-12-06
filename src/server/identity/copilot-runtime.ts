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
  create: RuntimeFactory<R>, read: (runtime: R, signal: AbortSignal) => Promise<Result>,
  timeoutMs = 20_000, startTimeoutMs = 20_000, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const lifecycle = new AbortController();
  const cancelled = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
  const directory = mkdtempDisposableSync(join(tmpdir(), 'factory-copilot-'));
  let client: R | undefined;
  try {
    const { PATH, SystemRoot, TEMP, TMP } = process.env;
    const creating = create({
      gitHubToken: token, useLoggedInUser: false, mode: 'empty',
      workingDirectory: directory.path, baseDirectory: directory.path,
      env: { PATH, SystemRoot, TEMP, TMP }, logLevel: 'none',
    });
    try {
      client = await raceWithAbort(creating, cancelled);
    } catch (error) {
      void creating.then((late) => stopRuntime(late), () => {});
      throw error;
    }
    cancelled.throwIfAborted();
    const starting = client.start();
    try {
      await deadline(starting, Math.min(startTimeoutMs, timeoutMs), cancelled);
    } catch (error) {
      const lateClient = client;
      void starting.then(() => stopRuntime(lateClient), () => {});
      throw error;
    }
    cancelled.throwIfAborted();
    return await deadline(read(client, cancelled), timeoutMs, cancelled);
  } finally {
    lifecycle.abort();
    if (client) await stopRuntime(client);
    try { directory.remove(); }
    catch { console.warn('Copilot runtime temporary directory could not be removed.'); }
    signal?.throwIfAborted();
  }
}

async function stopRuntime(client: Runtime): Promise<void> {
  try { await deadline(client.forceStop(), 5_000); }
  catch { console.warn('Copilot runtime cleanup could not be confirmed.'); }
}

export async function raceWithAbort<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    })]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function deadline<T>(pending: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await raceWithAbort(Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Copilot access check timed out.')), timeoutMs);
    })]), signal);
  } finally { clearTimeout(timer); }
}
