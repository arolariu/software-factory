import { addAbortListener } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiFailure } from '../../http/problems.js';
import { domainOperation, recordSessionFinished, recordSessionStarted } from '../../telemetry/domain.js';
import type { RunStore } from '../../persistence/run-store.js';
import { readCopilotUsage } from '../../persistence/task-usage.js';
import { captureCost, costObservationMarker } from '../costs.js';
import type { ActivityKind, LocalPassKind, SessionUsage } from '../types.js';
import {
  createPermissionGuard,
  type GuardPermissionRequest,
  type GuardPermissionResult,
} from './permission-guard.js';

export const defaultMaxConcurrentLocalSessions = 2;
export const defaultLocalTurnTimeoutMs = 1_800_000;

const CLEANUP_TIMEOUT_MS = 5_000;
const METRICS_TIMEOUT_MS = 5_000;
const HEARTBEAT_THROTTLE_MS = 5_000;
const NANO_UNITS_PER_CREDIT = 1e9;
const ALLOWED_CHILD_ENV_KEYS = ['PATH', 'SystemRoot', 'TEMP', 'TMP'] as const;

const TOOL_LABELS: readonly (readonly [RegExp, string])[] = [
  [/^(?:apply_patch|create|edit)$/, 'Edited files'],
  [/^(?:(?:list|read|stop|write)_)?(?:bash|powershell)$/, 'Ran a command'],
  [/^(?:glob|grep|rg)$|search/, 'Searched'],
];

export interface LocalSdkEvent {
  type: string;
  agentId?: string;
  timestamp?: string;
  data?: {
    parentToolCallId?: string;
    toolName?: string;
    turnId?: string;
    toolRequests?: readonly unknown[];
    chunkCount?: number;
    chunkIndex?: number;
    [key: string]: unknown;
  };
}

export interface LocalSdkSession {
  sessionId: string;
  on(handler: (event: LocalSdkEvent) => void): () => void;
  sendAndWait(input: { prompt: string }, timeoutMs?: number): Promise<unknown>;
  abort(): Promise<void>;
  disconnect(): Promise<void>;
  rpc: { usage: { getMetrics(): Promise<unknown> } };
}

export interface LocalSdkClientOptions {
  gitHubToken: string;
  useLoggedInUser: false;
  mode: 'empty';
  workingDirectory: string;
  baseDirectory: string;
  env: NodeJS.ProcessEnv;
  logLevel: 'none';
}

export interface LocalSdkSessionConfig {
  model: string;
  reasoningEffort?: string;
  workingDirectory: string;
  onPermissionRequest: (request: GuardPermissionRequest) => GuardPermissionResult;
  customAgentsLocalOnly: true;
  mcpServers: Record<string, never>;
  availableTools: readonly string[];
}

export interface LocalSdkClient {
  start(): Promise<void>;
  forceStop(): Promise<void>;
  createSession(config: LocalSdkSessionConfig): Promise<LocalSdkSession>;
}

export type LocalClientFactory = (options: LocalSdkClientOptions) => Promise<LocalSdkClient>;

export interface LocalTurnLaunch {
  runId: string;
  sessionRowId: string;
  pieceId: string | null;
  passKind: LocalPassKind;
  workspacePath: string;
  model: string;
  reasoningEffort: string | null;
  prompt: string;
  copilotToken: () => Promise<string>;
}

export interface LocalSessionSupervisor {
  enqueue(input: LocalTurnLaunch): void;
  isLive(sessionRowId: string): boolean;
  abortForRun(runId: string): Promise<void>;
  abortAll(): Promise<void>;
  recoverInterrupted(): number;
}

export const createDefaultLocalClient: LocalClientFactory = async (options) => {
  const packageName: string = '@github/copilot-sdk';
  const { CopilotClient } = (await import(packageName)) as {
    CopilotClient: new (options: LocalSdkClientOptions) => LocalSdkClient;
  };
  return new CopilotClient(options);
};

interface RunningTurn {
  runId: string;
  sessionRowId: string;
  controller: AbortController;
  aborted: boolean;
  timedOut: boolean;
  session: LocalSdkSession | null;
  client: LocalSdkClient | null;
  done: Promise<void>;
}

function buildStrippedEnv(ephemeralHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: ephemeralHome,
    USERPROFILE: ephemeralHome,
  };
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function isRootEvent(event: LocalSdkEvent): boolean {
  return !event.agentId && !event.data?.parentToolCallId;
}

function isDeltaEvent(type: string): boolean {
  return type.endsWith('_delta') || type.endsWith('.delta');
}

