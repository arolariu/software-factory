import { SpanKind } from '@opentelemetry/api';
import type { SafeErrorInfo } from '../../shared/api/telemetry-schemas.js';

const REDACTED = '[REDACTED]';
const MAX_STRING_LENGTH = 160;
const MAX_ERROR_FRAMES = 6;
const MAX_CAUSE_DEPTH = 5;

const HARD_BLOCKED_KEY_SUBSTRINGS = [
  'token',
  'secret',
  'password',
  'passwd',
  'cookie',
  'authorization',
  'auth_header',
  'apikey',
  'api_key',
  'credential',
  'private_key',
  'prompt',
  'transcript',
  'body',
  'content',
  'message_text',
  'diff',
  'patch',
  'stdout',
  'stderr',
  'sql_params',
  'query_string',
  'url.query',
  'url.full',
  'http.url',
  'http.target',
  'user_input',
  'issue_body',
  'pr_body',
  'custom_instructions',
] as const;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]{10,}/,
  /github_pat_[A-Za-z0-9_]{10,}/,
  /\bBearer\s+\S+/i,
  /\bBasic\s+[A-Za-z0-9+/=]+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]*\?/,
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s@]+:[^/\s@]*@/,
];

const CORRELATION_ID_KEYS = new Set([
  'run.id',
  'session.id',
  'session.row_id',
  'piece.id',
  'job.id',
  'execution.id',
  'runner.id',
  'pairing.id',
  'flow.id',
  'connection.id',
  'operation.id',
  'draft.id',
  'attachment.key',
  'agent.id',
  'skill.id',
  'plugin.id',
  'mcp.id',
  'request.id',
]);

// High/unbounded-cardinality keys allowed on spans and logs but never emitted as metric labels.
const NON_METRIC_KEYS = new Set([
  'byoc.restart_attempt',
  'activity.sdk_type',
]);

const ALLOWED_ATTRIBUTE_KEYS = new Set([
  // Correlation IDs (traces & logs only)
  ...CORRELATION_ID_KEYS,
  // HTTP
  'http.request.method',
  'http.route',
  'http.response.status_code',
  'http.response.status_class',
  'server.address',
  'http.aborted',
  // Database
  'db.system',
  'db.instance',
  'db.operation',
  'db.table',
  'db.rows_changed',
  'db.slow',
  // Git
  'git.subcommand',
  'git.exit_code',
  'git.timed_out',
  // Domain (Runs / Sessions / Jobs / BYOC / Capabilities / Identity / Sync)
  'run.mode',
  'run.phase',
  'run.state',
  'run.pass_kind',
  'effect.kind',
  'effect.state',
  'session.role',
  'session.outcome',
  'session.attempt',
  'session.retry_count',
  'session.failure_category',
  'session.tool_name',
  'session.tool_success',
  'session.permission_kind',
  'session.permission_decision',
  'session.model',
  'job.runtime',
  'job.outcome',
  'job.trigger',
  'conflict.outcome',
  'conflict.trigger',
  'provider.name',
  'provider.operation',
  'provider.rate_limited',
  'provider.retry_after_s',
  'byoc.event',
  'byoc.state',
  'byoc.restart_attempt',
  'mcp.outcome',
  'capability.kind',
  'capability.action',
  'auth.provider',
  'auth.flow_state',
  'sse.state',
  'sse.replayed_count',
  'activity.category',
  'activity.level',
  'activity.runtime_source',
  'activity.tier',
  'activity.sdk_type',
  'operation.name',
  'operation.outcome',
  'reason.code',
  'error.code',
  'error.type',
  'error.category',
  'count',
  'duration_ms',
  'cache',
  // Frontend UI
  'ui.route',
  'ui.route.from',
  'ui.route.to',
  'ui.nav.trigger',
  'ui.action',
  'ui.component',
  'ui.scope_kind',
  'ui.visibility',
  'ui.sse.state',
  'ui.sse.reconnects',
  'ui.load.phase',
  'ui.load.dns_ms',
  'ui.load.connect_ms',
  'ui.load.ttfb_ms',
  'ui.load.dom_interactive_ms',
  'ui.load.total_ms',
  // Legacy logger.ts safe field names preserved for backward compatibility
  'code',
  'reasonCode',
  'statusCode',
  'durationMs',
  'selected',
  'captured',
  'unavailable',
  'failed',
  'timedOut',
  'characters',
  'outcome',
  'category',
  'phase',
  'attempts',
]);

