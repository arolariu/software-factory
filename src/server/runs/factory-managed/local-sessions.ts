import { addAbortListener } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, trace, type Context } from '@opentelemetry/api';
import { ApiFailure } from '../../http/problems.js';
import {
  domainOperation,
  observeLocalSessions,
  recordCircuitBreak,
  recordLocalRetry,
  recordLocalToolCall,
  recordPermissionDecision,
  recordSessionFinished,
  recordSessionStarted,
} from '../../telemetry/domain.js';
import { logEvent, type LogLevel } from '../../telemetry/logger.js';
import { sanitizeAttributes } from '../../telemetry/sanitize.js';
import type { RunStore } from '../../persistence/run-store.js';
import { readCopilotUsage } from '../../persistence/task-usage.js';
import { captureCost, costObservationMarker } from '../costs.js';
import type {
  ActivityKind,
  LocalFailureCategory,
  LocalPassKind,
  LocalSessionEventKind,
  LocalTurnStatusTransition,
  SessionUsage,
} from '../types.js';
import { createSdkEventNormalizer, type SdkEventNormalizer } from '../activity/normalize.js';
import type { ActivityEventInput, ActivityIngestPort } from '../activity/types.js';
import {
  buildPhaseSessionAgentConfig,
  resolvePhaseAgent,
  type PhaseCustomAgent,
  type ResolvedPhaseAgent,
} from './agent-binding.js';
import {
  createLocalFactoryTools,
  factoryToolRoleForPass,
  type AgentQuestionEscalation,
  type LocalToolContextInput,
} from './factory-tools.js';
import {
  createPermissionGuard,
  type GuardPermissionRequest,
  type GuardPermissionResult,
  type PermissionDecisionEvent,
} from './permission-guard.js';
import { maxConsoleInlineChars, redactAndTruncate } from './redact.js';
import {
  createWindowsHeadlessPowerShellTool,
  WINDOWS_EXCLUDED_SHELL_TOOLS,
  type LocalSdkTool,
} from './windows-shell-tool.js';

export const defaultMaxConcurrentLocalSessions = 2;
export const defaultLocalTurnTimeoutMs = 1_800_000;
export const defaultLocalStallTimeoutMs = 300_000;
export const defaultMaxTransientRetries = 2;
export const defaultRetryBackoffMs: readonly number[] = [5_000, 15_000];
export const defaultMaxConsecutiveToolFailures = 5;
export const defaultMaxConsecutivePermissionDenials = 5;
export const defaultMaxEventsPerTurn = 500;

const CLEANUP_TIMEOUT_MS = 5_000;
const METRICS_TIMEOUT_MS = 5_000;
const HEARTBEAT_THROTTLE_MS = 5_000;
const NANO_UNITS_PER_CREDIT = 1e9;
const MAX_SUMMARY_CHARS = 240;
const MAX_DETAIL_CHARS = maxConsoleInlineChars;
const MAX_ERROR_NOTE_CHARS = 2_000;
const MAX_EXCERPT_CHARS = 512;
const ALLOWED_CHILD_ENV_KEYS = [
  'PATH',
  'PATHEXT',
  'ComSpec',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'OS',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'CommonProgramFiles',
  'ProgramData',
  'TEMP',
  'TMP',
] as const;
const DEFAULT_WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';

const NATIVE_PERMISSION_ORCHESTRATOR_ERROR =
  /permission orchestrator internal error|native tool permission flow failed/i;
const MODEL_UNAVAILABLE_ERROR =
  /model\s+["']?[^"'\n]+["']?\s+is\s+not\s+available|model_not_found|unsupported model/i;
const AUTH_ERROR =
  /\b401\b|\b403\b|unauthorized|forbidden|bad credentials|token.*expired|reauth/i;
const TRANSIENT_TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
]);
const TRANSIENT_TRANSPORT_ERROR =
  /\b(?:econnreset|etimedout|epipe|eai_again|enotfound|econnrefused)\b|socket hang up|connection refused|temporarily unavailable/i;
const TRANSIENT_STARTUP_ERROR = /\bspawn\b/i;
const PROCESS_EXIT_ERROR =
  /exited unexpectedly|process exited|child process exited|sigkill|sigterm|sigsegv/i;
const BOUNDED_LIFECYCLE_EVENT_KINDS = new Set<LocalSessionEventKind>([
  'status',
  'retry',
  'usage',
  'error',
]);

const TOOL_LABELS: readonly (readonly [RegExp, string])[] = [
  [/^(?:apply_patch|create|edit)$/, 'Edited files'],
  [/^(?:(?:list|read|stop|write)_)?(?:bash|powershell)$/, 'Ran a command'],
  [/^(?:glob|grep|rg)$|search/, 'Searched'],
];

export interface LocalSdkEvent {
  id?: string;
  parentId?: string | null;
  type: string;
  agentId?: string;
  timestamp?: string;
  ephemeral?: boolean;
  data?: {
    parentToolCallId?: string;
    toolCallId?: string;
    toolName?: string;
    turnId?: string;
    success?: boolean;
    content?: unknown;
    arguments?: unknown;
    input?: unknown;
    command?: unknown;
    path?: unknown;
    result?: unknown;
    error?: unknown;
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
  enableConfigDiscovery: false;
  enableSkills: true;
  pluginDirectories: readonly string[];
  skillDirectories: readonly string[];
  agent: string;
  customAgents: readonly PhaseCustomAgent[];
  availableTools: readonly string[];
  excludedTools?: readonly string[];
  tools?: readonly LocalSdkTool[];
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
  promptSummary?: string;
  agent?: ResolvedPhaseAgent;
  toolContext?: LocalToolContextInput;
  prepareRetry?: (signal: AbortSignal) => Promise<void>;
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

interface CircuitBreakFailure {
  category: LocalFailureCategory;
  code: string;
  note: string;
  detail: string | null;
}

interface ClassifiedFailure {
  category: LocalFailureCategory;
  code: string;
  note: string;
  detail: string | null;
  retryable: boolean;
  exitCode: number | null;
  exitSignal: string | null;
}

const MAX_PAYLOAD_JSON_CHARS = 16_000;
const PAYLOAD_TRUNCATION_SUFFIX = '\n… [truncated]';

function shrinkFieldToFit(
  payload: Record<string, unknown>,
  key: 'detail' | 'summary',
  maxJsonChars: number,
): void {
  const value = payload[key];
  if (typeof value !== 'string') return;
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    payload[key] = mid === 0 ? PAYLOAD_TRUNCATION_SUFFIX : `${value.slice(0, mid)}${PAYLOAD_TRUNCATION_SUFFIX}`;
    if (JSON.stringify(payload).length <= maxJsonChars) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  payload[key] = lo === 0 ? PAYLOAD_TRUNCATION_SUFFIX : `${value.slice(0, lo)}${PAYLOAD_TRUNCATION_SUFFIX}`;
}

const RESERVED_CONSOLE_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'summary',
  'detail',
  'toolName',
  'toolCallId',
  'exitCode',
  'exitSignal',
  'retryAttempt',
  'truncated',
  'originalChars',
]);

const UNSAFE_CONSOLE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

// Guarantees serialized payload_json always satisfies migration v37's length(payload_json) <= 16384 CHECK
// even when detail/summary/extra contains control/NUL characters that expand 6x under JSON escaping.
export function fitConsolePayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (JSON.stringify(payload).length <= MAX_PAYLOAD_JSON_CHARS) return payload;
  const bounded: Record<string, unknown> = { ...payload, truncated: true };
  if (typeof bounded['detail'] === 'string') {
    if (bounded['originalChars'] === undefined) {
      bounded['originalChars'] = bounded['detail'].length;
    }
    shrinkFieldToFit(bounded, 'detail', MAX_PAYLOAD_JSON_CHARS);
  }
  if (JSON.stringify(bounded).length > MAX_PAYLOAD_JSON_CHARS) {
    delete bounded['detail'];
  }
  if (JSON.stringify(bounded).length > MAX_PAYLOAD_JSON_CHARS) {
    for (const key of Object.keys(bounded)) {
      if (!RESERVED_CONSOLE_ENVELOPE_KEYS.has(key)) {
        delete bounded[key];
      }
    }
    bounded['truncated'] = true;
  }
  if (JSON.stringify(bounded).length > MAX_PAYLOAD_JSON_CHARS) {
    shrinkFieldToFit(bounded, 'summary', MAX_PAYLOAD_JSON_CHARS);
  }
  return bounded;
}

