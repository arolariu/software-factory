import { context, SpanKind, SpanStatusCode, TraceFlags, trace, type Context } from '@opentelemetry/api';
import {
  BROWSER_TRACER_NAME,
  getBrowserTelemetry,
  normalizeBrowserError,
  setSpanSafeError,
} from './bootstrap.js';

interface ParamRule {
  param: string;
  staticSegments?: ReadonlySet<string>;
}

const API_PARAM_PARENTS: Readonly<Record<string, ParamRule>> = {
  runs: { param: ':id' },
  connections: { param: ':id' },
  tasks: { param: ':id' },
  operations: { param: ':id' },
  accounts: { param: ':id', staticSegments: new Set(['default']) },
  flows: { param: ':id' },
  pairings: { param: ':id' },
  runners: { param: ':id', staticSegments: new Set(['pairings']) },
  skills: { param: ':id', staticSegments: new Set(['generate']) },
  agents: { param: ':id', staticSegments: new Set(['generate']) },
  plugins: { param: ':id', staticSegments: new Set(['import-zip']) },
  'mcp-servers': { param: ':id', staticSegments: new Set(['import']) },
  versions: { param: ':version' },
  secrets: { param: ':name' },
  'tool-listings': { param: ':listingId' },
  jobs: { param: ':jobId', staticSegments: new Set(['sync']) },
  drafts: { param: ':draftId' },
  issues: { param: ':key', staticSegments: new Set(['draft', 'draft-field']) },
  attachments: { param: ':key', staticSegments: new Set(['batches']) },
  batches: { param: ':key' },
  'copilot-grant': { param: ':flowId' },
};

function parseUrl(input: string): URL | null {
  try {
    return new URL(input, location.href);
  } catch {
    return null;
  }
}

export function normalizeApiRoute(url: string): string {
  const parsed = parseUrl(url);
  if (!parsed) return '/unknown';
  const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  if (!pathname.startsWith('/api/')) return pathname;

  const segments = pathname.split('/').filter(Boolean);
  if (segments.length >= 4 && segments[1] === 'auth' && segments[3] === 'start') {
    segments[2] = ':provider';
  }

  for (let i = 1; i < segments.length - 1; i += 1) {
    const parent = segments[i]!;
    const rule = API_PARAM_PARENTS[parent];
    if (!rule) continue;
    const next = segments[i + 1]!;
    if (rule.staticSegments?.has(next)) continue;
    segments[i + 1] = rule.param;
    i += 1;
  }

  return `/${segments.join('/')}`;
}

function isAbortError(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

function elapsedSeconds(startedAt: number): number {
  return Math.max(0, Math.round(((performance.now() - startedAt) / 1_000) * 1_000_000) / 1_000_000);
}

export async function tracedFetch(
  input: string,
  init?: RequestInit,
  traceContext?: Context,
): Promise<Response> {
  const telemetry = getBrowserTelemetry();
  if (!telemetry || !telemetry.enabled) {
    return fetch(input, init);
  }

  const parsed = parseUrl(input);
  const isSameOrigin = parsed !== null && parsed.origin === location.origin;
  const isTelemetryPath =
    isSameOrigin &&
    (parsed.pathname === '/api/telemetry' || parsed.pathname.startsWith('/api/telemetry/'));
  if (isTelemetryPath) {
    return fetch(input, init);
  }

  const isSameOriginApi = isSameOrigin && parsed.pathname.startsWith('/api/');
  const method = (init?.method ?? 'GET').toUpperCase();
  const isSameOriginCsrfGet =
    isSameOrigin && method === 'GET' && parsed.pathname === telemetry.csrfPath;
  const isSameOriginSetupStatusGet =
    isSameOrigin && method === 'GET' && parsed.pathname === '/api/setup/status';
  const route = normalizeApiRoute(input);
  const parentCtx = traceContext ?? context.active();
  const span = trace.getTracer(BROWSER_TRACER_NAME).startSpan(
    'ui.http.request',
    {
      kind: SpanKind.CLIENT,
      attributes: {
        'http.request.method': method,
        'http.route': route,
      },
    },
    parentCtx,
  );

  let nextInit: RequestInit | undefined = init;
  if (isSameOriginApi && telemetry.configResolved) {
    const sc = span.spanContext();
    const sampled = (sc.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED ? '01' : '00';
    const headers = new Headers(init?.headers);
    if (!headers.has('traceparent')) {
      headers.set('traceparent', `00-${sc.traceId}-${sc.spanId}-${sampled}`);
    }
    nextInit = { ...init, headers };
  }

  const startedAt = performance.now();
  try {
    const response = isSameOriginCsrfGet
      ? await telemetry.runSerializedCsrfFetch(() => fetch(input, nextInit), init?.signal)
      : isSameOriginSetupStatusGet
        ? await telemetry.runSerializedSessionFetch(() => fetch(input, nextInit), init?.signal)
        : await fetch(input, nextInit);
    const durationSeconds = elapsedSeconds(startedAt);
    const status = response.status;
    const statusClass = `${Math.floor(status / 100)}xx`;
    span.setAttribute('http.response.status_code', status);
    span.setAttribute('http.response.status_class', statusClass);

    if (status >= 400) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      setSpanSafeError(span, { type: 'HttpError', code: `HTTP_${status}` });
      context.with(parentCtx, () => {
        telemetry.recordMetric({
          name: 'ui.http.request.errors',
          kind: 'counter',
          attrs: {
            'http.request.method': method,
            'http.route': route,
            'http.response.status_class': statusClass,
          },
          value: 1,
        });
      });
    } else {
      span.setStatus({ code: SpanStatusCode.OK });
      if (isSameOriginApi) {
        telemetry.notifyAuthReady();
      }
    }

    context.with(parentCtx, () => {
      telemetry.recordMetric({
        name: 'ui.http.request.duration',
        kind: 'histogram',
        unit: 's',
        attrs: {
          'http.request.method': method,
          'http.route': route,
          'http.response.status_class': statusClass,
        },
        value: durationSeconds,
        count: 1,
        sum: durationSeconds,
        min: durationSeconds,
        max: durationSeconds,
      });
    });
    span.end();
    return response;
  } catch (error) {
    const durationSeconds = elapsedSeconds(startedAt);
    if (isAbortError(error, init?.signal)) {
      span.setAttribute('http.aborted', true);
      context.with(parentCtx, () => {
        telemetry.recordMetric({
          name: 'ui.http.request.duration',
          kind: 'histogram',
          unit: 's',
          attrs: {
            'http.request.method': method,
            'http.route': route,
            'http.aborted': true,
          },
          value: durationSeconds,
          count: 1,
          sum: durationSeconds,
          min: durationSeconds,
          max: durationSeconds,
        });
      });
    } else {
      const safeError = normalizeBrowserError(error, 'FETCH_FAILED');
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.setAttribute('error.code', safeError.code);
      setSpanSafeError(span, safeError);
      context.with(parentCtx, () => {
        telemetry.recordMetric({
          name: 'ui.http.request.errors',
          kind: 'counter',
          attrs: {
            'http.request.method': method,
            'http.route': route,
            'error.code': safeError.code,
          },
          value: 1,
        });
        telemetry.recordMetric({
          name: 'ui.http.request.duration',
          kind: 'histogram',
          unit: 's',
          attrs: {
            'http.request.method': method,
            'http.route': route,
            'error.code': safeError.code,
          },
          value: durationSeconds,
          count: 1,
          sum: durationSeconds,
          min: durationSeconds,
          max: durationSeconds,
        });
      });
    }
    span.end();
    throw error;
  }
}
