import { logs, SeverityNumber, trace, type AnyValue } from '@opentelemetry/api';
import { matchesSecretPattern, normalizeError, sanitizeAttributes } from './sanitize.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const SAFE_EVENT_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;
const severity = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
} as const;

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
    const safeEvent = SAFE_EVENT_CODE.test(event) && !matchesSecretPattern(event) ? event : 'UNSAFE_LOG_EVENT';
    logs.getLogger('software-factory').emit({
      severityNumber: severity[level],
      severityText: level.toUpperCase(),
      body: safeEvent,
      attributes,
    });
  } catch {
    // Logging must not affect application behavior.
  }
}
