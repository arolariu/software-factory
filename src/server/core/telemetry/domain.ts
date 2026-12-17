import { context, metrics, SpanStatusCode, trace, type Attributes, type Link, type Span } from '@opentelemetry/api';
import {
  DOMAIN_OPERATIONS,
  DOMAIN_TELEMETRY_SCOPE,
  SPECIALIZED_DOMAIN_DURATION_HISTOGRAMS,
} from './constants.js';
import { getRecordedErrorInfo, recordSafeFailure, recordSafeSpanException } from './errors.js';
import { logEvent } from './logger.js';
import { sanitizeAttributes } from './sanitize.js';

export { DOMAIN_OPERATIONS, DOMAIN_TELEMETRY_SCOPE };
/** Backward-compatible camelCase alias for {@link DOMAIN_TELEMETRY_SCOPE}. */
export const domainScope = DOMAIN_TELEMETRY_SCOPE;
/** Backward-compatible camelCase alias for {@link DOMAIN_OPERATIONS}. */
export const domainOperations = DOMAIN_OPERATIONS;

/** Bounded domain operation name recorded on spans and `factory.domain.*` metrics. */
export type DomainOperation = (typeof DOMAIN_OPERATIONS)[number];

const failedSpans = new WeakSet<object>();
const activeGitHubJobExecuteSpans = new WeakSet<object>();
const terminatedGitHubJobExecuteSpans = new WeakSet<object>();

/** Runs `work` inside an active `job.execute` span with `job.runtime = 'github_managed'` and optional causal links. */
export function withGitHubJobExecuteSpan<T>(
  attributes: Attributes,
  options: { links?: Link[] },
  work: (span: Span) => Promise<T>,
): Promise<T> {
  const safe = domainAttributes({
    ...attributes,
    'job.runtime': 'github_managed',
  });
  return trace.getTracer(DOMAIN_TELEMETRY_SCOPE).startActiveSpan(
    'job.execute',
    {
      attributes: safe,
      ...(options.links && options.links.length > 0 ? { links: options.links } : {}),
    },
    async (span) => {
      activeGitHubJobExecuteSpans.add(span);
      let threw = false;
      try {
        return await work(span);
      } catch (error) {
        threw = true;
        recordSafeSpanException(span, error);
        span.setAttribute('operation.outcome', 'failure');
        throw error;
      } finally {
        if (!threw && !terminatedGitHubJobExecuteSpans.has(span)) {
          const isFailed = failedSpans.has(span) || getRecordedErrorInfo(span) !== undefined;
          span.setAttribute('operation.outcome', isFailed ? 'failure' : 'success');
        }
        activeGitHubJobExecuteSpans.delete(span);
        terminatedGitHubJobExecuteSpans.delete(span);
        span.end();
      }
    },
  );
}

/** Sanitizes `attributes` for domain spans (`forMetric: false`) or domain metrics (`forMetric: true`). */
export function domainAttributes(
  attributes: Attributes,
  options?: { forMetric?: boolean },
): Attributes {
  return sanitizeAttributes(attributes as Record<string, unknown>, options);
}

function addCount(name: string, attributes: Attributes = {}): void {
  metrics
    .getMeter(DOMAIN_TELEMETRY_SCOPE)
    .createCounter(name)
    .add(1, domainAttributes(attributes, { forMetric: true }));
}

/** Increments `factory.run.started` for `mode`. */
export function recordRunStarted(mode: string): void {
  addCount('factory.run.started', { 'run.mode': mode });
}

/** Increments the terminal run counter (`succeeded`, `failed`, `stopped`, or `rejected`) for `state` and `mode`. */
export function recordRunTerminal(state: string, mode: string): void {
  const name =
    state === 'completed'
      ? 'factory.run.succeeded'
      : state === 'failed'
        ? 'factory.run.failed'
        : state === 'stopped'
          ? 'factory.run.stopped'
          : state === 'rejected'
            ? 'factory.run.rejected'
            : null;
  if (name) addCount(name, { 'run.mode': mode });
}

