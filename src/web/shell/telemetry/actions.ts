import { context, SpanKind, SpanStatusCode, trace, type Context } from '@opentelemetry/api';
import {
  BROWSER_TRACER_NAME,
  getBrowserTelemetry,
  normalizeBrowserError,
  sanitizeBrowserAttrs,
  setSpanSafeError,
} from './bootstrap/bootstrap.js';

function toActionSpanName(action: string): string {
  const cleaned = action.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '_');
  if (cleaned.startsWith('ui.action.')) return cleaned;
  if (cleaned.startsWith('ui.')) return `ui.action.${cleaned.slice(3)}`;
  return `ui.action.${cleaned}`;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

/**
 * Wraps an interactive portal action in a `ui.action.*` span and records a correlated `ui.actions.count` metric.
 */
export async function trackAction<T>(
  action: string,
  attrs: Record<string, string | number | boolean>,
  work: (ctx: Context) => Promise<T> | T,
): Promise<T> {
  const telemetry = getBrowserTelemetry();
  if (!telemetry || !telemetry.enabled) {
    return await work(context.active());
  }

  const spanName = toActionSpanName(action);
  const parentCtx = context.active();
  const safeAttrs = sanitizeBrowserAttrs(attrs);

  return context.with(parentCtx, () =>
    trace.getTracer(BROWSER_TRACER_NAME).startActiveSpan(
      spanName,
      {
        kind: SpanKind.INTERNAL,
        attributes: {
          'ui.action': action,
          ...safeAttrs,
        },
      },
      async (span) => {
        const actionCtx = trace.setSpan(context.active(), span);
        try {
          const result = await work(actionCtx);
          span.setStatus({ code: SpanStatusCode.OK });
          context.with(actionCtx, () => {
            telemetry.recordMetric({
              name: 'ui.actions.count',
              kind: 'counter',
              attrs: { 'ui.action': action, outcome: 'ok' },
              value: 1,
            });
          });
          return result;
        } catch (error) {
          if (isAbortError(error)) {
            span.setAttribute('http.aborted', true);
            span.setAttribute('outcome', 'aborted');
            context.with(actionCtx, () => {
              telemetry.recordMetric({
                name: 'ui.actions.count',
                kind: 'counter',
                attrs: { 'ui.action': action, outcome: 'aborted' },
                value: 1,
              });
            });
          } else {
            const safeError = normalizeBrowserError(error, 'UI_ACTION_FAILED');
            span.setStatus({ code: SpanStatusCode.ERROR });
            span.setAttribute('error.code', safeError.code);
            setSpanSafeError(span, safeError);
            context.with(actionCtx, () => {
              telemetry.recordMetric({
                name: 'ui.actions.count',
                kind: 'counter',
                attrs: { 'ui.action': action, outcome: 'error', 'error.code': safeError.code },
                value: 1,
              });
            });
          }
          throw error;
        } finally {
          span.end();
        }
      },
    ),
  );
}
