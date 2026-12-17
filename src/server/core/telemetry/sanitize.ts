import { SpanKind } from '@opentelemetry/api';
import type { SafeErrorInfo } from '../../../shared/core/telemetry-schemas.js';
import {
  ALLOWED_ATTRIBUTE_KEYS,
  ALLOWED_GIT_SUBCOMMANDS,
  ALLOWED_HTTP_METHODS,
  CONNECTION_STRING_SECRET_PATTERN,
  CORRELATION_ID_KEYS,
  DB_TABLE_IDENTIFIER_PATTERN,
  DEFAULT_DEPLOYMENT_ENVIRONMENT,
  DEFAULT_SAFE_ERROR_CODE,
  DEFAULT_TELEMETRY_SERVICE_NAME,
  HARD_BLOCKED_KEY_SUBSTRINGS,
  HTTP_ROUTE_SPAN_PATTERN,
  MAX_DEPLOYMENT_ENV_LENGTH,
  MAX_ERROR_CAUSE_DEPTH,
  MAX_RESOURCE_ATTR_VALUE_LENGTH,
  MAX_RESOURCE_ATTRS,
  MAX_TELEMETRY_ERROR_FRAME_LENGTH,
  MAX_TELEMETRY_ERROR_FRAMES,
  MAX_TELEMETRY_STRING_LENGTH,
  NON_METRIC_KEYS,
  RESOURCE_ATTR_KEY_PATTERN,
  ROUTE_ATTRIBUTE_KEYS,
  SAFE_ERROR_CODE_REGEX,
  SAFE_ERROR_TYPE_REGEX,
  SECRET_VALUE_PATTERNS,
  SERVER_ADDRESS_PATTERN,
  STRUCTURED_SPAN_PATTERN,
  TELEMETRY_OPAQUE_ID_PATTERN,
  TELEMETRY_REDACTED_VALUE,
} from './constants.js';

function isHardBlockedKey(key: string): boolean {
  const lower = key.toLowerCase();
  const normalized = lower.replaceAll('-', '_');
  return HARD_BLOCKED_KEY_SUBSTRINGS.some(
    (blocked) => lower.includes(blocked) || normalized.includes(blocked),
  );
}