/** Increments `factory.run.session.started` for `role` and `mode`. */
export function recordSessionStarted(role: string, mode: string): void {
  addCount('factory.run.session.started', { 'session.role': role, 'run.mode': mode });
}

/** Increments `factory.run.session.finished` for `role`, `outcome`, and `mode`. */
export function recordSessionFinished(role: string, outcome: string, mode: string): void {
  addCount('factory.run.session.finished', {
    'session.role': role,
    'session.outcome': outcome,
    'run.mode': mode,
  });
}

/** Increments `factory.activity.events` for `category`, `level`, and `runtimeSource`. */
export function recordActivityEvent(category: string, level: string, runtimeSource: string): void {
  addCount('factory.activity.events', {
    'activity.category': category,
    'activity.level': level,
    'activity.runtime_source': runtimeSource,
  });
}

/** Increments `factory.activity.capped` when an activity tier reaches its retention cap. */
export function recordActivityTierCapped(tier: string, runtimeSource: string): void {
  addCount('factory.activity.capped', {
    'activity.tier': tier,
    'activity.runtime_source': runtimeSource,
  });
}

/** Increments `factory.job.started` for `runtime`. */
export function recordJobStarted(runtime: 'github_managed' | 'factory_managed'): void {
  addCount('factory.job.started', { 'job.runtime': runtime });
}

/** Records job execution completion metrics and, for `github_managed` jobs, finalizes the `job.execute` span. */
export function recordJobFinished(
  outcome: 'succeeded' | 'failed' | 'needs_decision',
  runtime: 'github_managed' | 'factory_managed',
  durationSeconds: number,
  extraAttributes: Attributes = {},
): void {
  const meter = metrics.getMeter(DOMAIN_TELEMETRY_SCOPE);
  const metricAttributes = domainAttributes(
    { ...extraAttributes, 'job.outcome': outcome, 'job.runtime': runtime },
    { forMetric: true },
  );
  meter.createCounter('factory.job.executions').add(1, metricAttributes);
  meter
    .createHistogram('factory.job.execution.duration', { unit: 's' })
    .record(durationSeconds, metricAttributes);
  if (runtime === 'github_managed') {
    const spanAttributes = domainAttributes({
      ...extraAttributes,
      'job.outcome': outcome,
      'job.runtime': runtime,
      'operation.outcome': outcome === 'succeeded' ? 'success' : 'failure',
    });
    const activeSpan = trace.getActiveSpan();
    if (activeSpan && activeGitHubJobExecuteSpans.has(activeSpan)) {
      terminatedGitHubJobExecuteSpans.add(activeSpan);
      activeSpan.setAttributes(spanAttributes);
      if (outcome !== 'succeeded') {
        recordSafeSpanException(activeSpan, 'JOB_EXECUTION_FAILED');
        logEvent('error', 'JOB_EXECUTION_FAILED', {
          ...spanAttributes,
          'error.code': 'JOB_EXECUTION_FAILED',
          'reason.code': 'JOB_EXECUTION_FAILED',
        });
      }
      return;
    }

    const end = Date.now();
    const span = trace.getTracer(DOMAIN_TELEMETRY_SCOPE).startSpan('job.execute', {
      startTime: end - durationSeconds * 1000,
      attributes: spanAttributes,
    });
    if (outcome !== 'succeeded') {
      recordSafeSpanException(span, 'JOB_EXECUTION_FAILED');
      context.with(trace.setSpan(context.active(), span), () => {
        logEvent('error', 'JOB_EXECUTION_FAILED', {
          ...spanAttributes,
          'error.code': 'JOB_EXECUTION_FAILED',
          'reason.code': 'JOB_EXECUTION_FAILED',
        });
      });
    }
    span.end(end);
  }
}

