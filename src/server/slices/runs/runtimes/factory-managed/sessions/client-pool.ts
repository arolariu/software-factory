import { addAbortListener } from 'node:events';
import { readCopilotUsage } from '../../../../../core/copilot/usage.js';
import { ApiFailure } from '../../../../../core/http/problems.js';
import { recordCircuitBreak, recordPermissionDecision } from '../../../../../core/telemetry/domain.js';
import type { ActivityIngestPort } from '../../../activity/types.js';
import type { RunStore } from '../../../store/store.js';
import type { LocalPassKind, SessionUsage } from '../../../types.js';
import { buildPhaseSessionAgentConfig } from '../agent-binding.js';
import {
  createLocalFactoryTools,
  factoryToolRoleForPass,
  type AgentQuestionEscalation,
  type LocalToolContextInput,
} from '../factory-tools.js';
import { createPermissionGuard, type PermissionDecisionEvent } from '../permission-guard/guard.js';
import { redactAndTruncate } from '../../../../../core/security/activity-redact.js';
import {
  createWindowsHeadlessPowerShellTool,
  WINDOWS_EXCLUDED_SHELL_TOOLS,
  type LocalSdkTool,
} from '../windows-shell-tool.js';
import {
  ALLOWED_CHILD_ENV_KEYS,
  AUTH_ERROR,
  DEFAULT_WINDOWS_PATHEXT,
  MAX_DETAIL_CHARS,
  MAX_ERROR_NOTE_CHARS,
  MAX_SUMMARY_CHARS,
  MODEL_UNAVAILABLE_ERROR,
  NANO_UNITS_PER_CREDIT,
  NATIVE_PERMISSION_ORCHESTRATOR_ERROR,
  PROCESS_EXIT_ERROR,
  TRANSIENT_STARTUP_ERROR,
  TRANSIENT_TRANSPORT_CODES,
  TRANSIENT_TRANSPORT_ERROR,
} from './constants.js';
import type { createTurnConsoleBridge } from './event-bridge.js';
import type {
  CircuitBreakFailure,
  ClassifiedFailure,
  LocalClientFactory,
  LocalSdkClient,
  LocalSdkClientOptions,
  LocalSdkSession,
  LocalSdkSessionConfig,
  LocalTurnLaunch,
  QueuedTurnLaunch,
} from './types.js';

/** Default production factory instantiating `@github/copilot-sdk` `CopilotClient`. */
export const createDefaultLocalClient: LocalClientFactory = async (options) => {
  const packageName: string = '@github/copilot-sdk';
  const { CopilotClient } = (await import(packageName)) as {
    CopilotClient: new (options: LocalSdkClientOptions) => LocalSdkClient;
  };
  return new CopilotClient(options);
};

/** Builds a stripped child-process environment rooted at `ephemeralHome` without leaking host secrets. */
export function buildStrippedEnv(
  ephemeralHome: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: ephemeralHome,
    USERPROFILE: ephemeralHome,
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    CI: '1',
    NO_COLOR: '1',
  };
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (platform === 'win32') {
    if (!env['PATHEXT']) env['PATHEXT'] = DEFAULT_WINDOWS_PATHEXT;
    if (!env['ComSpec']) {
      const sysRoot = env['SystemRoot'] ?? 'C:\\Windows';
      env['ComSpec'] = `${sysRoot}\\System32\\cmd.exe`;
    }
  }
  return env;
}

/** Maps a `LocalPassKind` to its canonical `SessionRole`. */
export function roleForPass(
  passKind: LocalPassKind,
): 'planner' | 'implementer' | 'reviewer' | 'resolver' {
  if (passKind.startsWith('planner_')) return 'planner';
  if (passKind === 'review_piece') return 'reviewer';
  if (passKind === 'resolve_conflicts' || passKind === 'fix_visual_evidence') return 'resolver';
  return 'implementer';
}

/** Converts raw Copilot SDK usage RPC output into `SessionUsage` (or `null` when zero/absent). */
export function toSessionUsage(raw: unknown): SessionUsage | null {
  const sample = readCopilotUsage(raw);
  if (!sample) return null;
  const usage: SessionUsage = {
    aiCredits: sample.nanoAiu === null ? null : sample.nanoAiu / NANO_UNITS_PER_CREDIT,
    premiumRequests: sample.premiumRequests,
  };
  return [usage.aiCredits, usage.premiumRequests].some((value) => value !== null && value > 0)
    ? usage
    : null;
}

