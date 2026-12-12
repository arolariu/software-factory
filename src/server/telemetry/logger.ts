import { logs, SeverityNumber, trace } from '@opentelemetry/api';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const safeFields = new Set([
  'code', 'reasonCode', 'statusCode', 'durationMs', 'count', 'selected', 'captured',
  'unavailable', 'failed', 'timedOut', 'characters', 'cache', 'outcome', 'category', 'phase', 'attempts',
]);
const safeCode = /^[A-Z][A-Z0-9_]{0,63}$/;
const safeEnums: Record<string, ReadonlySet<string>> = {
  cache: new Set(['hit', 'miss', 'unavailable']),
  outcome: new Set(['completed', 'failed', 'moved', 'owned', 'running', 'skipped', 'stepped_down']),
  category: new Set(['invalid_response', 'timeout', 'network', 'auth', 'rate_limit', 'quota', 'cancelled', 'invalid_input', 'unknown']),
  phase: new Set(['auth', 'start', 'send', 'validate', 'service']),
};
const severity = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
} as const;

function safeAttributes(fields: Record<string, unknown>): Record<string, string | number | boolean> {
  const attributes: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(fields)) {
    if (!safeFields.has(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(fields, key);
    if (!descriptor || !('value' in descriptor)) continue;
    const value: unknown = descriptor.value;
    if (typeof value === 'string') {
      if (['code', 'reasonCode'].includes(key) ? safeCode.test(value) : safeEnums[key]?.has(value)) {
        attributes[key] = value;
      }
    } else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      attributes[key] = value;
    }
  }
  return attributes;
}

export function logEvent(
  level: LogLevel,
  event: string,
  fields: Record<string, unknown> = {},
): void {
  try {
    const spanContext = trace.getActiveSpan()?.spanContext();
    const record = {
      ...(spanContext && {
        trace_id: spanContext.traceId,
        span_id: spanContext.spanId,
      }),
      ...safeAttributes(fields),
    };
    const safeEvent = safeCode.test(event) ? event : 'UNSAFE_LOG_EVENT';
    const line = `[${level.toUpperCase()}] ${safeEvent}${Object.keys(record).length ? ` ${JSON.stringify(record)}` : ''}`;
    try { console[level](line); } catch { /* Logging must not affect application behavior. */ }
    try {
      logs.getLogger('software-factory').emit({
        severityNumber: severity[level],
        severityText: level.toUpperCase(),
        body: safeEvent,
        attributes: record,
      });
    } catch { /* Logging must not affect application behavior. */ }
  } catch { /* Logging must not affect application behavior. */ }
}