function isConcludingAssistantMessage(event: LocalSdkEvent): boolean {
  const toolRequests = event.data?.toolRequests;
  if (Array.isArray(toolRequests) && toolRequests.length > 0) return false;
  const chunkCount = event.data?.chunkCount;
  const chunkIndex = event.data?.chunkIndex;
  if (typeof chunkCount === 'number' && typeof chunkIndex === 'number' && chunkIndex < chunkCount - 1) {
    return false;
  }
  return true;
}

function mapToolLabel(toolName: string): string {
  return TOOL_LABELS.find(([pattern]) => pattern.test(toolName))?.[1] ?? 'Used a tool';
}

function toSessionUsage(raw: unknown): SessionUsage | null {
  const sample = readCopilotUsage(raw);
  if (!sample) return null;
  const usage: SessionUsage = {
    aiCredits: sample.nanoAiu === null ? null : sample.nanoAiu / NANO_UNITS_PER_CREDIT,
    premiumRequests: sample.premiumRequests,
  };
  return [usage.aiCredits, usage.premiumRequests].some((value) => value !== null && value > 0) ? usage : null;
}

function roleForPass(passKind: LocalPassKind): 'planner' | 'implementer' | 'reviewer' | 'resolver' {
  if (passKind.startsWith('planner_')) return 'planner';
  if (passKind === 'review_piece') return 'reviewer';
  if (passKind === 'resolve_conflicts' || passKind === 'fix_visual_evidence') return 'resolver';
  return 'implementer';
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || /timed?\s*out/i.test(error.message));
}

function classifyLocalError(error: unknown): { code: string; note: string } {
  if (error instanceof ApiFailure) {
    if (error.code === 'COPILOT_REAUTH_REQUIRED' || error.code === 'GRANT_REAUTH_REQUIRED') {
      return {
        code: 'COPILOT_REAUTH_REQUIRED',
        note: 'Copilot authorization is required to run a local session.',
      };
    }
    return {
      code: error.code,
      note: 'Local Copilot session failed before completion.',
    };
  }
  return {
    code: 'LOCAL_SESSION_FAILED',
    note: 'Local Copilot session failed unexpectedly.',
  };
}

async function raceWithSignal<T>(pending: Promise<T>, signal: AbortSignal, timeoutMs?: number): Promise<T> {
  // Attach a no-op rejection handler so late SDK rejections after abort/timeout never crash Node.
  void pending.catch(() => undefined);
  if (signal.aborted) {
    throw signal.reason;
  }
  const cancelled = Promise.withResolvers<never>();
  const listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
  const timer =
    timeoutMs !== undefined
      ? setTimeout(
          () => cancelled.reject(new DOMException('Local Copilot operation timed out.', 'TimeoutError')),
          timeoutMs,
        )
      : undefined;
  try {
    return await Promise.race([pending, cancelled.promise]);
  } finally {
    clearTimeout(timer);
    listener[Symbol.dispose]();
  }
}

async function readBestEffortUsage(session: LocalSdkSession, timeoutMs: number): Promise<SessionUsage | null> {
  const controller = new AbortController();
  try {
    return toSessionUsage(await raceWithSignal(session.rpc.usage.getMetrics(), controller.signal, timeoutMs));
  } catch {
    return null;
  }
}