/** Extracts a compact string representation from an unknown error or SDK payload value. */
export function stringifyCompact(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message;
  if (value && typeof value === 'object') {
    const rec = value as { message?: unknown; content?: unknown };
    if (typeof rec.message === 'string') return rec.message;
    if (typeof rec.content === 'string') return rec.content;
    return JSON.stringify(value);
  }
  return '';
}

/** Returns `true` when `error` represents a transient socket/network transport error. */
export function isTransientTransportError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && TRANSIENT_TRANSPORT_CODES.has(code.toUpperCase())) {
      return true;
    }
  }
  return TRANSIENT_TRANSPORT_ERROR.test(stringifyCompact(error));
}

/** Returns `true` when `error` is a non-transport timeout error. */
export function isTimeoutError(error: unknown): boolean {
  if (isTransientTransportError(error)) return false;
  return (
    error instanceof Error &&
    (error.name === 'TimeoutError' || /timed?\s*out/i.test(error.message))
  );
}

function extractExitMetadata(error: unknown): { exitCode: number | null; exitSignal: string | null } {
  if (!error || typeof error !== 'object') return { exitCode: null, exitSignal: null };
  const record = error as { exitCode?: unknown; signal?: unknown };
  const exitCode =
    typeof record.exitCode === 'number' && Number.isInteger(record.exitCode)
      ? record.exitCode
      : null;
  const exitSignal =
    typeof record.signal === 'string' && record.signal.length > 0 ? record.signal : null;
  return { exitCode, exitSignal };
}

/** Classifies a failed SDK turn attempt into a structured, secret-redacted {@link ClassifiedFailure}. */
export function classifyAttemptFailure(
  error: unknown,
  ctx: {
    timedOut: boolean;
    stalled: boolean;
    turnStarted: boolean;
    circuitBreak: CircuitBreakFailure | null;
    questionEscalation: AgentQuestionEscalation | null;
    knownSecrets: readonly string[];
  },
): ClassifiedFailure {
  if (ctx.questionEscalation) {
    return {
      category: 'unknown',
      code: 'AGENT_QUESTION',
      note: redactAndTruncate(ctx.questionEscalation.formatted, {
        maxChars: MAX_ERROR_NOTE_CHARS,
        knownSecrets: ctx.knownSecrets,
      }).text,
      detail: redactAndTruncate(ctx.questionEscalation.formatted, {
        maxChars: MAX_DETAIL_CHARS,
        knownSecrets: ctx.knownSecrets,
      }).text,
      retryable: false,
      exitCode: null,
      exitSignal: null,
    };
  }

  if (ctx.circuitBreak) {
    return {
      category: ctx.circuitBreak.category,
      code: ctx.circuitBreak.code,
      note: ctx.circuitBreak.note,
      detail: ctx.circuitBreak.detail,
      retryable: false,
      exitCode: null,
      exitSignal: null,
    };
  }

  const rawMessage = stringifyCompact(error);
  const redactedDetail = rawMessage
    ? redactAndTruncate(rawMessage, {
        maxChars: MAX_DETAIL_CHARS,
        knownSecrets: ctx.knownSecrets,
      }).text
    : null;
  const { exitCode, exitSignal } = extractExitMetadata(error);

  if (ctx.stalled) {
    return {
      category: 'stalled',
      code: 'LOCAL_SESSION_STALLED',
      note: 'Local Copilot session stalled without activity.',
      detail: redactedDetail,
      retryable: true,
      exitCode: null,
      exitSignal: null,
    };
  }

  if (ctx.timedOut || isTimeoutError(error)) {
    return {
      category: 'timeout',
      code: 'LOCAL_SESSION_TIMEOUT',
      note: 'Local Copilot session timed out.',
      detail: redactedDetail,
      retryable: false,
      exitCode: null,
      exitSignal: null,
    };
  }

  if (error instanceof ApiFailure) {
    if (error.code === 'COPILOT_REAUTH_REQUIRED' || error.code === 'GRANT_REAUTH_REQUIRED') {
      return {
        category: 'auth',
        code: 'COPILOT_REAUTH_REQUIRED',
        note: 'Copilot authorization is required to run a local session.',
        detail: redactedDetail,
        retryable: false,
        exitCode: null,
        exitSignal: null,
      };
    }
    if (error.code === 'AUTH_REQUIRED' || error.code === 'ACCESS_DENIED') {
      return {
        category: 'auth',
        code: error.code,
        note: 'Copilot authorization is required to run a local session.',
        detail: redactedDetail,
        retryable: false,
        exitCode: null,
        exitSignal: null,
      };
    }
    return {
      category: ctx.turnStarted ? 'unknown' : 'startup',
      code: error.code,
      note: 'Local Copilot session failed before completion.',
      detail: redactedDetail,
      retryable: false,
      exitCode: null,
      exitSignal: null,
    };
  }

  if (AUTH_ERROR.test(rawMessage)) {
    return {
      category: 'auth',
      code: 'COPILOT_REAUTH_REQUIRED',
      note: 'Copilot authorization is required to run a local session.',
      detail: redactedDetail,
      retryable: false,
      exitCode,
      exitSignal,
    };
  }

  if (MODEL_UNAVAILABLE_ERROR.test(rawMessage)) {
    return {
      category: 'startup',
      code: 'MODEL_UNAVAILABLE',
      note: 'Configured Copilot model is not available for this account.',
      detail: redactedDetail,
      retryable: false,
      exitCode,
      exitSignal,
    };
  }

  if (NATIVE_PERMISSION_ORCHESTRATOR_ERROR.test(rawMessage)) {
    return {
      category: 'tool_error',
      code: 'LOCAL_PERMISSION_ORCHESTRATOR_ERROR',
      note: 'Local Copilot session hit a native tool permission orchestrator error.',
      detail: redactedDetail,
      retryable: false,
      exitCode,
      exitSignal,
    };
  }

  if (exitCode !== null || exitSignal !== null || PROCESS_EXIT_ERROR.test(rawMessage)) {
    return {
      category: 'process_exit',
      code: 'LOCAL_PROCESS_EXIT',
      note: 'Local Copilot child process exited unexpectedly.',
      detail: redactedDetail,
      retryable: !/enoent/i.test(rawMessage),
      exitCode,
      exitSignal,
    };
  }

  if (isTransientTransportError(error)) {
    return {
      category: ctx.turnStarted ? 'process_exit' : 'startup',
      code: ctx.turnStarted ? 'LOCAL_TRANSPORT_FAILED' : 'LOCAL_STARTUP_FAILED',
      note: ctx.turnStarted
        ? 'Local Copilot session lost connection unexpectedly.'
        : 'Local Copilot session failed to start.',
      detail: redactedDetail,
      retryable: true,
      exitCode,
      exitSignal,
    };
  }

  if (!ctx.turnStarted && TRANSIENT_STARTUP_ERROR.test(rawMessage) && !/enoent/i.test(rawMessage)) {
    return {
      category: 'startup',
      code: 'LOCAL_STARTUP_FAILED',
      note: 'Local Copilot session failed to start.',
      detail: redactedDetail,
      retryable: true,
      exitCode,
      exitSignal,
    };
  }

  return {
    category: 'unknown',
    code: 'LOCAL_SESSION_FAILED',
    note: 'Local Copilot session failed unexpectedly.',
    detail: redactedDetail,
    retryable: false,
    exitCode,
    exitSignal,
  };
}

