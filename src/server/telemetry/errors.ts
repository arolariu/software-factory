import { SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import type { SafeErrorInfo } from '../../shared/api/telemetry-schemas.js';
import { logEvent, type LogLevel } from './logger.js';
import { normalizeError } from './sanitize.js';

const recordedErrors = new WeakMap<object, SafeErrorInfo>();

export function getRecordedErrorInfo(span: object): SafeErrorInfo | undefined {
  return recordedErrors.get(span);
}

export function isRecordedFailure(span: object, code: unknown): code is string {
  return typeof code === 'string' && getRecordedErrorInfo(span)?.code === code;
}

function recordException(span: Span, info: SafeErrorInfo): void {
  recordedErrors.set(span, info);
  span.recordException(new Error(info.code));
  span.setStatus({ code: SpanStatusCode.ERROR, message: info.code });
}

export function recordSafeSpanException(span: Span, errorOrCode: unknown, fallbackCode = 'INTERNAL_ERROR'): SafeErrorInfo {
  const info = normalizeError(errorOrCode, fallbackCode);
  recordException(span, info);
  return info;
}

export function recordSafeFailure(
  errorOrCode: unknown,
  level: LogLevel = 'error',
  attrs: Record<string, unknown> = {},
): SafeErrorInfo {
  const fallbackCode = typeof attrs['error.code'] === 'string' ? attrs['error.code'] : 'INTERNAL_ERROR';
  const info = normalizeError(errorOrCode, fallbackCode);
  const logAttrs: Record<string, unknown> = {
    ...attrs,
    'error.code': info.code,
    'error.type': info.type,
  };
  let logged = false;
  try {
    const span = trace.getActiveSpan();
    if (span) {
      recordException(span, info);
      logEvent(level, 'OPERATION_FAILED', logAttrs, errorOrCode);
      logged = true;
    } else {
      trace.getTracer('software-factory').startActiveSpan('application.error', (errorSpan) => {
        recordException(errorSpan, info);
        logEvent(level, 'OPERATION_FAILED', logAttrs, errorOrCode);
        logged = true;
        errorSpan.end();
      });
    }
  } catch {
    // Telemetry must not change the failure path.
  }
  if (!logged) logEvent(level, 'OPERATION_FAILED', logAttrs, errorOrCode);
  return info;
}

type ProcessErrorEvents = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  on(event: 'uncaughtException', listener: (error: Error) => void): unknown;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  off(event: 'uncaughtException', listener: (error: Error) => void): unknown;
};

interface ProcessErrorHandlers {
  terminate?: ((reasonCode: string) => void) | undefined;
  stderr?: Pick<NodeJS.WriteStream, 'write'> | undefined;
}

export function installProcessErrorLogging(
  target: ProcessErrorEvents = process,
  handlers: ProcessErrorHandlers = {},
): () => void {
  const terminate = handlers.terminate ?? (() => process.exit(1));
  const stderr = handlers.stderr ?? process.stderr;
  let terminating = false;

  const handleFatal = (reasonCode: 'UNHANDLED_REJECTION' | 'UNCAUGHT_EXCEPTION', error: unknown): void => {
    recordSafeFailure(error, 'error', { 'error.code': reasonCode, 'reason.code': reasonCode });
    if (terminating) return;
    terminating = true;
    try {
      stderr.write(`Factory fatal error: ${reasonCode}\n`);
    } catch {
      // Never fail fatal error handling if stderr is closed or unwritable.
    }
    terminate(reasonCode);
  };

  const onUnhandledRejection = (reason: unknown) => {
    handleFatal('UNHANDLED_REJECTION', reason);
  };
  const onUncaughtException = (error: Error) => {
    handleFatal('UNCAUGHT_EXCEPTION', error);
  };
  target.on('unhandledRejection', onUnhandledRejection);
  target.on('uncaughtException', onUncaughtException);
  return () => {
    target.off('unhandledRejection', onUnhandledRejection);
    target.off('uncaughtException', onUncaughtException);
  };
}