const ALLOWED_HTTP_METHODS = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT']);
const ROUTE_ATTRIBUTE_KEYS = new Set(['http.route', 'ui.route', 'ui.route.from', 'ui.route.to']);
const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'add', 'branch', 'cat-file', 'checkout', 'cherry-pick', 'clean', 'clone', 'commit', 'config',
  'diff', 'fetch', 'for-each-ref', 'fsck', 'gc', 'hash-object', 'init', 'log', 'ls-remote',
  'merge', 'merge-base', 'merge-tree', 'mv', 'other', 'probe', 'pull', 'push', 'rebase', 'remote',
  'reset', 'rev-list', 'rev-parse', 'rm', 'show', 'stash', 'status', 'symbolic-ref', 'tag',
  'update-ref', 'version', 'worktree',
]);

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const DB_TABLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SERVER_ADDRESS_PATTERN = /^[A-Za-z0-9.-]{1,128}(?::\d{1,5})?$/;
const SAFE_ERROR_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const SAFE_ERROR_CODE_PATTERN = /^[A-Z0-9_:-]{1,64}$/;
const HTTP_ROUTE_SPAN_PATTERN = /^(?:DELETE|GET|HEAD|OPTIONS|PATCH|POST|PUT) (?:\/[A-Za-z0-9_.:/-]{0,140}|unmatched)$/;
const STRUCTURED_SPAN_PATTERN = /^(?:server|db|sqlite|git|provider|artifact_branch|run|effect|merge|job|byoc|capability|mcp|auth|vault|copilot|work_item|repo|metadata|attachment|desktop|sse|console_bus|http|ui|application)(?:\.[a-z0-9_-]+)+$/;

function isHardBlockedKey(key: string): boolean {
  const lower = key.toLowerCase();
  const normalized = lower.replaceAll('-', '_');
  return HARD_BLOCKED_KEY_SUBSTRINGS.some((blocked) => lower.includes(blocked) || normalized.includes(blocked));
}