function sanitizeConsoleValue(
  value: unknown,
  redactText: (text: string) => string,
  omitKeys?: ReadonlySet<string>,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeConsoleValue(item, redactText, undefined, seen));
    }
    const sanitized: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      if (UNSAFE_CONSOLE_OBJECT_KEYS.has(key) || omitKeys?.has(key)) continue;
      sanitized[key] = sanitizeConsoleValue(entryValue, redactText, undefined, seen);
    }
    return sanitized;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeConsoleExtra(
  extra: Record<string, unknown>,
  redactText: (text: string) => string,
): Record<string, unknown> {
  return sanitizeConsoleValue(extra, redactText, RESERVED_CONSOLE_ENVELOPE_KEYS) as Record<
    string,
    unknown
  >;
}

function buildStrippedEnv(ephemeralHome: string, platform: NodeJS.Platform): NodeJS.ProcessEnv {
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
    // PowerShell requires PATHEXT to recognize .exe/.cmd as native console executables; without it,
    // PowerShell falls back to ShellExecuteEx (UseShellExecute = true), opening visible Windows Terminal
    // windows and detaching stdout/stderr/$LASTEXITCODE.
    if (!env['PATHEXT']) env['PATHEXT'] = DEFAULT_WINDOWS_PATHEXT;
    if (!env['ComSpec']) {
      const sysRoot = env['SystemRoot'] ?? 'C:\\Windows';
      env['ComSpec'] = `${sysRoot}\\System32\\cmd.exe`;
    }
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

function isTransientTransportError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && TRANSIENT_TRANSPORT_CODES.has(code.toUpperCase())) {
      return true;
    }
  }
  const text = stringifyCompact(error);
  return TRANSIENT_TRANSPORT_ERROR.test(text);
}

function roleForPass(passKind: LocalPassKind): 'planner' | 'implementer' | 'reviewer' | 'resolver' {
  if (passKind.startsWith('planner_')) return 'planner';
  if (passKind === 'review_piece') return 'reviewer';
  if (passKind === 'resolve_conflicts' || passKind === 'fix_visual_evidence') return 'resolver';
  return 'implementer';
}

function isTimeoutError(error: unknown): boolean {
  if (isTransientTransportError(error)) return false;
  return error instanceof Error && (error.name === 'TimeoutError' || /timed?\s*out/i.test(error.message));
}