/** Returns `true` when `value` matches any known token, credential header, PEM, or query/userinfo URL pattern. */
export function matchesSecretPattern(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

/** Sanitizes `OTEL_SERVICE_NAME` into a secret-free string of at most `120` characters. */
export function sanitizeServiceName(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned || CONNECTION_STRING_SECRET_PATTERN.test(cleaned) || /[?#]/.test(cleaned)) {
    return DEFAULT_TELEMETRY_SERVICE_NAME;
  }
  const redacted = redactString(cleaned).slice(0, MAX_RESOURCE_ATTR_VALUE_LENGTH);
  return redacted.length > 0 && redacted !== TELEMETRY_REDACTED_VALUE
    ? redacted
    : DEFAULT_TELEMETRY_SERVICE_NAME;
}

/** Sanitizes `deployment.environment.name` into a secret-free string of at most `64` characters. */
export function sanitizeDeploymentEnvironment(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned || CONNECTION_STRING_SECRET_PATTERN.test(cleaned) || /[?#]/.test(cleaned)) {
    return DEFAULT_DEPLOYMENT_ENVIRONMENT;
  }
  const redacted = redactString(cleaned).slice(0, MAX_DEPLOYMENT_ENV_LENGTH);
  return redacted.length > 0 && redacted !== TELEMETRY_REDACTED_VALUE
    ? redacted
    : DEFAULT_DEPLOYMENT_ENVIRONMENT;
}

/** Filters and redacts `OTEL_RESOURCE_ATTRIBUTES` into bounded, non-secret resource attributes. */
export function sanitizeResourceAttributes(raw: Readonly<Record<string, string>>): Record<string, string> {
  const safe: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_RESOURCE_ATTRS) break;
    if (!RESOURCE_ATTR_KEY_PATTERN.test(key)) continue;
    if (
      key === 'deployment.environment' ||
      key === 'deployment.environment.name' ||
      key === 'service.name' ||
      key === 'service.version'
    ) {
      continue;
    }
    if (isHardBlockedKey(key)) continue;
    if (typeof value !== 'string') continue;
    const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (!cleaned || CONNECTION_STRING_SECRET_PATTERN.test(cleaned) || /[?#]/.test(cleaned)) continue;
    const redacted = redactString(cleaned);
    if (redacted === TELEMETRY_REDACTED_VALUE || redacted.length === 0) continue;
    safe[key] = redacted.slice(0, MAX_RESOURCE_ATTR_VALUE_LENGTH);
    count += 1;
  }
  return safe;
}

/** Strips control characters, redacts secret patterns to `[REDACTED]`, and clamps length to `160` chars. */
export function redactString(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (matchesSecretPattern(value) || matchesSecretPattern(cleaned)) return TELEMETRY_REDACTED_VALUE;
  return cleaned.length > MAX_TELEMETRY_STRING_LENGTH
    ? cleaned.slice(0, MAX_TELEMETRY_STRING_LENGTH)
    : cleaned;
}

function isCorrelationIdKey(key: string): boolean {
  return CORRELATION_ID_KEYS.has(key) || key.endsWith('.id') || key.endsWith('.key');
}

function sanitizeStringValue(key: string, raw: string): string | undefined {
  const redacted = redactString(raw);
  if (redacted === TELEMETRY_REDACTED_VALUE) return TELEMETRY_REDACTED_VALUE;
  if (redacted.length === 0) return undefined;

  if (ROUTE_ATTRIBUTE_KEYS.has(key) && /[?#]/.test(raw)) {
    return TELEMETRY_REDACTED_VALUE;
  }
  if (CORRELATION_ID_KEYS.has(key)) {
    return TELEMETRY_OPAQUE_ID_PATTERN.test(redacted) ? redacted : undefined;
  }
  if (key === 'http.request.method') {
    const upper = redacted.toUpperCase();
    return ALLOWED_HTTP_METHODS.has(upper) ? upper : 'OTHER';
  }
  if (key === 'db.table') {
    return DB_TABLE_IDENTIFIER_PATTERN.test(redacted) ? redacted : undefined;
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

/**
 * Filters `attrs` against the explicit telemetry allowlist, strips blocked/secret values,
 * and omits correlation/high-cardinality keys when `options.forMetric` is `true`.
 */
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

/** Validates `name` as a bounded HTTP route or structured domain span name, falling back by `kind` when unsafe. */
export function sanitizeSpanName(name: string, kind: SpanKind): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > MAX_TELEMETRY_STRING_LENGTH) return fallbackSpanName(kind);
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
  if (depth > MAX_ERROR_CAUSE_DEPTH || seen.has(error)) return undefined;
  seen.add(error);

  const rawCode = ownProperty(error, 'code');
  if (typeof rawCode === 'string' && SAFE_ERROR_CODE_REGEX.test(rawCode) && !matchesSecretPattern(rawCode)) {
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
    typeof ctorName === 'string' &&
    ctorName !== 'Object' &&
    ctorName !== 'Error' &&
    SAFE_ERROR_TYPE_REGEX.test(ctorName) &&
    !matchesSecretPattern(ctorName)
  ) {
    return ctorName;
  }
  const ownName = ownProperty(error, 'name');
  if (typeof ownName === 'string' && SAFE_ERROR_TYPE_REGEX.test(ownName) && !matchesSecretPattern(ownName)) {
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
    return assetsMatch[3]
      ? `${assetsMatch[1]}:${assetsMatch[2]}:${assetsMatch[3]}`
      : `${assetsMatch[1]}:${assetsMatch[2]}`;
  }

  const repoNestedMatch =
    /(?:^|\/)((?:src|dist)\/(?:server|web|shared)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?/.exec(
      normalized,
    );
  if (repoNestedMatch) return `${repoNestedMatch[1]}:${repoNestedMatch[2]}`;

  const repoMatch = /(?:^|\/)((?:src|dist)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?/.exec(normalized);
  if (repoMatch) return `${repoMatch[1]}:${repoMatch[2]}`;

  return undefined;
}

function extractSafeFrames(stack: unknown): string[] {
  if (typeof stack !== 'string') return [];
  const frames: string[] = [];
  for (const line of stack.split(/\r?\n/)) {
    if (frames.length >= MAX_TELEMETRY_ERROR_FRAMES) break;
    const v8Match = /^\s*at\s+(?:.+?\((.+)\)|(.+))$/.exec(line);
    const location = v8Match ? (v8Match[1] ?? v8Match[2]) : undefined;
    if (!location) continue;
    const frame = normalizeFrameLocation(location);
    if (frame && frame.length <= MAX_TELEMETRY_ERROR_FRAME_LENGTH && !matchesSecretPattern(frame)) {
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

/** Converts an arbitrary thrown value or code into a secret-free {@link SafeErrorInfo} summary. */
export function normalizeError(error: unknown, fallbackCode = DEFAULT_SAFE_ERROR_CODE): SafeErrorInfo {
  const safeFallback =
    SAFE_ERROR_CODE_REGEX.test(fallbackCode) && !matchesSecretPattern(fallbackCode)
      ? fallbackCode
      : DEFAULT_SAFE_ERROR_CODE;

  if (typeof error === 'string') {
    const code =
      SAFE_ERROR_CODE_REGEX.test(error) && !matchesSecretPattern(error) ? error : safeFallback;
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