async function boundedIgnore(work: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createLocalSessionSupervisor(deps: {
  store: RunStore;
  createClient?: LocalClientFactory;
  maxConcurrent?: number;
  turnTimeoutMs?: number;
  metricsTimeoutMs?: number;
  now?: () => number;
}): LocalSessionSupervisor {
  const {
    store,
    createClient = createDefaultLocalClient,
    maxConcurrent = defaultMaxConcurrentLocalSessions,
    turnTimeoutMs = defaultLocalTurnTimeoutMs,
    metricsTimeoutMs = METRICS_TIMEOUT_MS,
    now = Date.now,
  } = deps;
  const concurrencyLimit = Math.max(1, maxConcurrent);
  const timeoutLimitMs = Math.max(1, turnTimeoutMs);
  const metricsLimitMs = Math.max(1, metricsTimeoutMs);

  const running = new Map<string, RunningTurn>();
  const runningByRun = new Map<string, string>();
  const queue: LocalTurnLaunch[] = [];
  const queuedIds = new Set<string>();

  function isLive(sessionRowId: string): boolean {
    return running.has(sessionRowId) || queuedIds.has(sessionRowId);
  }

  function markQueuedAborted(item: LocalTurnLaunch): void {
    const at = now();
    store.atomic(() => {
      store.updateLocalTurn(item.sessionRowId, {
        status: 'aborted',
        endedAt: at,
        heartbeatAt: at,
      });
      store.updateSession(item.sessionRowId, {
        providerState: 'cancelled',
        active: false,
        observedAt: at,
        turnEndedAt: at,
      });
    });
  }

  function recordSdkUsage(
    sessionRowId: string,
    runId: string,
    sessionId: string,
    usage: SessionUsage,
    observedAt: number,
  ): void {
    const updatedRow = store.sessions(runId).find((row) => row.id === sessionRowId)!;
    captureCost(
      store,
      updatedRow,
      'sdk',
      sessionId,
      usage,
      costObservationMarker(store, runId, observedAt),
    );
  }

  function startTurn(input: LocalTurnLaunch): void {
    const controller = new AbortController();
    const entry: RunningTurn = {
      runId: input.runId,
      sessionRowId: input.sessionRowId,
      controller,
      aborted: false,
      timedOut: false,
      session: null,
      client: null,
      done: Promise.resolve(),
    };

    running.set(input.sessionRowId, entry);
    runningByRun.set(input.runId, input.sessionRowId);

    const role = roleForPass(input.passKind);
    recordSessionStarted(role, 'factory_managed');
    entry.done = domainOperation('run.session', {
      'run.id': input.runId,
      'session.role': role,
      'run.mode': 'factory_managed',
    }, async () => {
      let failed = false;
      let ephemeralHome: ReturnType<typeof mkdtempDisposableSync> | null = null;
      let unsubscribe: (() => void) | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let metricsAttempted = false;
      let capturedUsage: SessionUsage | null = null;

      const startedAt = now();
      let lastHeartbeatAt = startedAt;
      store.atomic(() => {
        store.updateLocalTurn(input.sessionRowId, {
          status: 'running',
          startedAt,
          heartbeatAt: startedAt,
        });
        store.updateSession(input.sessionRowId, {
          providerState: 'in_progress',
          observedAt: startedAt,
        });
      });

      timeoutTimer = setTimeout(() => {
        entry.timedOut = true;
        controller.abort(new DOMException('Local Copilot session timed out.', 'TimeoutError'));
      }, timeoutLimitMs);

      try {
        const token = await raceWithSignal(input.copilotToken(), controller.signal);
        ephemeralHome = mkdtempDisposableSync(join(tmpdir(), 'factory-local-home-'));
        const env = buildStrippedEnv(ephemeralHome.path);

        const createdClient = createClient({
          gitHubToken: token,
          useLoggedInUser: false,
          mode: 'empty',
          workingDirectory: input.workspacePath,
          baseDirectory: ephemeralHome.path,
          env,
          logLevel: 'none',
        }).then((resolvedClient) => {
          if (controller.signal.aborted) {
            void boundedIgnore(() => resolvedClient.forceStop(), CLEANUP_TIMEOUT_MS);
          }
          return resolvedClient;
        });
        const client = await raceWithSignal(createdClient, controller.signal);

        const starting = client.start();
        try {
          await raceWithSignal(starting, controller.signal);
        } catch (error) {
          // Stop the client only after an in-flight start() settles so we do not race a spawning child.
          void starting.then(
            () => boundedIgnore(() => client.forceStop(), CLEANUP_TIMEOUT_MS),
            () => undefined,
          );
          throw error;
        }
        entry.client = client;

        // SDK 1.0.34 in mode:'empty' requires availableTools to be explicitly specified;
        // 'builtin:*' enables all built-in coding agent tools (governed by permission guard) while blocking MCP/custom tools.
        const sessionConfig: LocalSdkSessionConfig = {
          model: input.model,
          ...(input.reasoningEffort !== null && { reasoningEffort: input.reasoningEffort }),
          workingDirectory: input.workspacePath,
          onPermissionRequest: createPermissionGuard(input.workspacePath),
          customAgentsLocalOnly: true,
          mcpServers: {},
          availableTools: ['builtin:*'],
        };

        const session = await raceWithSignal(client.createSession(sessionConfig), controller.signal);
        entry.session = session;

        store.updateSession(input.sessionRowId, {
          sessionId: session.sessionId,
          observedAt: now(),
        });

        let lastActivityKey: string | null = null;
        let turnStartedRecorded = false;
        let turnEndedRecorded = false;

        unsubscribe = session.on((event) => {
          try {
            if (isDeltaEvent(event.type)) return;

            let nextActivity: { kind: ActivityKind; label: string } | null = null;
            if (event.type === 'tool.execution_start' && typeof event.data?.toolName === 'string') {
              nextActivity = { kind: 'tool', label: mapToolLabel(event.data.toolName) };
            } else if (isRootEvent(event)) {
              if (event.type === 'assistant.turn_start' && !turnStartedRecorded) {
                turnStartedRecorded = true;
                nextActivity = { kind: 'turn_started', label: 'Turn started' };
              } else if (
                event.type === 'assistant.message' &&
                !turnEndedRecorded &&
                isConcludingAssistantMessage(event)
              ) {
                turnEndedRecorded = true;
                nextActivity = { kind: 'turn_ended', label: 'Turn ended' };
              }
            }

            const activityKey = nextActivity ? `${nextActivity.kind}:${nextActivity.label}` : null;
            const shouldRecordActivity = activityKey !== null && activityKey !== lastActivityKey;
            const at = now();
            const shouldHeartbeat = shouldRecordActivity || at - lastHeartbeatAt >= HEARTBEAT_THROTTLE_MS;
            if (!shouldHeartbeat) return;

            lastHeartbeatAt = at;
            if (shouldRecordActivity && activityKey !== null) {
              lastActivityKey = activityKey;
            }
            store.atomic(() => {
              store.updateLocalTurn(input.sessionRowId, { heartbeatAt: at });
              store.updateSession(input.sessionRowId, { observedAt: at });
              if (shouldRecordActivity && nextActivity !== null) {
                store.addActivity(input.runId, nextActivity.kind, nextActivity.label, input.pieceId);
              }
            });
          } catch {
            // Never let event observer errors crash the SDK session emitter.
          }
        });

        await raceWithSignal(session.sendAndWait({ prompt: input.prompt }, timeoutLimitMs), controller.signal);
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;

        controller.signal.throwIfAborted();

        metricsAttempted = true;
        try {
          capturedUsage = toSessionUsage(
            await raceWithSignal(session.rpc.usage.getMetrics(), controller.signal, metricsLimitMs),
          );
        } catch {
          capturedUsage = null;
        }

        controller.signal.throwIfAborted();

        const completedAt = now();
        store.atomic(() => {
          if (!turnEndedRecorded) {
            turnEndedRecorded = true;
            const endKey = 'turn_ended:Turn ended';
            if (lastActivityKey !== endKey) {
              lastActivityKey = endKey;
              store.addActivity(input.runId, 'turn_ended', 'Turn ended', input.pieceId);
            }
          }
          store.updateSession(input.sessionRowId, {
            providerState: 'completed',
            observedAt: completedAt,
            turnEndedAt: completedAt,
            ...(capturedUsage !== null && { usageSource: 'sdk', usage: capturedUsage }),
          });
          if (capturedUsage !== null) {
            recordSdkUsage(input.sessionRowId, input.runId, session.sessionId, capturedUsage, completedAt);
          }
          store.updateLocalTurn(input.sessionRowId, {
            status: 'completed',
            endedAt: completedAt,
            heartbeatAt: completedAt,
          });
        });
      } catch (error) {
        failed = !entry.aborted;
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;

        const isTimedOut = !entry.aborted && (entry.timedOut || isTimeoutError(error));
        if ((entry.aborted || isTimedOut) && entry.session) {
          await boundedIgnore(() => entry.session!.abort(), CLEANUP_TIMEOUT_MS);
        }

        const usage =
          capturedUsage ??
          (!metricsAttempted && entry.session && entry.session.sessionId.length > 0
            ? await readBestEffortUsage(entry.session, metricsLimitMs)
            : null);

        const endedAt = now();
        if (entry.aborted) {
          store.atomic(() => {
            store.updateLocalTurn(input.sessionRowId, {
              status: 'aborted',
              endedAt,
              heartbeatAt: endedAt,
            });
            store.updateSession(input.sessionRowId, {
              providerState: 'cancelled',
              active: false,
              observedAt: endedAt,
              turnEndedAt: endedAt,
              ...(usage !== null && { usageSource: 'sdk', usage }),
            });
            if (usage !== null && entry.session) {
              recordSdkUsage(input.sessionRowId, input.runId, entry.session.sessionId, usage, endedAt);
            }
          });
        } else if (isTimedOut) {
          store.atomic(() => {
            store.updateLocalTurn(input.sessionRowId, {
              status: 'timed_out',
              errorCode: 'LOCAL_SESSION_TIMEOUT',
              errorNote: 'Local Copilot session timed out.',
              endedAt,
              heartbeatAt: endedAt,
            });
            store.updateSession(input.sessionRowId, {
              providerState: 'timed_out',
              observedAt: endedAt,
              turnEndedAt: endedAt,
              ...(usage !== null && { usageSource: 'sdk', usage }),
            });
            if (usage !== null && entry.session) {
              recordSdkUsage(input.sessionRowId, input.runId, entry.session.sessionId, usage, endedAt);
            }
          });
        } else {
          const { code, note } = classifyLocalError(error);
          store.atomic(() => {
            store.updateLocalTurn(input.sessionRowId, {
              status: 'failed',
              errorCode: code,
              errorNote: note,
              endedAt,
              heartbeatAt: endedAt,
            });
            store.updateSession(input.sessionRowId, {
              providerState: 'failed',
              observedAt: endedAt,
              turnEndedAt: endedAt,
              ...(usage !== null && { usageSource: 'sdk', usage }),
            });
            if (usage !== null && entry.session) {
              recordSdkUsage(input.sessionRowId, input.runId, entry.session.sessionId, usage, endedAt);
            }
          });
        }
      } finally {
        clearTimeout(timeoutTimer);
        unsubscribe?.();
        if (entry.session) {
          await boundedIgnore(() => entry.session!.disconnect(), CLEANUP_TIMEOUT_MS);
        }
        if (entry.client) {
          await boundedIgnore(() => entry.client!.forceStop(), CLEANUP_TIMEOUT_MS);
        }
        if (ephemeralHome) {
          try {
            ephemeralHome.remove();
          } catch {
            // Best-effort temp directory cleanup.
          }
        }
        running.delete(input.sessionRowId);
        runningByRun.delete(input.runId);
        pump();
        store.schedule(input.runId, now());
        recordSessionFinished(role, entry.aborted ? 'cancelled' : failed ? 'failure' : 'success', 'factory_managed');
      }
      return failed;
    }, (failed) => failed).then(() => undefined);
  }

  function pump(): void {
    while (running.size < concurrencyLimit) {
      const nextIndex = queue.findIndex((item) => !runningByRun.has(item.runId));
      if (nextIndex < 0) break;
      const [next] = queue.splice(nextIndex, 1);
      queuedIds.delete(next!.sessionRowId);
      startTurn(next!);
    }
  }

  function enqueue(input: LocalTurnLaunch): void {
    if (isLive(input.sessionRowId)) return;
    store.updateSession(input.sessionRowId, {
      providerState: 'queued',
      observedAt: now(),
    });
    queue.push(input);
    queuedIds.add(input.sessionRowId);
    pump();
  }

  async function abortForRun(runId: string): Promise<void> {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i]!.runId !== runId) continue;
      const [removed] = queue.splice(i, 1);
      queuedIds.delete(removed!.sessionRowId);
      markQueuedAborted(removed!);
    }

    const activeId = runningByRun.get(runId);
    const entry = activeId ? running.get(activeId) : undefined;
    if (!entry) return;
    entry.aborted = true;
    entry.controller.abort(new DOMException('Local Copilot session aborted.', 'AbortError'));
    await entry.done;
  }

  async function abortAll(): Promise<void> {
    const removed = queue.splice(0, queue.length);
    queuedIds.clear();
    for (const item of removed) {
      markQueuedAborted(item);
    }

    const entries = [...running.values()];
    for (const entry of entries) {
      entry.aborted = true;
      entry.controller.abort(new DOMException('Local Copilot session aborted.', 'AbortError'));
    }
    await Promise.allSettled(entries.map((entry) => entry.done));
  }

  function recoverInterrupted(): number {
    return store.atomic(() => {
      const at = now();
      let recovered = 0;
      for (const turn of store.activeLocalTurns()) {
        if (isLive(turn.sessionRowId)) continue;
        store.updateLocalTurn(turn.sessionRowId, {
          status: 'failed',
          errorCode: 'LOCAL_SESSION_INTERRUPTED',
          errorNote: 'Local session was interrupted by a server restart.',
          endedAt: at,
          heartbeatAt: at,
        });
        store.updateSession(turn.sessionRowId, {
          active: false,
          providerState: 'failed',
          observedAt: at,
          turnEndedAt: at,
        });
        recovered += 1;
      }
      return recovered;
    });
  }

  return {
    enqueue,
    isLive,
    abortForRun,
    abortAll,
    recoverInterrupted,
  };
}