/** Records merge-conflict resolution attempt count and duration histogram metrics. */
export function recordConflictAttempt(
  outcome: 'resolved' | 'failed',
  trigger: 'automatic' | 'owner',
  durationSeconds: number,
): void {
  const attributes = domainAttributes(
    {
      'conflict.outcome': outcome,
      'conflict.trigger': trigger,
    },
    { forMetric: true },
  );
  const meter = metrics.getMeter(DOMAIN_TELEMETRY_SCOPE);
  meter.createCounter('factory.merge.conflict.attempts').add(1, attributes);
  meter.createHistogram('factory.merge.conflict.duration', { unit: 's' }).record(durationSeconds, attributes);
}

/** Increments `factory.effect.outcomes` for `kind` and `state`. */
export function recordEffectOutcome(kind: string, state: string): void {
  addCount('factory.effect.outcomes', { 'effect.kind': kind, 'effect.state': state });
}

/** Increments `factory.local.tool.calls` for `toolName` and `success`. */
export function recordLocalToolCall(toolName: string, success: boolean): void {
  addCount('factory.local.tool.calls', {
    'session.tool_name': toolName,
    'session.tool_success': success,
  });
}

/** Increments `factory.local.permission.decisions` for `kind` and `decision`. */
export function recordPermissionDecision(kind: string, decision: string): void {
  addCount('factory.local.permission.decisions', {
    'session.permission_kind': kind,
    'session.permission_decision': decision,
  });
}

/** Increments `factory.local.retries` for `category`. */
export function recordLocalRetry(category: string): void {
  addCount('factory.local.retries', { 'session.failure_category': category });
}

/** Increments `factory.local.circuit_breaks` for `category` and `code`. */
export function recordCircuitBreak(category: string, code: string): void {
  addCount('factory.local.circuit_breaks', {
    'session.failure_category': category,
    'error.code': code,
  });
}

/** Increments `factory.byoc.gateway.restarts` for `reasonCode`. */
export function recordByocGatewayRestart(reasonCode: string): void {
  addCount('factory.byoc.gateway.restarts', {
    'reason.code': reasonCode,
  });
}

/** Increments `factory.byoc.artifacts.published` for `outcome`. */
export function recordByocArtifactPublished(outcome: 'success' | 'failure'): void {
  addCount('factory.byoc.artifacts.published', { 'operation.outcome': outcome });
}

/** Increments `factory.capability.operations` for `kind`, `action`, and `outcome`. */
export function recordCapabilityOperation(
  kind: string,
  action: string,
  outcome: 'success' | 'failure' = 'success',
): void {
  addCount('factory.capability.operations', {
    'capability.kind': kind,
    'capability.action': action,
    'operation.outcome': outcome,
  });
}

/** Increments `factory.capability.network_blocked` for SSRF/network guard rejections. */
export function recordNetworkGuardBlock(reason: string): void {
  addCount('factory.capability.network_blocked', { 'reason.code': reason });
}

/** Increments `factory.draft.outcomes` for AI work-item or field drafting. */
export function recordDraftOutcome(
  kind: 'work_item' | 'field',
  outcome: 'success' | 'failure' | 'aborted',
  category?: string,
): void {
  addCount('factory.draft.outcomes', {
    'operation.name': kind === 'field' ? 'work_item.draft_field' : 'work_item.draft',
    'operation.outcome': outcome,
    ...(category !== undefined ? { 'error.category': category } : {}),
  });
}

/** Increments `factory.auth.flows` for OAuth or device-flow state transitions. */
export function recordAuthFlow(provider: string, flowState: string): void {
  addCount('factory.auth.flows', {
    'auth.provider': provider,
    'auth.flow_state': flowState,
  });
}

/** Marks the currently active domain span as failed without throwing. */
export function markActiveDomainFailure(): void {
  const span = trace.getActiveSpan();
  if (!span) return;
  failedSpans.add(span);
  span.setAttribute('operation.outcome', 'failure');
  if (!getRecordedErrorInfo(span)) {
    span.setStatus({ code: SpanStatusCode.ERROR });
  }
}

