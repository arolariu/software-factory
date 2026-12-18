import { addAbortListener } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logEvent } from '../telemetry/logger.js';
import {
  COPILOT_FORCE_STOP_TIMEOUT_MS,
  COPILOT_ISOLATED_ENV_KEYS,
  COPILOT_SDK_PACKAGE_NAME,
  COPILOT_TEMP_DIR_PREFIX,
  COPILOT_TIMEOUT_MESSAGE,
  DEFAULT_COPILOT_START_TIMEOUT_MS,
  DEFAULT_COPILOT_TIMEOUT_MS,
} from './constants.js';

/** Minimal Copilot SDK capability surface for verifying token authentication and enabled model policies. */
export interface AccessReader {
  getAuthStatus(): Promise<{ isAuthenticated: boolean; authType?: string; login?: string }>;
  listModels(): Promise<readonly { policy?: { state: string } }[]>;
}

/** Isolated empty-mode configuration passed to `@github/copilot-sdk` `CopilotClient`. */
export interface RuntimeOptions {
  gitHubToken: string;
  useLoggedInUser: false;
  mode: 'empty';
  workingDirectory: string;
  baseDirectory: string;
  env: NodeJS.ProcessEnv;
  logLevel: 'none';
}

/** Base Copilot SDK runtime lifecycle contract managed by {@link withCopilotRuntime}. */
export type Runtime = AccessReader & {
  start(): Promise<void>;
  forceStop(): Promise<void>;
};

/** Async factory constructing an isolated Copilot SDK {@link Runtime}. */
export type RuntimeFactory<R extends Runtime> = (options: RuntimeOptions) => Promise<R>;

/** Event envelope emitted by a Copilot SDK cloud session stream. */
export interface CopilotSdkSessionEvent {
  type: string;
  id?: string;
  agentId?: string;
  timestamp?: string;
  data?: {
    producer?: string;
    clientTurnId?: string;
    messageId?: string;
    turnId?: string;
    interactionId?: string;
    parentToolCallId?: string;
    infoType?: string;
    url?: string;
    content?: string;
    toolName?: string;
    toolRequests?: readonly unknown[];
    errorType?: string;
    errorCode?: string;
    warningType?: string;
    originatingMessageId?: string;
    requestId?: string;
    mode?: string;
    aborted?: boolean;
    reason?: string;
  };
}

/** Structural contract of the `@github/copilot-sdk` `CopilotClient` across access, catalog, and cloud-launch callers. */
export interface CopilotRuntime extends Runtime {
  rpc: {
    account: {
      getQuota(input: Record<never, never>): Promise<unknown>;
      getCurrentAuth?: () => Promise<unknown>;
    };
    models?: { listTokenPriceUnits(): Promise<unknown> };
  };
  createSession(config: {
    sessionId: string;
    cloud: { repository: { owner: string; name: string; branch?: string } };
    availableTools: [];
    onPermissionRequest: () => { kind: 'denied-no-approval-rule-and-could-not-request-from-user' };
    model?: string;
    reasoningEffort?: string;
  }): Promise<{
    sessionId: string;
    getEvents(): Promise<CopilotSdkSessionEvent[]>;
    on(handler: (event: CopilotSdkSessionEvent) => void): () => void;
    send(input: { prompt: string; clientTurnId: string }): Promise<string>;
    rpc: { usage: { getMetrics(): Promise<unknown> } };
  }>;
}

/** Instantiates a fresh `@github/copilot-sdk` `CopilotClient` with `options`. */
export const createSdk: RuntimeFactory<CopilotRuntime> = async (options) => {
  // The pinned SDK declaration exception is documented in the dependency baseline.
  const packageName: string = COPILOT_SDK_PACKAGE_NAME;
  const { CopilotClient } = (await import(packageName)) as {
    CopilotClient: new (options: RuntimeOptions) => CopilotRuntime;
  };
  return new CopilotClient(options);
};

export function buildIsolatedCopilotEnv(): NodeJS.ProcessEnv {
  const isolated: NodeJS.ProcessEnv = {};
  for (const key of COPILOT_ISOLATED_ENV_KEYS) {
    isolated[key] = process.env[key];
  }
  return isolated;
}

/**
 * Runs `read` inside an isolated temporary directory and sanitized child-process environment,
 * enforcing startup/operation deadlines, cancellation propagation, and guaranteed `forceStop` cleanup.
 */