/** Races `pending` against `signal` and an optional `timeoutMs`, swallowing late SDK rejections. */
export async function raceWithSignal<T>(
  pending: Promise<T>,
  signal: AbortSignal,
  timeoutMs?: number,
): Promise<T> {
  void pending.catch(() => undefined);
  if (signal.aborted) throw signal.reason;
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

/** Waits `delayMs` unless `signal` aborts first. */
export async function waitBackoff(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason;
  if (delayMs <= 0) return;
  const done = Promise.withResolvers<void>();
  const listener = addAbortListener(signal, () => done.reject(signal.reason));
  const timer = setTimeout(() => done.resolve(), delayMs);
  try {
    await done.promise;
  } finally {
    clearTimeout(timer);
    listener[Symbol.dispose]();
  }
}

/** Reads post-turn SDK usage metrics on a best-effort bounded timeout, returning `null` on error. */
export async function readBestEffortUsage(
  session: LocalSdkSession,
  timeoutMs: number,
): Promise<SessionUsage | null> {
  const controller = new AbortController();
  try {
    return toSessionUsage(
      await raceWithSignal(session.rpc.usage.getMetrics(), controller.signal, timeoutMs),
    );
  } catch {
    return null;
  }
}

/** Runs `work()` bounded by `timeoutMs`, returning `true` when settled cleanly within the deadline. */
export async function boundedConfirm(
  work: () => Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work().then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs `work()` bounded by `timeoutMs` while ignoring errors and timeouts. */
export async function boundedIgnore(work: () => Promise<void>, timeoutMs: number): Promise<void> {
  await boundedConfirm(work, timeoutMs);
}

function buildFallbackToolContext(store: RunStore, input: LocalTurnLaunch): LocalToolContextInput {
  const run = store.run(input.runId)!;
  const piece = input.pieceId
    ? store.pieces(input.runId).find((candidate) => candidate.pieceId === input.pieceId)
    : undefined;
  const approvedPlan = store.revisions(input.runId).find(({ decision }) => decision === 'approve')?.plan;
  return {
    issueNumber: run.parentIssueNumber,
    issueTitle: run.title,
    repository: `${run.repoOwner}/${run.repoName}`,
    planSummary: approvedPlan?.summary ?? null,
    piece: piece
      ? {
          id: piece.pieceId,
          title: piece.title,
          scope: piece.scope,
          acceptanceChecks: piece.acceptanceChecks,
          dependsOn: piece.dependsOn,
        }
      : null,
  };
}

/** Builds the guarded `LocalSdkSessionConfig` with factory tools, permission guard, and Windows headless shell. */
export function buildLocalSessionConfig(deps: {
  input: QueuedTurnLaunch;
  store: RunStore;
  activityIngest: ActivityIngestPort | undefined;
  bridge: ReturnType<typeof createTurnConsoleBridge>;
  knownSecrets: readonly string[];
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  maxPermissionDenials: number;
  attemptController: AbortController;
  resetStallTimer: () => void;
  addSessionEvent: (name: string, attrs?: Record<string, unknown>) => void;
  guardRejectedToolCallIds: Set<string>;
  getCircuitBreak: () => CircuitBreakFailure | null;
  setCircuitBreak: (failure: CircuitBreakFailure) => void;
  setQuestionEscalation: (escalation: AgentQuestionEscalation) => void;
  now: () => number;
}): LocalSdkSessionConfig {
  const {
    input, store, activityIngest, bridge, knownSecrets, env, platform, maxPermissionDenials,
    attemptController, resetStallTimer, addSessionEvent, guardRejectedToolCallIds,
    getCircuitBreak, setCircuitBreak, setQuestionEscalation, now,
  } = deps;
  const phaseAgent = input.agent;
  let consecutivePermissionDenials = 0;

  const onPermissionDecision = (decisionEvent: PermissionDecisionEvent): void => {
    resetStallTimer();
    addSessionEvent('permission.decision', {
      'session.permission_kind': decisionEvent.kind,
      'session.permission_decision': decisionEvent.decision,
    });
    recordPermissionDecision(decisionEvent.kind, decisionEvent.decision);
    const redactedTarget = decisionEvent.target
      ? redactAndTruncate(decisionEvent.target, { maxChars: 200, knownSecrets }).text
      : decisionEvent.kind;
    const reason = decisionEvent.reason ?? decisionEvent.decision;
    const summary =
      decisionEvent.decision === 'reject'
        ? `Denied ${decisionEvent.kind}: ${reason}`
        : decisionEvent.decision === 'no-result'
          ? `Deferred ${decisionEvent.kind} (managed approval)`
          : `Allowed ${decisionEvent.kind}: ${redactedTarget}`;
    const detail = JSON.stringify({
      kind: decisionEvent.kind,
      decision: decisionEvent.decision,
      ...(decisionEvent.reason ? { reason: decisionEvent.reason } : {}),
      ...(decisionEvent.target ? { target: redactedTarget } : {}),
    });
    bridge.recordConsoleEvent('permission', summary, {
      toolName: decisionEvent.kind,
      toolCallId: decisionEvent.toolCallId ?? null,
      detail,
      extra: { permissionKind: decisionEvent.kind, decision: decisionEvent.decision },
    });

    if (decisionEvent.decision === 'reject') {
      if (decisionEvent.toolCallId) guardRejectedToolCallIds.add(decisionEvent.toolCallId);
      consecutivePermissionDenials += 1;
      if (consecutivePermissionDenials >= maxPermissionDenials && !getCircuitBreak()) {
        const failure: CircuitBreakFailure = {
          category: 'permission_denied',
          code: 'LOCAL_PERMISSION_DENIED_LOOP',
          note: 'Local Copilot session exceeded consecutive permission denials.',
          detail: bridge.safeRedact(reason, MAX_DETAIL_CHARS),
        };
        setCircuitBreak(failure);
        addSessionEvent('circuit_break', {
          'session.failure_category': failure.category,
          'error.code': failure.code,
        });
        recordCircuitBreak(failure.category, failure.code);
        attemptController.abort(new Error(failure.note));
      }
    } else {
      consecutivePermissionDenials = 0;
    }
  };

  const permissionGuard = createPermissionGuard(input.workspacePath, {
    onDecision: onPermissionDecision,
    allowedReadRoots: [phaseAgent.pluginDir],
  });
  const windowsHeadlessShell =
    platform === 'win32'
      ? createWindowsHeadlessPowerShellTool({
          workspacePath: input.workspacePath,
          env,
          permissionGuard,
          signal: attemptController.signal,
        })
      : null;

  const toolContext = input.toolContext ?? buildFallbackToolContext(store, input);
  const factoryTools = createLocalFactoryTools({
    role: factoryToolRoleForPass(input.passKind),
    workspacePath: input.workspacePath,
    toolContext,
    recordActivity: (label) => {
      try {
        const at = now();
        store.atomic(() => {
          store.addActivity(input.runId, 'note', bridge.safeRedact(label, MAX_SUMMARY_CHARS), input.pieceId);
          store.updateLocalTurn(input.sessionRowId, { heartbeatAt: at });
          store.updateSession(input.sessionRowId, { observedAt: at });
        });
      } catch {
        // Never let tool activity persistence crash a tool handler.
      }
    },
    recordConsoleEvent: (kind, summary, data) => {
      const extra =
        data !== undefined && Object.hasOwn(data, 'summary') && !Object.hasOwn(data, 'findingSummary')
          ? { ...data, findingSummary: data['summary'] }
          : data;
      bridge.recordConsoleEvent(kind, summary, {
        toolName: typeof data?.['tool'] === 'string' ? data['tool'] : null,
        ...(extra !== undefined ? { extra } : {}),
      });
    },
    recordFinding: (finding) =>
      store.atomic(() => {
        const existing = store.countRunFindings(input.runId);
        if (existing >= finding.limit) return { recorded: false as const, count: existing };
        const nextCount = existing + 1;
        const at = now();
        store.addActivity(
          input.runId,
          'note',
          bridge.safeRedact(`Reported finding in ${finding.path}: ${finding.summary}`, MAX_SUMMARY_CHARS),
          input.pieceId,
        );
        store.updateLocalTurn(input.sessionRowId, { heartbeatAt: at });
        store.updateSession(input.sessionRowId, { observedAt: at });
        const findingPayload = bridge.buildConsolePayload(
          `Out-of-scope finding in ${finding.path}: ${finding.summary}`,
          {
            toolName: 'report_finding',
            extra: {
              tool: 'report_finding', path: finding.path, findingSummary: finding.summary,
              suggestion: finding.suggestion, count: nextCount, limit: finding.limit,
            },
          },
        );
        if (activityIngest) {
          const seq = bridge.nextSupervisorSeq();
          const title =
            typeof findingPayload['summary'] === 'string'
              ? findingPayload['summary'].slice(0, 300)
              : 'Out-of-scope finding reported';
          bridge.safeRecordActivity({
            runId: input.runId, pieceId: input.pieceId, sessionRowId: input.sessionRowId,
            runtimeSource: 'factory_managed', eventId: `supervisor:${input.sessionRowId}:status:${seq}`,
            sdkType: 'supervisor.status', category: 'lifecycle', level: 3, status: 'info',
            title, payload: findingPayload, occurredAt: at,
          });
        } else {
          store.appendLocalSessionEvent({
            runId: input.runId, sessionRowId: input.sessionRowId, kind: 'status',
            payload: findingPayload, occurredAt: at,
          });
        }
        return { recorded: true as const, count: nextCount };
      }),
    onAskRequester: (escalation) => {
      setQuestionEscalation({
        question: bridge.safeRedact(escalation.question, MAX_DETAIL_CHARS),
        choices: escalation.choices.map((choice) => bridge.safeRedact(choice, MAX_DETAIL_CHARS)),
        formatted: bridge.safeRedact(escalation.formatted, MAX_ERROR_NOTE_CHARS),
      });
      attemptController.abort(new Error('Agent escalated a question to the requester.'));
    },
    now,
  });

  const allTools: LocalSdkTool[] = [
    ...factoryTools,
    ...(windowsHeadlessShell ? [windowsHeadlessShell] : []),
  ];
  const availableTools: string[] = [
    'builtin:*',
    ...factoryTools.map((tool) => `custom:${tool.name}`),
    ...(windowsHeadlessShell ? ['custom:powershell'] : []),
  ];

  return {
    model: input.model,
    ...(input.reasoningEffort !== null && { reasoningEffort: input.reasoningEffort }),
    workingDirectory: input.workspacePath,
    onPermissionRequest: permissionGuard,
    customAgentsLocalOnly: true,
    mcpServers: {},
    ...buildPhaseSessionAgentConfig(phaseAgent),
    availableTools,
    ...(windowsHeadlessShell && { excludedTools: [...WINDOWS_EXCLUDED_SHELL_TOOLS] }),
    tools: allTools,
  };
}