/** Executes synchronous `work` inside a traced {@link DomainOperation} span and records duration/count metrics. */
export function domainSyncOperation<T>(
  operation: DomainOperation,
  attributes: Attributes,
  work: () => T,
  logFailure = true,
): T {
  const safe = domainAttributes(attributes);
  return trace.getTracer(DOMAIN_TELEMETRY_SCOPE).startActiveSpan(operation, { attributes: safe }, (span) => {
    const start = performance.now();
    let outcome = 'success';
    try {
      return work();
    } catch (error) {
      outcome = 'failure';
      if (logFailure) {
        recordSafeFailure(error, 'error', { ...safe, 'operation.name': operation });
      } else {
        recordSafeSpanException(span, error);
      }
      throw error;
    } finally {
      if (failedSpans.has(span) || getRecordedErrorInfo(span) !== undefined) outcome = 'failure';
      span.setAttribute('operation.outcome', outcome);
      const labels = domainAttributes(
        { ...safe, 'operation.name': operation, 'operation.outcome': outcome },
        { forMetric: true },
      );
      const meter = metrics.getMeter(DOMAIN_TELEMETRY_SCOPE);
      const duration = (performance.now() - start) / 1000;
      meter.createHistogram('factory.domain.duration', { unit: 's' }).record(duration, labels);
      const specialized = SPECIALIZED_DOMAIN_DURATION_HISTOGRAMS[operation];
      if (specialized) {
        meter.createHistogram(specialized, { unit: 's' }).record(duration, labels);
      }
      meter.createCounter('factory.domain.operations').add(1, labels);
      span.end();
    }
  });
}

/** Executes asynchronous `work` inside a traced {@link DomainOperation} span and records duration/count metrics. */
export async function domainOperation<T>(
  operation: DomainOperation,
  attributes: Attributes,
  work: () => Promise<T>,
  failed: (result: T) => boolean | 'uncertain' = () => false,
  logFailure = true,
): Promise<T> {
  const safe = domainAttributes(attributes);
  return trace
    .getTracer(DOMAIN_TELEMETRY_SCOPE)
    .startActiveSpan(operation, { attributes: safe }, async (span) => {
      const start = performance.now();
      let outcome = 'success';
      const markFailure = (errorOrCode: unknown, shouldLog = logFailure) => {
        outcome = 'failure';
        if (shouldLog) {
          recordSafeFailure(errorOrCode, 'error', { ...safe, 'operation.name': operation });
        } else {
          recordSafeSpanException(span, errorOrCode);
        }
      };
      try {
        const result = await work();
        const resultOutcome = failed(result);
        if (resultOutcome === 'uncertain') outcome = 'uncertain';
        else if (resultOutcome) markFailure('DOMAIN_OPERATION_FAILED', true);
        return result;
      } catch (error) {
        markFailure(error);
        throw error;
      } finally {
        if (failedSpans.has(span) || getRecordedErrorInfo(span) !== undefined) outcome = 'failure';
        span.setAttribute('operation.outcome', outcome);
        const labels = domainAttributes(
          { ...safe, 'operation.name': operation, 'operation.outcome': outcome },
          { forMetric: true },
        );
        const meter = metrics.getMeter(DOMAIN_TELEMETRY_SCOPE);
        const duration = (performance.now() - start) / 1000;
        meter.createHistogram('factory.domain.duration', { unit: 's' }).record(duration, labels);
        const specialized = SPECIALIZED_DOMAIN_DURATION_HISTOGRAMS[operation];
        if (specialized) {
          meter.createHistogram(specialized, { unit: 's' }).record(duration, labels);
        }
        meter.createCounter('factory.domain.operations').add(1, labels);
        span.end();
      }
    });
}

type SchedulerReader = () => { queued: number; inFlight: number };
const schedulerReaders = new Set<SchedulerReader>();
const schedulerMeters = new WeakSet<object>();

