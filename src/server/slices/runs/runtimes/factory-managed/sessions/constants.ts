import type { LocalSessionEventKind } from '../../../types.js';
import { MAX_CONSOLE_INLINE_CHARS } from '../../../../../core/security/activity-redact.js';

/** Default maximum concurrent factory-managed local Copilot SDK sessions (`2`). */
export const DEFAULT_MAX_CONCURRENT_LOCAL_SESSIONS = 2;
/** Backward-compatible camelCase alias for {@link DEFAULT_MAX_CONCURRENT_LOCAL_SESSIONS}. */
export const defaultMaxConcurrentLocalSessions = DEFAULT_MAX_CONCURRENT_LOCAL_SESSIONS;

/** Default overall wall-clock timeout (`30` minutes) for a single local session turn. */
export const DEFAULT_LOCAL_TURN_TIMEOUT_MS = 1_800_000;
/** Backward-compatible camelCase alias for {@link DEFAULT_LOCAL_TURN_TIMEOUT_MS}. */
export const defaultLocalTurnTimeoutMs = DEFAULT_LOCAL_TURN_TIMEOUT_MS;

/** Default inactivity stall timeout (`5` minutes) for a running local session turn. */
export const DEFAULT_LOCAL_STALL_TIMEOUT_MS = 300_000;
/** Backward-compatible camelCase alias for {@link DEFAULT_LOCAL_STALL_TIMEOUT_MS}. */
export const defaultLocalStallTimeoutMs = DEFAULT_LOCAL_STALL_TIMEOUT_MS;

/** Default maximum transient startup/transport retries per local session turn (`2`). */
export const DEFAULT_MAX_TRANSIENT_RETRIES = 2;
/** Backward-compatible camelCase alias for {@link DEFAULT_MAX_TRANSIENT_RETRIES}. */
export const defaultMaxTransientRetries = DEFAULT_MAX_TRANSIENT_RETRIES;

/** Default exponential backoff delays (`[5_000, 15_000]` ms) between transient retries. */
export const DEFAULT_RETRY_BACKOFF_MS: readonly number[] = [5_000, 15_000];
/** Backward-compatible camelCase alias for {@link DEFAULT_RETRY_BACKOFF_MS}. */
export const defaultRetryBackoffMs = DEFAULT_RETRY_BACKOFF_MS;

/** Default consecutive tool-failure circuit-breaker threshold (`5`). */
export const DEFAULT_MAX_CONSECUTIVE_TOOL_FAILURES = 5;
/** Backward-compatible camelCase alias for {@link DEFAULT_MAX_CONSECUTIVE_TOOL_FAILURES}. */
export const defaultMaxConsecutiveToolFailures = DEFAULT_MAX_CONSECUTIVE_TOOL_FAILURES;

/** Default consecutive permission-denial circuit-breaker threshold (`5`). */
export const DEFAULT_MAX_CONSECUTIVE_PERMISSION_DENIALS = 5;
/** Backward-compatible camelCase alias for {@link DEFAULT_MAX_CONSECUTIVE_PERMISSION_DENIALS}. */
export const defaultMaxConsecutivePermissionDenials = DEFAULT_MAX_CONSECUTIVE_PERMISSION_DENIALS;

/** Default legacy console-event cap per local turn (`500`). */
export const DEFAULT_MAX_EVENTS_PER_TURN = 500;
/** Backward-compatible camelCase alias for {@link DEFAULT_MAX_EVENTS_PER_TURN}. */
export const defaultMaxEventsPerTurn = DEFAULT_MAX_EVENTS_PER_TURN;

/** Bounded teardown timeout (`5` seconds) when disconnecting or force-stopping an SDK client. */
export const CLEANUP_TIMEOUT_MS = 5_000;

/** Bounded RPC timeout (`5` seconds) when reading post-turn Copilot SDK usage metrics. */
export const METRICS_TIMEOUT_MS = 5_000;

/** Minimum interval (`5` seconds) between non-milestone SQLite heartbeat writes. */
export const HEARTBEAT_THROTTLE_MS = 5_000;

/** Nano-AIU units per single Copilot AI credit (`1e9`). */
export const NANO_UNITS_PER_CREDIT = 1e9;

/** Maximum character length for console event `summary` strings (`240`). */
export const MAX_SUMMARY_CHARS = 240;

/** Maximum character length for console event `detail` strings. */
export const MAX_DETAIL_CHARS = MAX_CONSOLE_INLINE_CHARS;

/** Maximum character length for `errorNote` strings (`2,000`). */
export const MAX_ERROR_NOTE_CHARS = 2_000;

/** Maximum character length for `promptSummary` and `lastOutputExcerpt` (`512`). */
export const MAX_EXCERPT_CHARS = 512;

/** Allowlisted host environment variable keys inherited by stripped local SDK child processes. */
export const ALLOWED_CHILD_ENV_KEYS = [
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

/** Fallback Windows `PATHEXT` value ensuring PowerShell resolves native console executables headlessly. */
export const DEFAULT_WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';

/** Pattern matching native Copilot SDK permission-orchestrator internal errors. */
export const NATIVE_PERMISSION_ORCHESTRATOR_ERROR =
  /permission orchestrator internal error|native tool permission flow failed/i;

/** Pattern matching unavailable or unsupported Copilot model errors. */
export const MODEL_UNAVAILABLE_ERROR =
  /model\s+["']?[^"'\n]+["']?\s+is\s+not\s+available|model_not_found|unsupported model/i;

/** Pattern matching HTTP 401/403 or expired-credential authentication errors. */
export const AUTH_ERROR =
  /\b401\b|\b403\b|unauthorized|forbidden|bad credentials|token.*expired|reauth/i;

/** Node/POSIX error codes treated as transient transport failures. */
export const TRANSIENT_TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
]);

/** Pattern matching transient socket/network errors eligible for bounded retry. */
export const TRANSIENT_TRANSPORT_ERROR =
  /\b(?:econnreset|etimedout|epipe|eai_again|enotfound|econnrefused)\b|socket hang up|connection refused|temporarily unavailable/i;

/** Pattern matching transient child-process `spawn` startup failures. */
export const TRANSIENT_STARTUP_ERROR = /\bspawn\b/i;

/** Pattern matching unexpected child-process exits or fatal signals. */
export const PROCESS_EXIT_ERROR =
  /exited unexpectedly|process exited|child process exited|sigkill|sigterm|sigsegv/i;

/** Console event kinds exempt from per-turn non-lifecycle truncation caps. */
export const BOUNDED_LIFECYCLE_EVENT_KINDS = new Set<LocalSessionEventKind>([
  'status',
  'retry',
  'usage',
  'error',
]);

/** Tool-name regex patterns mapped to compact legacy run-activity labels. */
export const TOOL_LABELS: readonly (readonly [RegExp, string])[] = [
  [/^(?:apply_patch|create|edit)$/, 'Edited files'],
  [/^(?:(?:list|read|stop|write)_)?(?:bash|powershell)$/, 'Ran a command'],
  [/^(?:glob|grep|rg)$|search/, 'Searched'],
];

/** Maximum serialized `JSON.stringify(payload).length` (`16,000`) for `run_local_session_events`. */
export const MAX_PAYLOAD_JSON_CHARS = 16_000;

/** Suffix appended when shrinking oversized console payload fields. */
export const PAYLOAD_TRUNCATION_SUFFIX = '\n… [truncated]';

/** Reserved envelope keys preserved on `run_local_session_events` payloads during truncation. */
export const RESERVED_CONSOLE_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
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

/** Prototype-pollution keys stripped from untrusted console `extra` metadata. */
export const UNSAFE_CONSOLE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