function stringifyCompact(value: unknown): string {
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

function extractToolErrorInfo(error: unknown): { code: string | null; message: string } {
  if (!error) return { code: null, message: '' };
  if (typeof error === 'object') {
    const rec = error as { code?: unknown; message?: unknown };
    return {
      code: typeof rec.code === 'string' ? rec.code : null,
      message: typeof rec.message === 'string' ? rec.message : stringifyCompact(error),
    };
  }
  return { code: null, message: stringifyCompact(error) };
}

function extractToolStartDetail(data: NonNullable<LocalSdkEvent['data']>): string | null {
  const candidate = data.command ?? data.path ?? data.arguments ?? data.input;
  const text = stringifyCompact(candidate).trim();
  return text.length > 0 ? text : null;
}

function classifyAttemptFailure(
  error: unknown,
  context: {
    timedOut: boolean;
    stalled: boolean;
    turnStarted: boolean;
    circuitBreak: CircuitBreakFailure | null;
    questionEscalation: AgentQuestionEscalation | null;
    knownSecrets: readonly string[];
  },
): ClassifiedFailure {
  if (context.questionEscalation) {
    const note = redactAndTruncate(context.questionEscalation.formatted, {
      maxChars: MAX_ERROR_NOTE_CHARS,
      knownSecrets: context.knownSecrets,
    }).text;
    const detail = redactAndTruncate(context.questionEscalation.formatted, {
      maxChars: MAX_DETAIL_CHARS,
      knownSecrets: context.knownSecrets,
    }).text;
    return {
      category: 'unknown',
      code: 'AGENT_QUESTION',
      note,
      detail,
      retryable: false,
      exitCode: null,
      exitSignal: null,
    };
  }

  if (context.circuitBreak) {
    return {
      category: context.circuitBreak.category,
      code: context.circuitBreak.code,
      note: context.circuitBreak.note,
      detail: context.circuitBreak.detail,
      retryable: false,
      exitCode: null,
      exitSignal: null,
    };
  }

  const rawMessage = stringifyCompact(error);
  const redactedDetail = rawMessage
    ? redactAndTruncate(rawMessage, {
        maxChars: MAX_DETAIL_CHARS,
        knownSecrets: context.knownSecrets,
      }).text
    : null;
  const { exitCode, exitSignal } = extractExitMetadata(error);

  if (context.stalled) {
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

  if (context.timedOut || isTimeoutError(error)) {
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
      category: context.turnStarted ? 'unknown' : 'startup',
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
      category: context.turnStarted ? 'process_exit' : 'startup',
      code: context.turnStarted ? 'LOCAL_TRANSPORT_FAILED' : 'LOCAL_STARTUP_FAILED',
      note: context.turnStarted
        ? 'Local Copilot session lost connection unexpectedly.'
        : 'Local Copilot session failed to start.',
      detail: redactedDetail,
      retryable: true,
      exitCode,
      exitSignal,
    };
  }

  if (!context.turnStarted && TRANSIENT_STARTUP_ERROR.test(rawMessage) && !/enoent/i.test(rawMessage)) {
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

async function waitBackoff(delayMs: number, signal: AbortSignal): Promise<void> {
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

async function readBestEffortUsage(session: LocalSdkSession, timeoutMs: number): Promise<SessionUsage | null> {
  const controller = new AbortController();
  try {
    return toSessionUsage(await raceWithSignal(session.rpc.usage.getMetrics(), controller.signal, timeoutMs));
  } catch {
    return null;
  }
}

async function boundedConfirm(work: () => Promise<void>, timeoutMs: number): Promise<boolean> {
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

async function boundedIgnore(work: () => Promise<void>, timeoutMs: number): Promise<void> {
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

export interface LocalSessionSupervisorOptions {
  store: RunStore;
  createClient?: LocalClientFactory;
  activityIngest?: ActivityIngestPort;
  maxConcurrent?: number | (() => number);
  turnTimeoutMs?: number;
  stallTimeoutMs?: number;
  metricsTimeoutMs?: number;
  maxTransientRetries?: number;
  retryBackoffMs?: readonly number[];
  maxConsecutiveToolFailures?: number;
  maxConsecutivePermissionDenials?: number;
  maxEventsPerTurn?: number;
  platform?: NodeJS.Platform;
  log?: (entry: Record<string, unknown>) => void;
  now?: () => number;
}

export function createLocalSessionSupervisor(deps: LocalSessionSupervisorOptions): LocalSessionSupervisor {
  const {
    store,
    createClient = createDefaultLocalClient,
    activityIngest,
    maxConcurrent = defaultMaxConcurrentLocalSessions,
    turnTimeoutMs = defaultLocalTurnTimeoutMs,
    stallTimeoutMs = defaultLocalStallTimeoutMs,
    metricsTimeoutMs = METRICS_TIMEOUT_MS,
    maxTransientRetries = defaultMaxTransientRetries,
    retryBackoffMs = defaultRetryBackoffMs,
    maxConsecutiveToolFailures = defaultMaxConsecutiveToolFailures,
    maxConsecutivePermissionDenials = defaultMaxConsecutivePermissionDenials,
    maxEventsPerTurn = defaultMaxEventsPerTurn,
    platform = process.platform,
    log,
    now = Date.now,
  } = deps;
  const currentConcurrencyLimit = (): number =>
    Math.max(1, typeof maxConcurrent === 'function' ? maxConcurrent() : maxConcurrent);
  const timeoutLimitMs = Math.max(1, turnTimeoutMs);
  const stallLimitMs = Math.max(1, stallTimeoutMs);
  const metricsLimitMs = Math.max(1, metricsTimeoutMs);
  const maxRetries = Math.max(0, maxTransientRetries);
  const maxToolFailures = Math.max(1, maxConsecutiveToolFailures);
  const maxPermissionDenials = Math.max(1, maxConsecutivePermissionDenials);
  const maxEventsLimit = Math.max(1, maxEventsPerTurn);

  type QueuedTurnLaunch = LocalTurnLaunch & { agent: ResolvedPhaseAgent };
  const running = new Map<string, RunningTurn>();
  const runningByRun = new Map<string, string>();
  const queue: Array<{ input: QueuedTurnLaunch; parentContext: Context }> = [];
  const queuedIds = new Set<string>();
  let stopObservingSessions: (() => void) | null = null;

  function syncSessionObserver(): void {
    const active = queue.length > 0 || running.size > 0;
    if (active && !stopObservingSessions) {
      stopObservingSessions = observeLocalSessions(() => ({
        queued: queue.length,
        active: running.size,
      }));
    } else if (!active && stopObservingSessions) {
      stopObservingSessions();
      stopObservingSessions = null;
    }
  }

  function emitLog(entry: Record<string, unknown>): void {
    const rawEvent = typeof entry['event'] === 'string' ? entry['event'] : 'local_session.event';
    const eventCode = rawEvent.replaceAll('.', '_').toUpperCase();
    const level: LogLevel =
      rawEvent === 'local_session.failed'
        ? 'error'
        : rawEvent === 'local_session.retrying'
          ? 'warn'
          : 'info';
    logEvent(level, eventCode, {
      ...(typeof entry['runId'] === 'string' ? { 'run.id': entry['runId'] } : {}),
      ...(typeof entry['sessionRowId'] === 'string' ? { 'session.row_id': entry['sessionRowId'] } : {}),
      ...(typeof entry['passKind'] === 'string' ? { 'run.pass_kind': entry['passKind'] } : {}),
      ...(typeof entry['model'] === 'string' ? { 'session.model': entry['model'] } : {}),
      ...(typeof entry['attempt'] === 'number' ? { 'session.attempt': entry['attempt'] } : {}),
      ...(typeof entry['retryCount'] === 'number' ? { 'session.retry_count': entry['retryCount'] } : {}),
      ...(typeof entry['failureCategory'] === 'string' ? { 'session.failure_category': entry['failureCategory'] } : {}),
      ...(typeof entry['errorCode'] === 'string' ? { 'error.code': entry['errorCode'] } : {}),
      ...(typeof entry['durationMs'] === 'number' ? { duration_ms: entry['durationMs'] } : {}),
    });
    if (!log) return;
    try {
      log(entry);
    } catch {
      // Never let structured logger errors disrupt session lifecycle.
    }
  }

  function isLive(sessionRowId: string): boolean {
    return running.has(sessionRowId) || queuedIds.has(sessionRowId);
  }

  function appendStatusHistory(
    sessionRowId: string,
    status: string,
    at: number,
    note?: string,
  ): LocalTurnStatusTransition[] {
    const existing = store.localTurn(sessionRowId)?.statusHistory ?? [];
    const next: LocalTurnStatusTransition = note ? { status, at, note } : { status, at };
    return [...existing, next];
  }

  function safeRecordActivity(event: ActivityEventInput): void {
    if (!activityIngest) return;
    try {
      activityIngest.record(event);
    } catch {
      // Never let activity event persistence crash the SDK session emitter.
    }
  }

  function safeRecordActivityMany(events: readonly ActivityEventInput[]): void {
    if (!activityIngest || events.length === 0) return;
    try {
      activityIngest.recordMany(events);
    } catch {
      // Never let activity event persistence crash the SDK session emitter.
    }
  }

  function markQueuedAborted(item: LocalTurnLaunch): void {
    const at = now();
    store.atomic(() => {
      if (!store.run(item.runId) || !store.localTurn(item.sessionRowId)) return;
      const history = appendStatusHistory(item.sessionRowId, 'aborted', at, 'Aborted while queued');
      store.updateLocalTurn(item.sessionRowId, {
        status: 'aborted',
        endedAt: at,
        heartbeatAt: at,
        statusHistory: history,
      });
      store.updateSession(item.sessionRowId, {
        providerState: 'cancelled',
        active: false,
        observedAt: at,
        turnEndedAt: at,
      });
      if (activityIngest) {
        safeRecordActivity({
          runId: item.runId,
          pieceId: item.pieceId,
          sessionRowId: item.sessionRowId,
          runtimeSource: 'factory_managed',
          eventId: `supervisor:status:${item.sessionRowId}:queued-aborted`,
          sdkType: 'supervisor.status',
          category: 'lifecycle',
          level: 3,
          status: 'cancelled',
          title: 'Session aborted while queued.',
          payload: { status: 'aborted', summary: 'Session aborted while queued.' },
          occurredAt: at,
        });
      } else {
        store.appendLocalSessionEvent({
          runId: item.runId,
          sessionRowId: item.sessionRowId,
          kind: 'status',
          payload: { status: 'aborted', summary: 'Session aborted while queued.' },
          occurredAt: at,
        });
      }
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

  function startTurn(input: QueuedTurnLaunch, parentContext: Context): void {
    const outerController = new AbortController();
    const entry: RunningTurn = {
      runId: input.runId,
      sessionRowId: input.sessionRowId,
      controller: outerController,
      aborted: false,
      timedOut: false,
      session: null,
      client: null,
      done: Promise.resolve(),
    };

    running.set(input.sessionRowId, entry);
    runningByRun.set(input.runId, input.sessionRowId);
    syncSessionObserver();

    const role = roleForPass(input.passKind);
    entry.done = context.with(parentContext, () => {
      recordSessionStarted(role, 'factory_managed');
      return domainOperation('run.session', {
        'run.id': input.runId,
        'session.row_id': input.sessionRowId,
        'session.role': role,
        'run.mode': 'factory_managed',
        'run.pass_kind': input.passKind,
        'session.model': input.model,
      }, async () => {
      const sessionSpan = trace.getActiveSpan();
      const addSessionEvent = (name: string, attrs: Record<string, unknown> = {}): void => {
        sessionSpan?.addEvent(name, sanitizeAttributes(attrs));
      };
      let failed = false;
      const turnStartedAt = now();
      let retryCount = 0;
      let totalToolCalls = 0;
      let totalFailedTools = 0;
      let lastOutputExcerpt: string | null = null;
      let eventCount = store.countLocalSessionEvents(input.sessionRowId);
      let truncatedEmitted = false;
      const knownSecrets: string[] = [];

      const safeRedact = (text: string, maxChars: number): string =>
        redactAndTruncate(text, { maxChars, knownSecrets }).text;

      let supervisorEventSeq = 0;
      const buildConsolePayload = (
        summary: string,
        opts?: {
          toolName?: string | null;
          toolCallId?: string | null;
          detail?: string | null;
          extra?: Record<string, unknown>;
        },
      ): Record<string, unknown> => {
        const sanitizedExtra = opts?.extra
          ? sanitizeConsoleExtra(opts.extra, (text) => safeRedact(text, MAX_DETAIL_CHARS))
          : {};
        const payload: Record<string, unknown> = {
          ...sanitizedExtra,
          summary: safeRedact(summary, MAX_SUMMARY_CHARS),
          ...(opts?.toolName ? { toolName: opts.toolName } : {}),
          ...(opts?.toolCallId ? { toolCallId: opts.toolCallId } : {}),
        };
        if (opts?.detail) {
          const detailRes = redactAndTruncate(opts.detail, {
            maxChars: MAX_DETAIL_CHARS,
            knownSecrets,
          });
          payload['detail'] = detailRes.text;
          if (detailRes.truncated) {
            payload['truncated'] = true;
            payload['originalChars'] = detailRes.originalChars;
          }
        }
        return fitConsolePayload(payload);
      };

      const recordConsoleEvent = (
        kind: LocalSessionEventKind,
        summary: string,
        opts?: {
          toolName?: string | null;
          toolCallId?: string | null;
          detail?: string | null;
          extra?: Record<string, unknown>;
          at?: number;
        },
      ): void => {
        if (activityIngest) {
          supervisorEventSeq += 1;
          const at = opts?.at ?? now();
          const payload = buildConsolePayload(summary, opts);
          const redactedSummary =
            typeof payload['summary'] === 'string' ? payload['summary'] : safeRedact(summary, MAX_SUMMARY_CHARS);
          const eventIdBase = `supervisor:${input.sessionRowId}:${kind}:${supervisorEventSeq}`;
          if (kind === 'prompt') {
            safeRecordActivity({
              runId: input.runId,
              pieceId: input.pieceId,
              sessionRowId: input.sessionRowId,
              runtimeSource: 'factory_managed',
              eventId: eventIdBase,
              sdkType: 'supervisor.prompt',
              category: 'message',
              level: 3,
              status: 'info',
              title: redactedSummary.slice(0, 300) || 'Prompt submitted',
              payload,
              occurredAt: at,
            });
          } else if (kind === 'permission') {
            const decision = opts?.extra?.['decision'];
            const rejected = decision === 'reject';
            const deferred = decision === 'no-result';
            safeRecordActivity({
              runId: input.runId,
              pieceId: input.pieceId,
              sessionRowId: input.sessionRowId,
              runtimeSource: 'factory_managed',
              eventId: opts?.toolCallId ? `perm:guard:${opts.toolCallId}` : eventIdBase,
              sdkType: 'permission.guard',
              category: 'permission',
              level: rejected ? 1 : 3,
              status: rejected ? 'denied' : deferred ? 'info' : 'succeeded',
              title: redactedSummary.slice(0, 300) || 'Permission decision',
              payload: { ...payload, decisionSource: 'local_guard' },
              occurredAt: at,
            });
          } else if (kind === 'retry') {
            safeRecordActivity({
              runId: input.runId,
              pieceId: input.pieceId,
              sessionRowId: input.sessionRowId,
              runtimeSource: 'factory_managed',
              eventId: eventIdBase,
              sdkType: 'supervisor.retry',
              category: 'lifecycle',
              level: 2,
              status: 'running',
              title: redactedSummary.slice(0, 300) || 'Retrying local session',
              payload,
              occurredAt: at,
            });
          } else if (kind === 'usage') {
            safeRecordActivity({
              runId: input.runId,
              pieceId: input.pieceId,
              sessionRowId: input.sessionRowId,
              runtimeSource: 'factory_managed',
              eventId: eventIdBase,
              sdkType: 'supervisor.usage',
              category: 'usage',
              level: 4,
              status: 'info',
              title: redactedSummary.slice(0, 300) || 'Recorded SDK usage metrics.',
              payload,
              occurredAt: at,
            });
          } else if (kind === 'error') {
            safeRecordActivity({
              runId: input.runId,
              pieceId: input.pieceId,
              sessionRowId: input.sessionRowId,
              runtimeSource: 'factory_managed',
              eventId: eventIdBase,
              sdkType: 'supervisor.error',
              category: 'error',
              level: 1,
              status: 'failed',
              title: redactedSummary.slice(0, 300) || 'Local session error',
              payload,
              occurredAt: at,
            });
          } else if (kind === 'status') {
            const lower = summary.toLowerCase();
            const status = lower.includes('completed')
              ? 'succeeded'
              : lower.includes('aborted')
                ? 'cancelled'
                : lower.includes('starting')
                  ? 'running'
                  : 'info';
            safeRecordActivity({
              runId: input.runId,
              pieceId: input.pieceId,
              sessionRowId: input.sessionRowId,
              runtimeSource: 'factory_managed',
              eventId: eventIdBase,
              sdkType: 'supervisor.status',
              category: 'lifecycle',
              level: 3,
              status,
              title: redactedSummary.slice(0, 300) || 'Session status',
              payload,
              occurredAt: at,
            });
          }
          return;
        }
        try {
          const isLifecycle = BOUNDED_LIFECYCLE_EVENT_KINDS.has(kind);
          if (!isLifecycle && eventCount >= maxEventsLimit) {
            if (!truncatedEmitted) {
              truncatedEmitted = true;
              store.appendLocalSessionEvent({
                runId: input.runId,
                sessionRowId: input.sessionRowId,
                kind: 'truncated',
                payload: {
                  summary:
                    'Console event limit reached for this session turn; earlier events are preserved.',
                },
                occurredAt: opts?.at ?? now(),
              });
            }
            return;
          }
          if (!isLifecycle) eventCount += 1;
          store.appendLocalSessionEvent({
            runId: input.runId,
            sessionRowId: input.sessionRowId,
            kind,
            payload: buildConsolePayload(summary, opts),
            occurredAt: opts?.at ?? now(),
          });
        } catch {
          // Never let console event persistence crash the SDK session emitter.
        }
      };

      const phaseAgent = input.agent;
      const agentScriptNames = phaseAgent.scripts.map((script) => script.name);

      const initialPromptSummary = input.promptSummary
        ? safeRedact(input.promptSummary, MAX_EXCERPT_CHARS)
        : undefined;

      store.atomic(() => {
        const history = appendStatusHistory(input.sessionRowId, 'running', turnStartedAt);
        store.updateLocalTurn(input.sessionRowId, {
          status: 'running',
          startedAt: turnStartedAt,
          heartbeatAt: turnStartedAt,
          agentPackage: phaseAgent.packageName,
          agentName: phaseAgent.agentName,
          agentSkills: [...phaseAgent.skills],
          agentScripts: agentScriptNames,
          ...(initialPromptSummary !== undefined && { promptSummary: initialPromptSummary }),
          statusHistory: history,
        });
        store.updateSession(input.sessionRowId, {
          providerState: 'in_progress',
          observedAt: turnStartedAt,
        });
      });

      if (initialPromptSummary !== undefined) {
        recordConsoleEvent('prompt', initialPromptSummary, { at: turnStartedAt });
      }
      emitLog({
        event: 'local_session.started',
        runId: input.runId,
        sessionRowId: input.sessionRowId,
        passKind: input.passKind,
        model: input.model,
      });

      const timeoutTimer = setTimeout(() => {
        entry.timedOut = true;
        outerController.abort(new DOMException('Local Copilot session timed out.', 'TimeoutError'));
      }, timeoutLimitMs);

      const recordTerminalFailure = (
        classified: ClassifiedFailure,
        endedAt: number,
        usage: SessionUsage | null,
        attemptNumber: number,
      ): void => {
        const terminalStatus = classified.category === 'timeout' ? 'timed_out' : 'failed';
        store.atomic(() => {
          const history = appendStatusHistory(
            input.sessionRowId,
            terminalStatus,
            endedAt,
            classified.code,
          );
          store.updateLocalTurn(input.sessionRowId, {
            status: terminalStatus,
            failureCategory: classified.category,
            errorCode: classified.code,
            errorNote: classified.note,
            errorDetail: classified.detail,
            exitCode: classified.exitCode,
            exitSignal: classified.exitSignal,
            retryCount,
            toolCallCount: totalToolCalls,
            failedToolCount: totalFailedTools,
            lastOutputExcerpt,
            endedAt,
            heartbeatAt: endedAt,
            statusHistory: history,
          });
          store.updateSession(input.sessionRowId, {
            providerState: terminalStatus,
            observedAt: endedAt,
            turnEndedAt: endedAt,
            ...(usage !== null && { usageSource: 'sdk', usage }),
          });
          if (usage !== null && entry.session) {
            recordSdkUsage(input.sessionRowId, input.runId, entry.session.sessionId, usage, endedAt);
          }
        });
        failed = true;
        recordConsoleEvent('error', classified.note, {
          detail: classified.detail,
          at: endedAt,
        });
        emitLog({
          event: 'local_session.failed',
          runId: input.runId,
          sessionRowId: input.sessionRowId,
          passKind: input.passKind,
          attempt: attemptNumber,
          failureCategory: classified.category,
          errorCode: classified.code,
          exitCode: classified.exitCode,
          exitSignal: classified.exitSignal,
          retryCount,
          toolCallCount: totalToolCalls,
          failedToolCount: totalFailedTools,
          durationMs: Math.max(0, endedAt - turnStartedAt),
        });
      };

      const recordAborted = (
        endedAt: number,
        usage: SessionUsage | null,
        summary: string,
        attemptNumber: number,
      ): void => {
        store.atomic(() => {
          const history = appendStatusHistory(input.sessionRowId, 'aborted', endedAt);
          store.updateLocalTurn(input.sessionRowId, {
            status: 'aborted',
            endedAt,
            heartbeatAt: endedAt,
            toolCallCount: totalToolCalls,
            failedToolCount: totalFailedTools,
            retryCount,
            lastOutputExcerpt,
            statusHistory: history,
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
        recordConsoleEvent('status', summary, { at: endedAt });
        emitLog({
          event: 'local_session.aborted',
          runId: input.runId,
          sessionRowId: input.sessionRowId,
          passKind: input.passKind,
          attempt: attemptNumber,
          retryCount,
        });
      };

      try {
        while (true) {
          const attemptNumber = retryCount + 1;
          const attemptController = new AbortController();
          const outerAbortLink = addAbortListener(outerController.signal, () => {
            attemptController.abort(outerController.signal.reason);
          });

          let ephemeralHome: ReturnType<typeof mkdtempDisposableSync> | null = null;
          let unsubscribe: (() => void) | null = null;
          let pendingStart: { client: LocalSdkClient; starting: Promise<void>; settled: boolean } | null = null;
          let stallTimer: ReturnType<typeof setTimeout> | undefined;
          let stalled = false;
          let turnStarted = false;
          let metricsAttempted = false;
          let capturedUsage: SessionUsage | null = null;
          let circuitBreak: CircuitBreakFailure | null = null;
          let questionEscalation: AgentQuestionEscalation | null = null;
          let consecutiveToolFailures = 0;
          let consecutivePermissionDenials = 0;
          const guardRejectedToolCallIds = new Set<string>();
          let lastHeartbeatAt = now();
          const normalizer: SdkEventNormalizer | null = activityIngest
            ? createSdkEventNormalizer({
                runId: input.runId,
                sessionRowId: input.sessionRowId,
                pieceId: input.pieceId,
                runtimeSource: 'factory_managed',
                knownSecrets: () => knownSecrets,
                now,
              })
            : null;
          let shellFlushTimer: ReturnType<typeof setTimeout> | undefined;
          const clearShellFlushTimer = (): void => {
            if (shellFlushTimer !== undefined) {
              clearTimeout(shellFlushTimer);
              shellFlushTimer = undefined;
            }
          };
          const scheduleShellFlush = (): void => {
            if (!normalizer) return;
            const delay = normalizer.nextFlushDelayMs();
            if (delay === null) {
              clearShellFlushTimer();
              return;
            }
            if (shellFlushTimer !== undefined) return;
            shellFlushTimer = setTimeout(() => {
              shellFlushTimer = undefined;
              if (!normalizer) return;
              try {
                safeRecordActivityMany(normalizer.flushExpired());
              } catch {
                // Never let timed flush errors disrupt the session.
              }
              scheduleShellFlush();
            }, delay);
          };
          const flushNormalizer = (): void => {
            clearShellFlushTimer();
            if (!normalizer) return;
            try {
              safeRecordActivityMany(normalizer.flush());
            } catch {
              // Never let flush errors disrupt teardown.
            }
          };

          const teardownAttempt = async (confirmForRetry = false): Promise<boolean> => {
            let clientStopped = true;
            clearShellFlushTimer();
            unsubscribe?.();
            unsubscribe = null;
            flushNormalizer();
            if (entry.session) {
              await boundedIgnore(() => entry.session!.disconnect(), CLEANUP_TIMEOUT_MS);
              entry.session = null;
            }
            if (pendingStart) {
              const pending = pendingStart;
              pendingStart = null;
              const settled =
                pending.settled ||
                (confirmForRetry &&
                  (await boundedConfirm(
                    () => pending.starting.then(() => undefined, () => undefined),
                    CLEANUP_TIMEOUT_MS,
                  )));
              if (settled) {
                clientStopped = await boundedConfirm(
                  () => pending.client.forceStop(),
                  CLEANUP_TIMEOUT_MS,
                );
              } else {
                clientStopped = false;
                // Stop late-settling start() without racing the spawning child or blocking terminal slot release.
                void pending.starting.then(
                  () => boundedIgnore(() => pending.client.forceStop(), CLEANUP_TIMEOUT_MS),
                  () => boundedIgnore(() => pending.client.forceStop(), CLEANUP_TIMEOUT_MS),
                );
              }
            }
            if (entry.client) {
              const client = entry.client;
              entry.client = null;
              const stopped = await boundedConfirm(() => client.forceStop(), CLEANUP_TIMEOUT_MS);
              clientStopped = clientStopped && stopped;
            }
            if (ephemeralHome) {
              try {
                ephemeralHome.remove();
              } catch {
                // Best-effort temp directory cleanup.
              }
              ephemeralHome = null;
            }
            return clientStopped;
          };

          const clearStallTimer = (): void => {
            clearTimeout(stallTimer);
            stallTimer = undefined;
          };

          const resetStallTimer = (): void => {
            clearStallTimer();
            if (!turnStarted || attemptController.signal.aborted) return;
            stallTimer = setTimeout(() => {
              stalled = true;
              addSessionEvent('stall.detected', { 'session.attempt': attemptNumber });
              attemptController.abort(new DOMException('Local Copilot session stalled.', 'StallError'));
            }, stallLimitMs);
          };

          addSessionEvent('attempt.start', {
            'session.attempt': attemptNumber,
            'session.model': input.model,
            'run.pass_kind': input.passKind,
          });
          recordConsoleEvent(
            'status',
            attemptNumber === 1
              ? `Starting ${input.passKind} session (${input.model}).`
              : `Starting ${input.passKind} retry attempt ${attemptNumber} (${input.model}).`,
          );

          try {
            const token = await raceWithSignal(input.copilotToken(), attemptController.signal);
            if (token.length >= 8 && !knownSecrets.includes(token)) {
              knownSecrets.push(token);
            }
            ephemeralHome = mkdtempDisposableSync(join(tmpdir(), 'factory-local-home-'));
            const env = buildStrippedEnv(ephemeralHome.path, platform);

            const createdClient = createClient({
              gitHubToken: token,
              useLoggedInUser: false,
              mode: 'empty',
              workingDirectory: input.workspacePath,
              baseDirectory: ephemeralHome.path,
              env,
              logLevel: 'none',
            }).then((resolvedClient) => {
              if (attemptController.signal.aborted) {
                void boundedIgnore(() => resolvedClient.forceStop(), CLEANUP_TIMEOUT_MS);
              }
              return resolvedClient;
            });
            const client = await raceWithSignal(createdClient, attemptController.signal);

            const starting = client.start();
            const startTrack = { client, starting, settled: false };
            void starting.then(
              () => { startTrack.settled = true; },
              () => { startTrack.settled = true; },
            );
            pendingStart = startTrack;
            await raceWithSignal(starting, attemptController.signal);
            pendingStart = null;
            entry.client = client;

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
              recordConsoleEvent('permission', summary, {
                toolName: decisionEvent.kind,
                toolCallId: decisionEvent.toolCallId ?? null,
                detail,
                extra: {
                  permissionKind: decisionEvent.kind,
                  decision: decisionEvent.decision,
                },
              });

              if (decisionEvent.decision === 'reject') {
                if (decisionEvent.toolCallId) {
                  guardRejectedToolCallIds.add(decisionEvent.toolCallId);
                }
                consecutivePermissionDenials += 1;
                if (consecutivePermissionDenials >= maxPermissionDenials && !circuitBreak) {
                  circuitBreak = {
                    category: 'permission_denied',
                    code: 'LOCAL_PERMISSION_DENIED_LOOP',
                    note: 'Local Copilot session exceeded consecutive permission denials.',
                    detail: safeRedact(reason, MAX_DETAIL_CHARS),
                  };
                  addSessionEvent('circuit_break', {
                    'session.failure_category': circuitBreak.category,
                    'error.code': circuitBreak.code,
                  });
                  recordCircuitBreak(circuitBreak.category, circuitBreak.code);
                  attemptController.abort(new Error(circuitBreak.note));
                }
              } else {
                consecutivePermissionDenials = 0;
              }
            };

            const permissionGuard = createPermissionGuard(input.workspacePath, {
              onDecision: onPermissionDecision,
              allowedReadRoots: [phaseAgent.pluginDir],
            });
            const isWindows = platform === 'win32';
            const windowsHeadlessShell = isWindows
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
                    store.addActivity(
                      input.runId,
                      'note',
                      safeRedact(label, MAX_SUMMARY_CHARS),
                      input.pieceId,
                    );
                    store.updateLocalTurn(input.sessionRowId, { heartbeatAt: at });
                    store.updateSession(input.sessionRowId, { observedAt: at });
                  });
                } catch {
                  // Never let tool activity persistence crash a tool handler.
                }
              },
              recordConsoleEvent: (kind, summary, data) => {
                const extra =
                  data !== undefined &&
                  Object.hasOwn(data, 'summary') &&
                  !Object.hasOwn(data, 'findingSummary')
                    ? { ...data, findingSummary: data['summary'] }
                    : data;
                recordConsoleEvent(kind, summary, {
                  toolName: typeof data?.['tool'] === 'string' ? data['tool'] : null,
                  ...(extra !== undefined ? { extra } : {}),
                });
              },
              recordFinding: (finding) => {
                return store.atomic(() => {
                  const existing = store.countRunFindings(input.runId);
                  if (existing >= finding.limit) {
                    return { recorded: false as const, count: existing };
                  }
                  const nextCount = existing + 1;
                  const at = now();
                  store.addActivity(
                    input.runId,
                    'note',
                    safeRedact(`Reported finding in ${finding.path}: ${finding.summary}`, MAX_SUMMARY_CHARS),
                    input.pieceId,
                  );
                  store.updateLocalTurn(input.sessionRowId, { heartbeatAt: at });
                  store.updateSession(input.sessionRowId, { observedAt: at });
                  const findingSummaryText = `Out-of-scope finding in ${finding.path}: ${finding.summary}`;
                  const findingPayload = buildConsolePayload(findingSummaryText, {
                    toolName: 'report_finding',
                    extra: {
                      tool: 'report_finding',
                      path: finding.path,
                      findingSummary: finding.summary,
                      suggestion: finding.suggestion,
                      count: nextCount,
                      limit: finding.limit,
                    },
                  });
                  if (activityIngest) {
                    supervisorEventSeq += 1;
                    const title =
                      typeof findingPayload['summary'] === 'string'
                        ? findingPayload['summary'].slice(0, 300)
                        : 'Out-of-scope finding reported';
                    safeRecordActivity({
                      runId: input.runId,
                      pieceId: input.pieceId,
                      sessionRowId: input.sessionRowId,
                      runtimeSource: 'factory_managed',
                      eventId: `supervisor:${input.sessionRowId}:status:${supervisorEventSeq}`,
                      sdkType: 'supervisor.status',
                      category: 'lifecycle',
                      level: 3,
                      status: 'info',
                      title,
                      payload: findingPayload,
                      occurredAt: at,
                    });
                  } else {
                    store.appendLocalSessionEvent({
                      runId: input.runId,
                      sessionRowId: input.sessionRowId,
                      kind: 'status',
                      payload: findingPayload,
                      occurredAt: at,
                    });
                  }
                  return { recorded: true as const, count: nextCount };
                });
              },
              onAskRequester: (escalation) => {
                questionEscalation = {
                  question: safeRedact(escalation.question, MAX_DETAIL_CHARS),
                  choices: escalation.choices.map((choice) => safeRedact(choice, MAX_DETAIL_CHARS)),
                  formatted: safeRedact(escalation.formatted, MAX_ERROR_NOTE_CHARS),
                };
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

            // SDK 1.0.34 in mode:'empty' requires availableTools to be explicitly specified;
            // 'builtin:*' enables all built-in coding agent tools (governed by permission guard) alongside
            // role-scoped Software Factory client tools while blocking MCP servers.
            // On Windows, override built-in `powershell` (which uses portable-pty/ConPTY and flashes visible console windows)
            // with our headless `windowsHide: true` PowerShell runner backed by the same permission guard.
            const sessionConfig: LocalSdkSessionConfig = {
              model: input.model,
              ...(input.reasoningEffort !== null && { reasoningEffort: input.reasoningEffort }),
              workingDirectory: input.workspacePath,
              onPermissionRequest: permissionGuard,
              customAgentsLocalOnly: true,
              mcpServers: {},
              ...buildPhaseSessionAgentConfig(phaseAgent),
              availableTools,
              ...(windowsHeadlessShell && {
                excludedTools: [...WINDOWS_EXCLUDED_SHELL_TOOLS],
              }),
              tools: allTools,
            };

            const session = await raceWithSignal(client.createSession(sessionConfig), attemptController.signal);
            entry.session = session;
            if (session.sessionId) {
              const safeSessionAttrs = sanitizeAttributes({ 'session.id': session.sessionId });
              if (typeof safeSessionAttrs['session.id'] === 'string') {
                sessionSpan?.setAttribute('session.id', safeSessionAttrs['session.id']);
              }
            }

            store.updateSession(input.sessionRowId, {
              sessionId: session.sessionId,
              observedAt: now(),
            });

            recordConsoleEvent(
              'status',
              `Loaded agent ${phaseAgent.agentName} (${phaseAgent.packageName})`,
              {
                detail: `skills: ${phaseAgent.skills.join(', ')} · scripts: ${agentScriptNames.join(', ')}`,
                extra: {
                  agentName: phaseAgent.agentName,
                  agentPackage: phaseAgent.packageName,
                  agentSkills: [...phaseAgent.skills],
                  agentScripts: agentScriptNames,
                },
              },
            );

            let lastActivityKey: string | null = null;
            let turnStartedRecorded = false;
            let turnEndedRecorded = false;

            unsubscribe = session.on((event) => {
              try {
                resetStallTimer();

                const data = event.data ?? {};
                const toolName = typeof data.toolName === 'string' ? data.toolName : null;
                const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : null;

                let guardRejectedForEvent = false;
                if (event.type === 'tool.execution_complete' && data.success !== true) {
                  const errInfo = extractToolErrorInfo(data.error);
                  guardRejectedForEvent =
                    (toolCallId !== null && guardRejectedToolCallIds.has(toolCallId)) ||
                    errInfo.code === 'denied';
                }

                if (normalizer) {
                  const eventForNormalizer =
                    guardRejectedForEvent && data['guardRejected'] === undefined
                      ? { ...event, data: { ...data, guardRejected: true } }
                      : event;
                  safeRecordActivityMany(normalizer.ingest(eventForNormalizer));
                  scheduleShellFlush();
                }

                if (isDeltaEvent(event.type)) return;

                let nextActivity: { kind: ActivityKind; label: string } | null = null;
                if (event.type === 'tool.execution_start' && toolName !== null) {
                  totalToolCalls += 1;
                  addSessionEvent('tool.start', { 'session.tool_name': toolName });
                  nextActivity = { kind: 'tool', label: mapToolLabel(toolName) };
                  if (!activityIngest) {
                    recordConsoleEvent('tool_start', `Tool ${toolName} started`, {
                      toolName,
                      toolCallId,
                      detail: extractToolStartDetail(data),
                    });
                  }
                } else if (event.type === 'tool.execution_complete') {
                  const succeeded = data.success === true;
                  const errInfo = extractToolErrorInfo(data.error);
                  const label = toolName ?? 'tool';
                  addSessionEvent('tool.complete', {
                    'session.tool_name': label,
                    'session.tool_success': succeeded,
                  });
                  recordLocalToolCall(label, succeeded);
                  const guardRejected = guardRejectedForEvent;
                  if (succeeded) {
                    consecutiveToolFailures = 0;
                    if (!activityIngest) {
                      const resultText = stringifyCompact(data.result);
                      recordConsoleEvent('tool_result', `Tool ${label} succeeded`, {
                        toolName,
                        toolCallId,
                        detail: resultText || null,
                        extra: { success: true },
                      });
                    }
                  } else {
                    if (!activityIngest) {
                      recordConsoleEvent(
                        'tool_result',
                        guardRejected ? `Tool ${label} blocked by guard` : `Tool ${label} failed`,
                        {
                          toolName,
                          toolCallId,
                          detail: errInfo.message || null,
                          extra: { success: false, guardRejected },
                        },
                      );
                    }
                    if (!guardRejected) {
                      totalFailedTools += 1;
                      consecutiveToolFailures += 1;
                      const isNativeOrchestratorError = NATIVE_PERMISSION_ORCHESTRATOR_ERROR.test(
                        errInfo.message,
                      );
                      if (
                        (isNativeOrchestratorError || consecutiveToolFailures >= maxToolFailures) &&
                        !circuitBreak
                      ) {
                        circuitBreak = {
                          category: 'tool_error',
                          code: isNativeOrchestratorError
                            ? 'LOCAL_PERMISSION_ORCHESTRATOR_ERROR'
                            : 'LOCAL_TOOL_ERROR_LOOP',
                          note: isNativeOrchestratorError
                            ? 'Local Copilot session hit a native tool permission orchestrator error.'
                            : 'Local Copilot session exceeded consecutive tool failures.',
                          detail: errInfo.message
                            ? safeRedact(errInfo.message, MAX_DETAIL_CHARS)
                            : null,
                        };
                        addSessionEvent('circuit_break', {
                          'session.failure_category': circuitBreak.category,
                          'error.code': circuitBreak.code,
                        });
                        recordCircuitBreak(circuitBreak.category, circuitBreak.code);
                        attemptController.abort(new Error(circuitBreak.note));
                      }
                    }
                  }
                } else if (event.type === 'session.error') {
                  if (!activityIngest) {
                    const errInfo = extractToolErrorInfo(data.error ?? data);
                    const errText =
                      errInfo.message ||
                      stringifyCompact(data['message'] ?? data) ||
                      'Copilot SDK session reported an error.';
                    recordConsoleEvent('error', errText, {
                      detail: errText,
                      extra: { ...(errInfo.code ? { errorCode: errInfo.code } : {}) },
                    });
                  }
                } else if (isRootEvent(event)) {
                  if (event.type === 'assistant.turn_start' && !turnStartedRecorded) {
                    turnStartedRecorded = true;
                    nextActivity = { kind: 'turn_started', label: 'Turn started' };
                  } else if (event.type === 'assistant.message') {
                    const content = typeof data.content === 'string' ? data.content.trim() : '';
                    if (content.length > 0) {
                      lastOutputExcerpt = safeRedact(content, MAX_EXCERPT_CHARS);
                      if (!activityIngest) {
                        recordConsoleEvent('assistant_message', content, {
                          detail: content,
                        });
                      }
                    }
                    if (!turnEndedRecorded && isConcludingAssistantMessage(event)) {
                      turnEndedRecorded = true;
                      nextActivity = { kind: 'turn_ended', label: 'Turn ended' };
                    }
                  }
                }

                const activityKey = nextActivity ? `${nextActivity.kind}:${nextActivity.label}` : null;
                const shouldRecordActivity = activityKey !== null && activityKey !== lastActivityKey;
                const at = now();
                const shouldHeartbeat =
                  shouldRecordActivity || at - lastHeartbeatAt >= HEARTBEAT_THROTTLE_MS;
                if (!shouldHeartbeat) return;

                lastHeartbeatAt = at;
                if (shouldRecordActivity && activityKey !== null) {
                  lastActivityKey = activityKey;
                }
                store.atomic(() => {
                  store.updateLocalTurn(input.sessionRowId, {
                    heartbeatAt: at,
                    toolCallCount: totalToolCalls,
                    failedToolCount: totalFailedTools,
                    ...(lastOutputExcerpt !== null && { lastOutputExcerpt }),
                  });
                  store.updateSession(input.sessionRowId, { observedAt: at });
                  if (shouldRecordActivity && nextActivity !== null) {
                    store.addActivity(input.runId, nextActivity.kind, nextActivity.label, input.pieceId);
                  }
                });
              } catch {
                // Never let event observer errors crash the SDK session emitter.
              }
            });

            turnStarted = true;
            resetStallTimer();

            await raceWithSignal(
              session.sendAndWait({ prompt: input.prompt }, timeoutLimitMs),
              attemptController.signal,
            );
            clearStallTimer();

            attemptController.signal.throwIfAborted();

            metricsAttempted = true;
            try {
              capturedUsage = toSessionUsage(
                await raceWithSignal(
                  session.rpc.usage.getMetrics(),
                  attemptController.signal,
                  metricsLimitMs,
                ),
              );
            } catch {
              capturedUsage = null;
            }

            attemptController.signal.throwIfAborted();

            const completedAt = now();
            flushNormalizer();
            store.atomic(() => {
              if (!turnEndedRecorded) {
                turnEndedRecorded = true;
                const endKey = 'turn_ended:Turn ended';
                if (lastActivityKey !== endKey) {
                  lastActivityKey = endKey;
                  store.addActivity(input.runId, 'turn_ended', 'Turn ended', input.pieceId);
                }
              }
              const history = appendStatusHistory(input.sessionRowId, 'completed', completedAt);
              store.updateSession(input.sessionRowId, {
                providerState: 'completed',
                observedAt: completedAt,
                turnEndedAt: completedAt,
                ...(capturedUsage !== null && { usageSource: 'sdk', usage: capturedUsage }),
              });
              if (capturedUsage !== null) {
                recordSdkUsage(
                  input.sessionRowId,
                  input.runId,
                  session.sessionId,
                  capturedUsage,
                  completedAt,
                );
              }
              store.updateLocalTurn(input.sessionRowId, {
                status: 'completed',
                endedAt: completedAt,
                heartbeatAt: completedAt,
                toolCallCount: totalToolCalls,
                failedToolCount: totalFailedTools,
                retryCount,
                lastOutputExcerpt,
                statusHistory: history,
              });
            });
            if (capturedUsage !== null) {
              addSessionEvent('usage.captured', { 'session.attempt': attemptNumber });
              recordConsoleEvent('usage', 'Recorded SDK usage metrics.', {
                extra: {
                  aiCredits: capturedUsage.aiCredits,
                  premiumRequests: capturedUsage.premiumRequests,
                },
                at: completedAt,
              });
            }
            recordConsoleEvent('status', 'Session completed.', { at: completedAt });
            emitLog({
              event: 'local_session.completed',
              runId: input.runId,
              sessionRowId: input.sessionRowId,
              passKind: input.passKind,
              attempt: attemptNumber,
              retryCount,
              toolCallCount: totalToolCalls,
              failedToolCount: totalFailedTools,
              durationMs: Math.max(0, completedAt - turnStartedAt),
            });
            break;
          } catch (error) {
            clearStallTimer();
            flushNormalizer();
            const isTransportFailure = isTransientTransportError(error);
            const isTimedOut =
              !entry.aborted &&
              questionEscalation === null &&
              (entry.timedOut || (!stalled && !isTransportFailure && isTimeoutError(error)));
            const shouldAbortSession =
              entry.aborted ||
              isTimedOut ||
              stalled ||
              circuitBreak !== null ||
              questionEscalation !== null;
            if (shouldAbortSession && entry.session) {
              await boundedIgnore(() => entry.session!.abort(), CLEANUP_TIMEOUT_MS);
            }

            const usage =
              capturedUsage ??
              (!metricsAttempted && entry.session && entry.session.sessionId.length > 0
                ? await readBestEffortUsage(entry.session, metricsLimitMs)
                : null);

            if (entry.aborted) {
              recordAborted(now(), usage, 'Session aborted.', attemptNumber);
              break;
            }

            const classified = classifyAttemptFailure(error, {
              timedOut: isTimedOut,
              stalled,
              turnStarted,
              circuitBreak,
              questionEscalation,
              knownSecrets,
            });

            const canRetryMidTurn = !turnStarted || typeof input.prepareRetry === 'function';
            const shouldRetry =
              classified.retryable &&
              retryCount < maxRetries &&
              canRetryMidTurn &&
              !outerController.signal.aborted;

            if (shouldRetry) {
              // Persist failed attempt's SDK usage before teardown clears entry.session and the next attempt replaces sessionId.
              if (usage !== null && entry.session && entry.session.sessionId.length > 0) {
                const usageAt = now();
                const failedSessionId = entry.session.sessionId;
                store.atomic(() => {
                  store.updateSession(input.sessionRowId, {
                    observedAt: usageAt,
                    usageSource: 'sdk',
                    usage,
                  });
                  recordSdkUsage(input.sessionRowId, input.runId, failedSessionId, usage, usageAt);
                });
                addSessionEvent('usage.captured', { 'session.attempt': attemptNumber });
                recordConsoleEvent('usage', 'Recorded SDK usage metrics from failed attempt.', {
                  extra: {
                    aiCredits: usage.aiCredits,
                    premiumRequests: usage.premiumRequests,
                  },
                  at: usageAt,
                });
              }

              const clientStopped = await teardownAttempt(true);
              if (!clientStopped) {
                recordTerminalFailure(
                  {
                    category: 'process_exit',
                    code: 'LOCAL_CLEANUP_FAILED',
                    note: 'Local Copilot child process could not be terminated cleanly before retry.',
                    detail: classified.detail,
                    retryable: false,
                    exitCode: classified.exitCode,
                    exitSignal: classified.exitSignal,
                  },
                  now(),
                  null,
                  attemptNumber,
                );
                break;
              }

              const backoffIndex = Math.min(retryCount, Math.max(0, retryBackoffMs.length - 1));
              const delayMs = retryBackoffMs[backoffIndex] ?? 0;
              retryCount += 1;

              const retryAt = now();
              store.atomic(() => {
                const history = appendStatusHistory(
                  input.sessionRowId,
                  'retrying',
                  retryAt,
                  `${classified.category} (attempt ${retryCount + 1})`,
                );
                store.updateLocalTurn(input.sessionRowId, {
                  retryCount,
                  heartbeatAt: retryAt,
                  toolCallCount: totalToolCalls,
                  failedToolCount: totalFailedTools,
                  lastOutputExcerpt,
                  statusHistory: history,
                });
              });
              addSessionEvent('retry.scheduled', {
                'session.retry_count': retryCount,
                'session.failure_category': classified.category,
                'error.code': classified.code,
                duration_ms: delayMs,
              });
              recordLocalRetry(classified.category);
              recordConsoleEvent(
                'retry',
                `Retrying after ${classified.category} (retry ${retryCount} of ${maxRetries}).`,
                { detail: classified.detail, at: retryAt },
              );
              emitLog({
                event: 'local_session.retrying',
                runId: input.runId,
                sessionRowId: input.sessionRowId,
                passKind: input.passKind,
                failureCategory: classified.category,
                errorCode: classified.code,
                retryCount,
                delayMs,
              });

              try {
                await waitBackoff(delayMs, outerController.signal);
                if (turnStarted && input.prepareRetry) {
                  const prepPromise = input.prepareRetry(outerController.signal);
                  try {
                    await raceWithSignal(prepPromise, outerController.signal);
                  } finally {
                    // Wait for prepareRetry settlement before releasing the live handle so stopLocal() never deletes
                    // the workspace while git reset/clean is still running.
                    await prepPromise.catch(() => undefined);
                  }
                }
              } catch (retryError) {
                const endedAt = now();
                if (entry.aborted) {
                  recordAborted(endedAt, null, 'Session aborted during retry backoff.', attemptNumber);
                  break;
                }
                const prepFailure = classifyAttemptFailure(retryError, {
                  timedOut: entry.timedOut,
                  stalled: false,
                  turnStarted: false,
                  circuitBreak: null,
                  questionEscalation: null,
                  knownSecrets,
                });
                recordTerminalFailure(prepFailure, endedAt, null, attemptNumber);
                break;
              }
              continue;
            }

            recordTerminalFailure(classified, now(), usage, attemptNumber);
            break;
          } finally {
            clearStallTimer();
            flushNormalizer();
            outerAbortLink[Symbol.dispose]();
            await teardownAttempt();
          }
        }
      } finally {
        clearTimeout(timeoutTimer);
        running.delete(input.sessionRowId);
        runningByRun.delete(input.runId);
        pump();
        syncSessionObserver();
        store.schedule(input.runId, now());
        recordSessionFinished(role, entry.aborted ? 'cancelled' : failed ? 'failure' : 'success', 'factory_managed');
      }
      return failed;
    }, (failed) => failed).then(() => undefined);
    });
  }

  function pump(): void {
    while (running.size < currentConcurrencyLimit()) {
      const nextIndex = queue.findIndex((item) => !runningByRun.has(item.input.runId));
      if (nextIndex < 0) break;
      const [next] = queue.splice(nextIndex, 1);
      queuedIds.delete(next!.input.sessionRowId);
      startTurn(next!.input, next!.parentContext);
    }
    syncSessionObserver();
  }

  function enqueue(input: LocalTurnLaunch): void {
    if (isLive(input.sessionRowId)) return;
    const parentContext = context.active();
    const phaseAgent = input.agent ?? resolvePhaseAgent(input.passKind);
    const agentScriptNames = phaseAgent.scripts.map((script) => script.name);
    store.atomic(() => {
      store.updateSession(input.sessionRowId, {
        providerState: 'queued',
        observedAt: now(),
      });
      store.updateLocalTurn(input.sessionRowId, {
        agentPackage: phaseAgent.packageName,
        agentName: phaseAgent.agentName,
        agentSkills: [...phaseAgent.skills],
        agentScripts: agentScriptNames,
      });
    });
    queue.push({ input: { ...input, agent: phaseAgent }, parentContext });
    queuedIds.add(input.sessionRowId);
    syncSessionObserver();
    pump();
  }

  async function abortForRun(runId: string): Promise<void> {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i]!.input.runId !== runId) continue;
      const [removed] = queue.splice(i, 1);
      queuedIds.delete(removed!.input.sessionRowId);
      markQueuedAborted(removed!.input);
    }
    syncSessionObserver();

    const activeId = runningByRun.get(runId);
    const entry = activeId ? running.get(activeId) : undefined;
    if (!entry) return;
    entry.aborted = true;
    entry.controller.abort(new DOMException('Local Copilot session aborted.', 'AbortError'));
    await entry.done;
    syncSessionObserver();
  }

  async function abortAll(): Promise<void> {
    const removed = queue.splice(0, queue.length);
    queuedIds.clear();
    for (const item of removed) {
      markQueuedAborted(item.input);
    }

    const entries = [...running.values()];
    for (const entry of entries) {
      entry.aborted = true;
      entry.controller.abort(new DOMException('Local Copilot session aborted.', 'AbortError'));
    }
    await Promise.allSettled(entries.map((entry) => entry.done));
    syncSessionObserver();
  }

  function recoverInterrupted(): number {
    return store.atomic(() => {
      const at = now();
      let count = 0;
      for (const turn of store.activeLocalTurns()) {
        if (store.run(turn.runId)?.workMode !== 'factory_managed') continue;
        if (isLive(turn.sessionRowId)) continue;
        const history = appendStatusHistory(
          turn.sessionRowId,
          'failed',
          at,
          'LOCAL_SESSION_INTERRUPTED',
        );
        store.updateLocalTurn(turn.sessionRowId, {
          status: 'failed',
          failureCategory: 'interrupted',
          errorCode: 'LOCAL_SESSION_INTERRUPTED',
          errorNote: 'Local session was interrupted by a server restart.',
          endedAt: at,
          heartbeatAt: at,
          statusHistory: history,
        });
        store.updateSession(turn.sessionRowId, {
          active: false,
          providerState: 'failed',
          observedAt: at,
          turnEndedAt: at,
        });
        if (activityIngest) {
          const sessRow = store.sessions(turn.runId).find((s) => s.id === turn.sessionRowId);
          safeRecordActivity({
            runId: turn.runId,
            pieceId: sessRow?.pieceId ?? null,
            sessionRowId: turn.sessionRowId,
            runtimeSource: 'factory_managed',
            eventId: `supervisor:interrupted:${turn.sessionRowId}`,
            sourceVersion: `supervisor:interrupted:${turn.sessionRowId}`,
            sdkType: 'supervisor.error',
            category: 'error',
            level: 1,
            status: 'failed',
            title: 'Local session was interrupted by a server restart.',
            payload: {
              failureCategory: 'interrupted',
              errorCode: 'LOCAL_SESSION_INTERRUPTED',
              summary: 'Local session was interrupted by a server restart.',
            },
            occurredAt: at,
          });
        } else {
          store.appendLocalSessionEvent({
            runId: turn.runId,
            sessionRowId: turn.sessionRowId,
            kind: 'error',
            payload: {
              failureCategory: 'interrupted',
              errorCode: 'LOCAL_SESSION_INTERRUPTED',
              summary: 'Local session was interrupted by a server restart.',
            },
            occurredAt: at,
          });
        }
        count += 1;
      }
      return count;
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
