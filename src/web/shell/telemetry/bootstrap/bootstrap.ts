import {
  context,
  SpanKind,
  SpanStatusCode,
  trace,
  type HrTime,
} from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  StackContextManager,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import type { SafeErrorInfo } from '../../../../shared/core/telemetry-schemas.js';
import { BROWSER_TRACER_NAME } from '../constants.js';
import {
  BrowserIngestSpanProcessor,
  currentRouteTemplate,
  DynamicRatioSampler,
  getSpanSafeError,
  msToHrTime,
  normalizeBrowserError,
  nowUnixNano,
  roundMs,
  sanitizeBrowserAttrs,
  setSpanSafeError,
} from './instrumentation.js';
import {
  BrowserIngestBatcher,
  type BrowserTelemetryOptions,
} from './transport.js';

export {
  BROWSER_TRACER_NAME,
  getSpanSafeError,
  normalizeBrowserError,
  sanitizeBrowserAttrs,
  setSpanSafeError,
  type BrowserTelemetryOptions,
};

/** Metric sample recorded by browser UI instrumentation. */
export interface BrowserMetricInput {
  /** Metric instrument name (for example `'ui.http.request.duration'`). */
  name: string;
  /** OpenTelemetry metric instrument kind. */
  kind: 'counter' | 'up_down_counter' | 'gauge' | 'histogram';
  /** Optional UCUM unit string (for example `'s'`). */
  unit?: string | undefined;
  /** Optional low-cardinality metric attributes sanitized prior to queueing. */
  attrs?: Record<string, string | number | boolean> | undefined;
  /** Scalar value for counters, gauges, or single-observation histograms. */
  value?: number | undefined;
  /** Observation count for pre-aggregated histogram points. */
  count?: number | undefined;
  /** Sum of observations for histogram points. */
  sum?: number | undefined;
  /** Minimum observation value for histogram points. */
  min?: number | undefined;
  /** Maximum observation value for histogram points. */
  max?: number | undefined;
}

/** Structured log event recorded by browser UI instrumentation. */
export interface BrowserLogInput {
  /** Log severity level. */
  level: 'debug' | 'info' | 'warn' | 'error';
  /** Stable `SCREAMING_SNAKE_CASE` event identifier. */
  event: string;
  /** Optional structured attributes sanitized prior to queueing. */
  attrs?: Record<string, string | number | boolean> | undefined;
  /** Optional sanitized error metadata. */
  error?: SafeErrorInfo | undefined;
  /** Optional explicit 32-hex trace ID override. */
  traceId?: string | undefined;
  /** Optional explicit 16-hex span ID override. */
  spanId?: string | undefined;
}

/** Active browser telemetry lifecycle handle returned by {@link initBrowserTelemetry}. */
export interface BrowserTelemetryHandle {
  /** Whether telemetry collection is currently enabled. */
  readonly enabled: boolean;
  /** Whether `/api/telemetry/config` has resolved. */
  readonly configResolved: boolean;
  /** Pathname of the CSRF token endpoint serialized with telemetry ingest. */
  readonly csrfPath: string;
  /** Resolves once the initial `/api/telemetry/config` check completes. */
  readonly ready: Promise<void>;
  /** Flushes queued telemetry records (or dispatches a keepalive batch during `pagehide`). */
  flush(options?: { keepalive?: boolean }): Promise<void>;
  /** Enqueues a sanitized browser metric observation correlated with the active span context. */
  recordMetric(input: BrowserMetricInput): void;
  /** Enqueues a sanitized browser log record correlated with the active span context. */
  recordLog(input: BrowserLogInput): void;
  /** Clears `401` ingest backoff after a same-origin API call succeeds. */
  notifyAuthReady(): void;
  /** Serializes a UI `/api/auth/csrf` fetch with telemetry CSRF refreshes and caches the token. */
  runSerializedCsrfFetch(doFetch: () => Promise<Response>, signal?: AbortSignal | null): Promise<Response>;
  /** Serializes a session-initializing GET (such as `/api/setup/status`) with telemetry CSRF fetches. */
  runSerializedSessionFetch(doFetch: () => Promise<Response>, signal?: AbortSignal | null): Promise<Response>;
  /** Detaches global browser listeners, shuts down the `TracerProvider`, and clears active state. */
  shutdown(): Promise<void>;
}