export async function withCopilotRuntime<R extends Runtime, Result>(
  token: string,
  create: RuntimeFactory<R>,
  read: (runtime: R, signal: AbortSignal) => Promise<Result>,
  timeoutMs = DEFAULT_COPILOT_TIMEOUT_MS,
  startTimeoutMs = DEFAULT_COPILOT_START_TIMEOUT_MS,
  cancellationOrAbsoluteTimeout: AbortSignal | boolean = false,
  useAbsoluteTimeout = false,
): Promise<Result> {
  const absoluteTimeout = cancellationOrAbsoluteTimeout === true || useAbsoluteTimeout;
  const signal = typeof cancellationOrAbsoluteTimeout === 'boolean' ? undefined : cancellationOrAbsoluteTimeout;
  signal?.throwIfAborted();
  const lifecycle = new AbortController();
  const cancelled = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
  const directory = mkdtempDisposableSync(join(tmpdir(), COPILOT_TEMP_DIR_PREFIX));
  const deadlineAt = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadlineAt - Date.now());
  const checkDeadline = () => {
    if (!absoluteTimeout || Date.now() < deadlineAt) return;
    const error = new Error(COPILOT_TIMEOUT_MESSAGE);
    error.name = 'TimeoutError';
    throw error;
  };
  let client: R | undefined;
  let abandoned = false;
  const stop = async (runtime: R) => {
    try {
      await deadline(runtime.forceStop(), COPILOT_FORCE_STOP_TIMEOUT_MS);
    } catch {
      logEvent('warn', 'COPILOT_RUNTIME_CLEANUP_UNCONFIRMED', {
        'reason.code': 'COPILOT_RUNTIME_CLEANUP_UNCONFIRMED',
      });
    }
  };
  try {
    const isolatedEnv = buildIsolatedCopilotEnv();
    signal?.throwIfAborted();
    const created = create({
      gitHubToken: token,
      useLoggedInUser: false,
      mode: 'empty',
      workingDirectory: directory.path,
      baseDirectory: directory.path,
      env: isolatedEnv,
      logLevel: 'none',
    }).then((runtime) => {
      if (abandoned) void stop(runtime);
      else client = runtime;
      return runtime;
    });
    const createdClient = await (absoluteTimeout || signal
      ? deadline(created, absoluteTimeout ? remaining() : timeoutMs, cancelled)
      : created);
    client = createdClient;
    checkDeadline();
    signal?.throwIfAborted();
    const starting = client.start();
    try {
      await deadline(starting, Math.min(startTimeoutMs, absoluteTimeout ? remaining() : timeoutMs), cancelled);
    } catch (error) {
      const lateClient = client;
      void starting.then(
        () => stop(lateClient),
        () => {},
      );
      throw error;
    }
    checkDeadline();
    signal?.throwIfAborted();
    const result = await deadline(read(client, cancelled), absoluteTimeout ? remaining() : timeoutMs, cancelled);
    checkDeadline();
    signal?.throwIfAborted();
    return result;
  } finally {
    lifecycle.abort();
    abandoned = true;
    if (client) await stop(client);
    try {
      directory.remove();
    } catch {
      logEvent('warn', 'COPILOT_RUNTIME_DIRECTORY_CLEANUP_FAILED', {
        'reason.code': 'COPILOT_RUNTIME_DIRECTORY_CLEANUP_FAILED',
      });
    }
    signal?.throwIfAborted();
  }
}

export { withCopilotRuntime as startCopilotRuntime };

/** Races `pending` against an optional `AbortSignal`, detaching the abort listener once settled. */
export async function raceWithAbort<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function deadline<T>(pending: Promise<T>, timeoutMs: number, parent?: AbortSignal): Promise<T> {
  if (parent?.aborted) {
    void pending.catch(() => {});
    throw parent.reason;
  }
  const cancelled = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => cancelled.reject(new DOMException(COPILOT_TIMEOUT_MESSAGE, 'TimeoutError')),
    timeoutMs,
  );
  const listener = parent ? addAbortListener(parent, () => cancelled.reject(parent.reason)) : undefined;
  try {
    return await Promise.race([pending, cancelled.promise]);
  } finally {
    clearTimeout(timer);
    listener?.[Symbol.dispose]();
  }
}
