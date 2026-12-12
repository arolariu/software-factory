import { SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import { logEvent, type LogLevel } from './logger.js';

const safeCode = /^[A-Z][A-Z0-9_]{0,63}$/;
const recordedCodes = new WeakMap<object, Set<string>>();

export function isRecordedFailure(span: object, code: unknown): code is string {
  return typeof code === 'string' && recordedCodes.get(span)?.has(code) === true;
}

function recordException(span: Span, code: string): void {
  const codes = recordedCodes.get(span) ?? new Set<string>();
  codes.add(code);
  recordedCodes.set(span, codes);
  span.recordException(new Error(code));
}

export function recordSafeFailure(reasonCode: string, level: LogLevel = 'error', details?: { code: string }): void {
  const code = safeCode.test(reasonCode) ? reasonCode : 'INTERNAL_ERROR';
  const fields = { ...(details && { code: details.code }), reasonCode: code };
  let logged = false;
  try {
    const span = trace.getActiveSpan();
    if (span) {
      recordException(span, code);
      span.setStatus({ code: SpanStatusCode.ERROR, message: code });
      logEvent(level, 'OPERATION_FAILED', fields);
      logged = true;
    } else {
      trace.getTracer('software-factory').startActiveSpan('application.error', (errorSpan) => {
        recordException(errorSpan, code);
        errorSpan.setStatus({ code: SpanStatusCode.ERROR, message: code });
        logEvent(level, 'OPERATION_FAILED', fields);
        logged = true;
        errorSpan.end();
      });
    }
  } catch {
    // Telemetry must not change the failure path.
  }
  if (!logged) logEvent(level, 'OPERATION_FAILED', fields);
}

type ProcessErrorEvents = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  on(event: 'uncaughtException', listener: (error: Error) => void): unknown;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  off(event: 'uncaughtException', listener: (error: Error) => void): unknown;
};

interface ProcessErrorHandlers {
  escalate(reasonCode: string): void;
  terminate(reasonCode: string): void;
}

export function installProcessErrorLogging(
  target: ProcessErrorEvents = process,
  handlers: ProcessErrorHandlers = {
    escalate: (reasonCode) => { setImmediate(() => { throw new Error(reasonCode); }); },
    terminate: () => process.exit(1),
  },
): () => void {
  const onUnhandledRejection = () => {
    recordSafeFailure('UNHANDLED_REJECTION');
    handlers.escalate('UNHANDLED_REJECTION');
  };
  const onUncaughtException = () => {
    recordSafeFailure('UNCAUGHT_EXCEPTION');
    handlers.terminate('UNCAUGHT_EXCEPTION');
  };
  target.on('unhandledRejection', onUnhandledRejection);
  target.on('uncaughtException', onUncaughtException);
  return () => {
    target.off('unhandledRejection', onUnhandledRejection);
    target.off('uncaughtException', onUncaughtException);
  };
}