function ensureSchedulerGaugesRegistered(): void {
  const meter = metrics.getMeter(DOMAIN_TELEMETRY_SCOPE);
  if (schedulerMeters.has(meter)) return;
  schedulerMeters.add(meter);
  const queue = meter.createObservableGauge('factory.job.queue.depth');
  const inFlight = meter.createObservableGauge('factory.job.in_flight');
  queue.addCallback((result) => {
    let total = 0;
    for (const reader of schedulerReaders) total += reader().queued;
    result.observe(total);
  });
  inFlight.addCallback((result) => {
    let total = 0;
    for (const reader of schedulerReaders) total += reader().inFlight;
    result.observe(total);
  });
}

/** Registers a live job-scheduler depth callback for `factory.job.queue.depth` and `factory.job.in_flight`. */
export function observeScheduler(read: SchedulerReader): () => void {
  ensureSchedulerGaugesRegistered();
  schedulerReaders.add(read);
  return () => {
    schedulerReaders.delete(read);
  };
}

type LocalSessionReader = () => { queued: number; active: number };
const localSessionReaders = new Set<LocalSessionReader>();
const localSessionMeters = new WeakSet<object>();

function ensureLocalSessionGaugesRegistered(): void {
  const meter = metrics.getMeter(DOMAIN_TELEMETRY_SCOPE);
  if (localSessionMeters.has(meter)) return;
  localSessionMeters.add(meter);
  const queued = meter.createObservableGauge('factory.local.sessions.queued');
  const active = meter.createObservableGauge('factory.local.sessions.active');
  queued.addCallback((result) => {
    let total = 0;
    for (const reader of localSessionReaders) total += reader().queued;
    result.observe(total);
  });
  active.addCallback((result) => {
    let total = 0;
    for (const reader of localSessionReaders) total += reader().active;
    result.observe(total);
  });
}

/** Registers a live local-session depth callback for `factory.local.sessions.{queued,active}`. */
export function observeLocalSessions(read: LocalSessionReader): () => void {
  ensureLocalSessionGaugesRegistered();
  localSessionReaders.add(read);
  return () => {
    localSessionReaders.delete(read);
  };
}

type CountReader = () => number;
const byocRunnerReaders = new Set<CountReader>();
const byocRunnerMeters = new WeakSet<object>();

function ensureByocRunnerGaugeRegistered(): void {
  const meter = metrics.getMeter(DOMAIN_TELEMETRY_SCOPE);
  if (byocRunnerMeters.has(meter)) return;
  byocRunnerMeters.add(meter);
  const connected = meter.createObservableGauge('factory.byoc.runners.connected');
  connected.addCallback((result) => {
    let total = 0;
    for (const reader of byocRunnerReaders) total += reader();
    result.observe(total);
  });
}

/** Registers a live BYOC runner count callback for `factory.byoc.runners.connected`. */
export function observeByocRunners(read: CountReader): () => void {
  ensureByocRunnerGaugeRegistered();
  byocRunnerReaders.add(read);
  return () => {
    byocRunnerReaders.delete(read);
  };
}

const metadataOutboxReaders = new Set<CountReader>();
const metadataOutboxMeters = new WeakSet<object>();

function ensureMetadataOutboxGaugeRegistered(): void {
  const meter = metrics.getMeter(DOMAIN_TELEMETRY_SCOPE);
  if (metadataOutboxMeters.has(meter)) return;
  metadataOutboxMeters.add(meter);
  const depth = meter.createObservableGauge('factory.metadata.outbox.depth');
  depth.addCallback((result) => {
    let total = 0;
    for (const reader of metadataOutboxReaders) total += reader();
    result.observe(total);
  });
}

/** Registers a live outbox depth callback for `factory.metadata.outbox.depth`. */
export function observeMetadataOutbox(read: CountReader): () => void {
  ensureMetadataOutboxGaugeRegistered();
  metadataOutboxReaders.add(read);
  return () => {
    metadataOutboxReaders.delete(read);
  };
}