export function matchesSecretPattern(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

const RESOURCE_ATTR_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;
const CONNECTION_STRING_PATTERN = /(?:^|;)\s*(?:password|pwd|accountkey|sharedaccesskey|sharedaccesssignature|secret|token)\s*=\s*[^;\s]+/i;
const MAX_RESOURCE_ATTR_VALUE_LENGTH = 120;
const MAX_RESOURCE_ATTRS = 64;

export function sanitizeServiceName(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned || CONNECTION_STRING_PATTERN.test(cleaned) || /[?#]/.test(cleaned)) {
    return 'software-factory';
  }
  const redacted = redactString(cleaned).slice(0, MAX_RESOURCE_ATTR_VALUE_LENGTH);
  return redacted.length > 0 && redacted !== REDACTED ? redacted : 'software-factory';
}

export function sanitizeDeploymentEnvironment(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned || CONNECTION_STRING_PATTERN.test(cleaned) || /[?#]/.test(cleaned)) {
    return 'development';
  }
  const redacted = redactString(cleaned).slice(0, 64);
  return redacted.length > 0 && redacted !== REDACTED ? redacted : 'development';
}

export function sanitizeResourceAttributes(raw: Readonly<Record<string, string>>): Record<string, string> {
  const safe: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_RESOURCE_ATTRS) break;
    if (!RESOURCE_ATTR_KEY_PATTERN.test(key)) continue;
    if (key === 'deployment.environment' || key === 'deployment.environment.name'
      || key === 'service.name' || key === 'service.version') {
      continue;
    }
    if (isHardBlockedKey(key)) continue;
    if (typeof value !== 'string') continue;
    const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (!cleaned || CONNECTION_STRING_PATTERN.test(cleaned) || /[?#]/.test(cleaned)) continue;
    const redacted = redactString(cleaned);
    if (redacted === REDACTED || redacted.length === 0) continue;
    safe[key] = redacted.slice(0, MAX_RESOURCE_ATTR_VALUE_LENGTH);
    count += 1;
  }
  return safe;
}

export function redactString(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (matchesSecretPattern(value) || matchesSecretPattern(cleaned)) return REDACTED;
  return cleaned.length > MAX_STRING_LENGTH ? cleaned.slice(0, MAX_STRING_LENGTH) : cleaned;
}

function isCorrelationIdKey(key: string): boolean {
  return CORRELATION_ID_KEYS.has(key) || key.endsWith('.id') || key.endsWith('.key');
}

function sanitizeStringValue(key: string, raw: string): string | undefined {
  const redacted = redactString(raw);
  if (redacted === REDACTED) return REDACTED;
  if (redacted.length === 0) return undefined;

  if (ROUTE_ATTRIBUTE_KEYS.has(key) && /[?#]/.test(raw)) {
    return REDACTED;
  }
  if (CORRELATION_ID_KEYS.has(key)) {
    return OPAQUE_ID_PATTERN.test(redacted) ? redacted : undefined;
  }
  if (key === 'http.request.method') {
    const upper = redacted.toUpperCase();
    return ALLOWED_HTTP_METHODS.has(upper) ? upper : 'OTHER';
  }
  if (key === 'db.table') {
    return DB_TABLE_PATTERN.test(redacted) ? redacted : undefined;
  }
  if (key === 'git.subcommand') {
    const lower = redacted.toLowerCase();
    return ALLOWED_GIT_SUBCOMMANDS.has(lower) ? lower : undefined;
  }
  if (key === 'server.address') {
    return SERVER_ADDRESS_PATTERN.test(redacted) ? redacted : undefined;
  }
  return redacted;
}

export function sanitizeAttributes(
  attrs: Record<string, unknown>,
  options?: { forMetric?: boolean },
): Record<string, string | number | boolean> {
  const forMetric = options?.forMetric === true;
  const safe: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(attrs)) {
    if (isHardBlockedKey(key)) continue;
    if (!ALLOWED_ATTRIBUTE_KEYS.has(key)) continue;
    if (forMetric && (isCorrelationIdKey(key) || NON_METRIC_KEYS.has(key))) continue;

    const descriptor = Object.getOwnPropertyDescriptor(attrs, key);
    if (!descriptor || !('value' in descriptor)) continue;
    const value: unknown = descriptor.value;

    if (typeof value === 'string') {
      const sanitized = sanitizeStringValue(key, value);
      if (sanitized !== undefined) safe[key] = sanitized;
    } else if (typeof value === 'boolean') {
      safe[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      safe[key] = value;
    }
  }
  return safe;
}

function fallbackSpanName(kind: SpanKind): string {
  if (kind === SpanKind.SERVER) return 'http.server.request';
  if (kind === SpanKind.CLIENT) return 'http.client.request';
  return 'operation';
}

export function sanitizeSpanName(name: string, kind: SpanKind): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > MAX_STRING_LENGTH) return fallbackSpanName(kind);
  if (/[\u0000-\u001f\u007f?#@]/.test(trimmed)) return fallbackSpanName(kind);
  if (matchesSecretPattern(trimmed)) return fallbackSpanName(kind);
  if (HTTP_ROUTE_SPAN_PATTERN.test(trimmed)) return trimmed;
  if (STRUCTURED_SPAN_PATTERN.test(trimmed)) return trimmed;
  return fallbackSpanName(kind);
}

function ownProperty(target: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor && 'value' in descriptor) return descriptor.value;
  return undefined;
}

function extractSafeCode(error: object, type: string, seen: Set<object>, depth: number): string | undefined {
  if (depth > MAX_CAUSE_DEPTH || seen.has(error)) return undefined;
  seen.add(error);

  const rawCode = ownProperty(error, 'code');
  if (typeof rawCode === 'string' && SAFE_ERROR_CODE_PATTERN.test(rawCode) && !matchesSecretPattern(rawCode)) {
    return rawCode;
  }
  if (typeof rawCode === 'number' && Number.isInteger(rawCode)) {
    return type === 'GitExecError' ? `GIT_EXIT_${rawCode}` : `EXIT_${rawCode}`;
  }

  const rawStatus = ownProperty(error, 'statusCode') ?? ownProperty(error, 'status');
  if (typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599) {
    return `HTTP_${rawStatus}`;
  }

  const cause = ownProperty(error, 'cause');
  if (typeof cause === 'object' && cause !== null) {
    const causeType = extractSafeType(cause);
    return extractSafeCode(cause, causeType, seen, depth + 1);
  }
  return undefined;
}

function extractSafeType(error: object): string {
  const ctorName = typeof error.constructor === 'function' ? error.constructor.name : undefined;
  if (
    typeof ctorName === 'string'
    && ctorName !== 'Object'
    && ctorName !== 'Error'
    && SAFE_ERROR_TYPE_PATTERN.test(ctorName)
    && !matchesSecretPattern(ctorName)
  ) {
    return ctorName;
  }
  const ownName = ownProperty(error, 'name');
  if (typeof ownName === 'string' && SAFE_ERROR_TYPE_PATTERN.test(ownName) && !matchesSecretPattern(ownName)) {
    return ownName;
  }
  return 'Error';
}

function normalizeFrameLocation(rawLocation: string): string | undefined {
  const normalized = rawLocation.replaceAll('\\', '/').trim();
  if (!normalized || normalized.includes('node_modules/')) return undefined;

  const nodeMatch = /\b(node:[A-Za-z0-9_./-]+):(\d+)(?::\d+)?/.exec(normalized);
  if (nodeMatch) return `${nodeMatch[1]}:${nodeMatch[2]}`;

  const assetsMatch = /(?:^|\/)(assets\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?::(\d+))?/.exec(normalized);
  if (assetsMatch) {
    return assetsMatch[3] ? `${assetsMatch[1]}:${assetsMatch[2]}:${assetsMatch[3]}` : `${assetsMatch[1]}:${assetsMatch[2]}`;
  }

  const repoNestedMatch = /(?:^|\/)((?:src|dist)\/(?:server|web|shared)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?/.exec(normalized);
  if (repoNestedMatch) return `${repoNestedMatch[1]}:${repoNestedMatch[2]}`;

  const repoMatch = /(?:^|\/)((?:src|dist)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?/.exec(normalized);
  if (repoMatch) return `${repoMatch[1]}:${repoMatch[2]}`;

  return undefined;
}

function extractSafeFrames(stack: unknown): string[] {
  if (typeof stack !== 'string') return [];
  const frames: string[] = [];
  for (const line of stack.split(/\r?\n/)) {
    if (frames.length >= MAX_ERROR_FRAMES) break;
    const v8Match = /^\s*at\s+(?:.+?\((.+)\)|(.+))$/.exec(line);
    const location = v8Match ? (v8Match[1] ?? v8Match[2]) : undefined;
    if (!location) continue;
    const frame = normalizeFrameLocation(location);
    if (frame && frame.length <= 200 && !matchesSecretPattern(frame)) {
      frames.push(frame);
    }
  }
  return frames;
}

function readErrorStack(error: object): unknown {
  if (error instanceof Error) {
    try {
      return error.stack;
    } catch {
      return undefined;
    }
  }
  return ownProperty(error, 'stack');
}

export function normalizeError(error: unknown, fallbackCode = 'INTERNAL_ERROR'): SafeErrorInfo {
  const safeFallback = SAFE_ERROR_CODE_PATTERN.test(fallbackCode) && !matchesSecretPattern(fallbackCode)
    ? fallbackCode
    : 'INTERNAL_ERROR';

  if (typeof error === 'string') {
    const code = SAFE_ERROR_CODE_PATTERN.test(error) && !matchesSecretPattern(error) ? error : safeFallback;
    return { type: 'Error', code };
  }

  if (typeof error === 'object' && error !== null) {
    const type = extractSafeType(error);
    const code = extractSafeCode(error, type, new Set<object>(), 0) ?? safeFallback;
    const frames = extractSafeFrames(readErrorStack(error));
    return frames.length > 0 ? { type, code, frames } : { type, code };
  }

  return { type: 'Error', code: safeFallback };
}
