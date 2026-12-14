import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  BROWSER_TRACER_NAME,
  getActiveBrowserContext,
  getBrowserTelemetry,
  normalizeBrowserError,
  popActiveActionContext,
  pushActiveActionContext,
  sanitizeBrowserAttrs,
  setSpanSafeError,
} from './bootstrap.js';

function toActionSpanName(action: string): string {
  const cleaned = action.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '_');
  if (cleaned.startsWith('ui.action.')) return cleaned;
  if (cleaned.startsWith('ui.')) return `ui.action.${cleaned.slice(3)}`;
  return `ui.action.${cleaned}`;
}

export async function trackAction<T>(
  action: string,
  attrs: Record<string, string | number | boolean>,
  work: () => Promise<T> | T,
): Promise<T> {
  const telemetry = getBrowserTelemetry();
  if (!telemetry || !telemetry.enabled) {
    return await work();
  }

  const spanName = toActionSpanName(action);
  const parentCtx = getActiveBrowserContext();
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
        const token = pushActiveActionContext(actionCtx);
        try {
          const result = await work();
          span.setStatus({ code: SpanStatusCode.OK });
          telemetry.recordMetric({
            name: 'ui.actions.count',
            kind: 'counter',
            attrs: { 'ui.action': action, outcome: 'ok' },
            value: 1,
          });
          return result;
        } catch (error) {
          const safeError = normalizeBrowserError(error, 'UI_ACTION_FAILED');
          span.setStatus({ code: SpanStatusCode.ERROR });
          span.setAttribute('error.code', safeError.code);
          setSpanSafeError(span, safeError);
          telemetry.recordMetric({
            name: 'ui.actions.count',
            kind: 'counter',
            attrs: { 'ui.action': action, outcome: 'error', 'error.code': safeError.code },
            value: 1,
          });
          throw error;
        } finally {
          popActiveActionContext(token);
          span.end();
        }
      },
    ),
  );
}
