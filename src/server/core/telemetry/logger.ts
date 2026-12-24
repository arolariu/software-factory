import { logs, trace, type AnyValue } from '@opentelemetry/api';
import {
  DEFAULT_TELEMETRY_SERVICE_NAME,
  LOG_LEVEL_SEVERITY,
  SAFE_LOG_EVENT_CODE_PATTERN,
  UNSAFE_LOG_EVENT_FALLBACK,
} from './constants.js';
import { matchesSecretPattern, normalizeError, sanitizeAttributes } from './sanitize.js';

/** Severity level for structured OpenTelemetry log events. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Emits a sanitized structured OpenTelemetry log record correlated with the active trace span,
 * swallowing internal logger errors so logging never disrupts application execution.
 */
export function logEvent(
  level: LogLevel,
  event: string,
  attrs: Record<string, unknown> = {},
  error?: unknown,
): void {
  try {
    const attributes: Record<string, AnyValue> = sanitizeAttributes(attrs);
    const spanContext = trace.getActiveSpan()?.spanContext();
    if (spanContext) {
      attributes['trace_id'] = spanContext.traceId;
      attributes['span_id'] = spanContext.spanId;
    }
    if (error !== undefined) {
      const fallbackCode = typeof attributes['error.code'] === 'string' ? attributes['error.code'] : undefined;
      const info = normalizeError(error, fallbackCode);
      attributes['error.type'] = info.type;
      attributes['error.code'] = info.code;
      if (info.frames?.length) {
        attributes['error.frames'] = info.frames;
      }
    }
    const safeEvent =
      SAFE_LOG_EVENT_CODE_PATTERN.test(event) && !matchesSecretPattern(event)
        ? event
        : UNSAFE_LOG_EVENT_FALLBACK;
    logs.getLogger(DEFAULT_TELEMETRY_SERVICE_NAME).emit({
      severityNumber: LOG_LEVEL_SEVERITY[level],
      severityText: level.toUpperCase(),
      body: safeEvent,
      attributes,
    });
  } catch {
    // Logging must not affect application behavior.
  }
}