interface PendingDocumentLoad {
  startTime: HrTime;
  endTime: HrTime;
  attrs: Record<string, string | number | boolean>;
}

let activeTelemetry: BrowserTelemetryHandle | null = null;

/** Returns the active {@link BrowserTelemetryHandle}, or `null` when browser telemetry is not initialized. */
export function getBrowserTelemetry(): BrowserTelemetryHandle | null {
  return activeTelemetry;
}

/**
 * Bootstraps browser OpenTelemetry tracing, metrics, global error listeners, and batched `/api/telemetry/ingest` delivery.
 */
export function initBrowserTelemetry(options: BrowserTelemetryOptions = {}): BrowserTelemetryHandle {
  if (activeTelemetry) {
    void activeTelemetry.shutdown();
  }

  let docLoadEmitted = false;
  let pendingDocLoad: PendingDocumentLoad | null = null;

  const sampler = new DynamicRatioSampler();
  const batcher = new BrowserIngestBatcher(options, sampler, () => {
    emitPendingDocumentLoad();
  });
  const contextManager = new StackContextManager().enable();
  context.disable();
  context.setGlobalContextManager(contextManager);

  const processor = new BrowserIngestSpanProcessor(batcher);
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': BROWSER_TRACER_NAME }),
    sampler,
    spanProcessors: [processor],
  });
  trace.disable();
  trace.setGlobalTracerProvider(provider);

  const recordMetric = (input: BrowserMetricInput): void => {
    if (!batcher.enabled) return;
    const { ts, timeUnixNano } = nowUnixNano();
    const sc = trace.getSpanContext(context.active());
    batcher.enqueue({
      signal: 'metric',
      ts,
      timeUnixNano,
      ...(sc ? { traceId: sc.traceId, spanId: sc.spanId } : {}),
      name: input.name,
      kind: input.kind,
      ...(input.unit ? { unit: input.unit } : {}),
      attrs: sanitizeBrowserAttrs(input.attrs ?? {}),
      ...(input.value !== undefined ? { value: input.value } : {}),
      ...(input.count !== undefined ? { count: input.count } : {}),
      ...(input.sum !== undefined ? { sum: input.sum } : {}),
      ...(input.min !== undefined ? { min: input.min } : {}),
      ...(input.max !== undefined ? { max: input.max } : {}),
    });
  };

  const recordLog = (input: BrowserLogInput): void => {
    if (!batcher.enabled) return;
    const { ts, timeUnixNano } = nowUnixNano();
    const sc = trace.getSpanContext(context.active());
    const traceId = input.traceId ?? sc?.traceId;
    const spanId = input.spanId ?? sc?.spanId;
    batcher.enqueue({
      signal: 'log',
      ts,
      timeUnixNano,
      ...(traceId ? { traceId } : {}),
      ...(spanId ? { spanId } : {}),
      level: input.level,
      event: input.event,
      attrs: sanitizeBrowserAttrs(input.attrs ?? {}),
      ...(input.error ? { error: input.error } : {}),
    });
  };

  const emitPendingDocumentLoad = (): void => {
    if (docLoadEmitted || !pendingDocLoad || !batcher.configResolved || !batcher.enabled) return;
    docLoadEmitted = true;
    const captured = pendingDocLoad;
    pendingDocLoad = null;
    const span = trace.getTracer(BROWSER_TRACER_NAME).startSpan('ui.document.load', {
      kind: SpanKind.INTERNAL,
      startTime: captured.startTime,
      attributes: captured.attrs,
    });
    span.setStatus({ code: SpanStatusCode.OK });
    span.end(captured.endTime);
  };

  const captureDocumentLoad = (): void => {
    if (docLoadEmitted || pendingDocLoad || !batcher.enabled) return;
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (!nav) return;

    const totalEnd = nav.loadEventEnd > 0 ? nav.loadEventEnd : nav.domComplete;
    const originMs = Number.isFinite(performance.timeOrigin) ? performance.timeOrigin : Date.now();
    const navStart = Math.max(0, nav.startTime);
    const navEnd = Math.max(navStart, totalEnd);

    pendingDocLoad = {
      startTime: msToHrTime(originMs + navStart),
      endTime: msToHrTime(originMs + navEnd),
      attrs: {
        'ui.route': currentRouteTemplate(),
        'ui.load.dns_ms': roundMs(nav.domainLookupEnd - nav.domainLookupStart),
        'ui.load.connect_ms': roundMs(nav.connectEnd - nav.connectStart),
        'ui.load.ttfb_ms': roundMs(nav.responseStart - nav.requestStart),
        'ui.load.dom_interactive_ms': roundMs(nav.domInteractive - nav.startTime),
        'ui.load.total_ms': roundMs(totalEnd - nav.startTime),
      },
    };
    emitPendingDocumentLoad();
  };

  const onWindowError = (event: ErrorEvent): void => {
    const safeError = normalizeBrowserError(event.error, 'UNCAUGHT_ERROR');
    const route = currentRouteTemplate();
    recordLog({
      level: 'error',
      event: 'UI_UNCAUGHT_ERROR',
      attrs: { 'ui.route': route, 'error.type': safeError.type, 'error.code': safeError.code },
      error: safeError,
    });
    recordMetric({
      name: 'ui.errors.count',
      kind: 'counter',
      attrs: { 'ui.route': route, 'error.code': safeError.code },
      value: 1,
    });
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    const safeError = normalizeBrowserError(event.reason, 'UNHANDLED_REJECTION');
    const route = currentRouteTemplate();
    recordLog({
      level: 'error',
      event: 'UI_UNHANDLED_REJECTION',
      attrs: { 'ui.route': route, 'error.type': safeError.type, 'error.code': safeError.code },
      error: safeError,
    });
    recordMetric({
      name: 'ui.errors.count',
      kind: 'counter',
      attrs: { 'ui.route': route, 'error.code': safeError.code },
      value: 1,
    });
  };

  const onPageHide = (): void => {
    void batcher.flush({ keepalive: true });
  };

  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      void batcher.flush();
    }
  };

  if (document.readyState === 'complete') {
    captureDocumentLoad();
  } else {
    window.addEventListener('load', captureDocumentLoad, { once: true });
  }
  window.addEventListener('error', onWindowError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibilityChange);

  const ready = batcher.loadConfig();

  const handle: BrowserTelemetryHandle = {
    get enabled() {
      return batcher.enabled;
    },
    get configResolved() {
      return batcher.configResolved;
    },
    get csrfPath() {
      return batcher.csrfPath;
    },
    ready,
    flush: (flushOptions) =>
      flushOptions?.keepalive ? batcher.flush(flushOptions) : provider.forceFlush(),
    recordMetric,
    recordLog,
    notifyAuthReady: () => batcher.notifyAuthReady(),
    runSerializedCsrfFetch: (doFetch, signal) => batcher.runSerializedCsrfFetch(doFetch, signal),
    runSerializedSessionFetch: (doFetch, signal) => batcher.runSerializedSessionFetch(doFetch, signal),
    shutdown: async () => {
      window.removeEventListener('load', captureDocumentLoad);
      window.removeEventListener('error', onWindowError);
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      pendingDocLoad = null;
      await provider.shutdown();
      contextManager.disable();
      if (activeTelemetry === handle) {
        trace.disable();
        context.disable();
        activeTelemetry = null;
      }
    },
  };

  activeTelemetry = handle;
  return handle;
}
