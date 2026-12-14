import { context, metrics, SpanStatusCode, trace, type Attributes, type Link, type Span } from '@opentelemetry/api';
import { getRecordedErrorInfo, recordSafeFailure, recordSafeSpanException } from './errors.js';
import { logEvent } from './logger.js';
import { sanitizeAttributes } from './sanitize.js';

export const domainScope = 'software-factory.domain';
export const domainOperations = [
  'run.advance', 'run.phase', 'run.session', 'run.hydrate_costs', 'run.finalize_activity',
  'effect.reserve', 'effect.perform', 'effect.confirm',
  'job.tick', 'job.schedule', 'job.execute', 'job.draft_publish', 'job.sync',
  'provider.github.request', 'provider.azure.request', 'artifact_branch.cas',
  'merge.execute',
  'byoc.pairing', 'byoc.copilot_grant', 'byoc.gateway.spawn', 'byoc.gateway.restart', 'byoc.artifact.publish',
  'byoc.lease', 'byoc.token', 'byoc.mcp_call',
  'capability.operation', 'mcp.list_tools', 'capability.ai_generate',
  'auth.oauth', 'auth.device_flow', 'copilot.catalog', 'work_item.draft', 'work_item.draft_field',
  'repo.sync', 'repo.access_check', 'metadata.sync', 'attachment.upload', 'attachment.recheck',
  'desktop.sidecar.ipc',
] as const;
export type DomainOperation = typeof domainOperations[number];
const failedSpans = new WeakSet<object>();
const activeGitHubJobExecuteSpans = new WeakSet<object>();
const terminatedGitHubJobExecuteSpans = new WeakSet<object>();

export function withGitHubJobExecuteSpan<T>(
  attributes: Attributes,
  options: { links?: Link[] },
  work: (span: Span) => Promise<T>,
): Promise<T> {
  const safe = domainAttributes({
    ...attributes,
    'job.runtime': 'github_managed',
  });
  return trace.getTracer(domainScope).startActiveSpan(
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

export function domainAttributes(
  attributes: Attributes,
  options?: { forMetric?: boolean },
): Attributes {
  return sanitizeAttributes(attributes as Record<string, unknown>, options);
}

function addCount(name: string, attributes: Attributes = {}): void {
  metrics.getMeter(domainScope).createCounter(name).add(1, domainAttributes(attributes, { forMetric: true }));
}

export function recordRunStarted(mode: string): void {
  addCount('factory.run.started', { 'run.mode': mode });
}

export function recordRunTerminal(state: string, mode: string): void {
  const name = state === 'completed' ? 'factory.run.succeeded'
    : state === 'failed' ? 'factory.run.failed'
      : state === 'stopped' ? 'factory.run.stopped'
        : state === 'rejected' ? 'factory.run.rejected' : null;
  if (name) addCount(name, { 'run.mode': mode });
}

export function recordSessionStarted(role: string, mode: string): void {
  addCount('factory.run.session.started', { 'session.role': role, 'run.mode': mode });
}

export function recordSessionFinished(role: string, outcome: string, mode: string): void {
  addCount('factory.run.session.finished', {
    'session.role': role, 'session.outcome': outcome, 'run.mode': mode,
  });
}

export function recordActivityEvent(category: string, level: string, runtimeSource: string): void {
  addCount('factory.activity.events', {
    'activity.category': category,
    'activity.level': level,
    'activity.runtime_source': runtimeSource,
  });
}

export function recordActivityTierCapped(tier: string, runtimeSource: string): void {
  addCount('factory.activity.capped', {
    'activity.tier': tier,
    'activity.runtime_source': runtimeSource,
  });
}

export function recordJobStarted(runtime: 'github_managed' | 'factory_managed'): void {
  addCount('factory.job.started', { 'job.runtime': runtime });
}

export function recordJobFinished(
  outcome: 'succeeded' | 'failed' | 'needs_decision',
  runtime: 'github_managed' | 'factory_managed',
  durationSeconds: number,
  extraAttributes: Attributes = {},
): void {
  const meter = metrics.getMeter(domainScope);
  const metricAttributes = domainAttributes(
    { ...extraAttributes, 'job.outcome': outcome, 'job.runtime': runtime },
    { forMetric: true },
  );
  meter.createCounter('factory.job.executions').add(1, metricAttributes);
  meter.createHistogram('factory.job.execution.duration', { unit: 's' }).record(durationSeconds, metricAttributes);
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
    const span = trace.getTracer(domainScope).startSpan('job.execute', {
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

export function recordConflictAttempt(
  outcome: 'resolved' | 'failed',
  trigger: 'automatic' | 'owner',
  durationSeconds: number,
): void {
  const attributes = domainAttributes({
    'conflict.outcome': outcome,
    'conflict.trigger': trigger,
  }, { forMetric: true });
  const meter = metrics.getMeter(domainScope);
  meter.createCounter('factory.merge.conflict.attempts').add(1, attributes);
  meter.createHistogram('factory.merge.conflict.duration', { unit: 's' }).record(durationSeconds, attributes);
}

export function recordEffectOutcome(kind: string, state: string): void {
  addCount('factory.effect.outcomes', { 'effect.kind': kind, 'effect.state': state });
}

export function recordLocalToolCall(toolName: string, success: boolean): void {
  addCount('factory.local.tool.calls', {
    'session.tool_name': toolName,
    'session.tool_success': success,
  });
}

export function recordPermissionDecision(kind: string, decision: string): void {
  addCount('factory.local.permission.decisions', {
    'session.permission_kind': kind,
    'session.permission_decision': decision,
  });
}

export function recordLocalRetry(category: string): void {
  addCount('factory.local.retries', { 'session.failure_category': category });
}

export function recordCircuitBreak(category: string, code: string): void {
  addCount('factory.local.circuit_breaks', {
    'session.failure_category': category,
    'error.code': code,
  });
}

export function recordByocGatewayRestart(reasonCode: string): void {
  addCount('factory.byoc.gateway.restarts', {
    'reason.code': reasonCode,
  });
}

export function recordByocArtifactPublished(outcome: 'success' | 'failure'): void {
  addCount('factory.byoc.artifacts.published', { 'operation.outcome': outcome });
}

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

export function recordNetworkGuardBlock(reason: string): void {
  addCount('factory.capability.network_blocked', { 'reason.code': reason });
}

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

export function recordAuthFlow(provider: string, flowState: string): void {
  addCount('factory.auth.flows', {
    'auth.provider': provider,
    'auth.flow_state': flowState,
  });
}

export function markActiveDomainFailure(): void {
  const span = trace.getActiveSpan();
  if (!span) return;
  failedSpans.add(span);
  span.setAttribute('operation.outcome', 'failure');
  if (!getRecordedErrorInfo(span)) {
    span.setStatus({ code: SpanStatusCode.ERROR });
  }
}

const specializedDurationHistogram: Partial<Record<DomainOperation, string>> = {
  'run.phase': 'factory.run.phase.duration',
  'provider.github.request': 'factory.provider.request.duration',
  'provider.azure.request': 'factory.provider.request.duration',
  'mcp.list_tools': 'factory.mcp.probe.duration',
  'work_item.draft': 'factory.draft.duration',
  'work_item.draft_field': 'factory.draft.duration',
  'copilot.catalog': 'factory.copilot.catalog.duration',
  'repo.sync': 'factory.repo.sync.duration',
};

export function domainSyncOperation<T>(
  operation: DomainOperation,
  attributes: Attributes,
  work: () => T,
  logFailure = true,
): T {
  const safe = domainAttributes(attributes);
  return trace.getTracer(domainScope).startActiveSpan(operation, { attributes: safe }, (span) => {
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
      const meter = metrics.getMeter(domainScope);
      const duration = (performance.now() - start) / 1000;
      meter.createHistogram('factory.domain.duration', { unit: 's' }).record(duration, labels);
      const specialized = specializedDurationHistogram[operation];
      if (specialized) {
        meter.createHistogram(specialized, { unit: 's' }).record(duration, labels);
      }
      meter.createCounter('factory.domain.operations').add(1, labels);
      span.end();
    }
  });
}

export async function domainOperation<T>(
  operation: DomainOperation,
  attributes: Attributes,
  work: () => Promise<T>,
  failed: (result: T) => boolean | 'uncertain' = () => false,
  logFailure = true,
): Promise<T> {
  const safe = domainAttributes(attributes);
  return trace.getTracer(domainScope).startActiveSpan(operation, { attributes: safe }, async (span) => {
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
      const meter = metrics.getMeter(domainScope);
      const duration = (performance.now() - start) / 1000;
      meter.createHistogram('factory.domain.duration', { unit: 's' }).record(duration, labels);
      const specialized = specializedDurationHistogram[operation];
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
  const meter = metrics.getMeter(domainScope);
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
  const meter = metrics.getMeter(domainScope);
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
  const meter = metrics.getMeter(domainScope);
  if (byocRunnerMeters.has(meter)) return;
  byocRunnerMeters.add(meter);
  const connected = meter.createObservableGauge('factory.byoc.runners.connected');
  connected.addCallback((result) => {
    let total = 0;
    for (const reader of byocRunnerReaders) total += reader();
    result.observe(total);
  });
}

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
  const meter = metrics.getMeter(domainScope);
  if (metadataOutboxMeters.has(meter)) return;
  metadataOutboxMeters.add(meter);
  const depth = meter.createObservableGauge('factory.metadata.outbox.depth');
  depth.addCallback((result) => {
    let total = 0;
    for (const reader of metadataOutboxReaders) total += reader();
    result.observe(total);
  });
}

export function observeMetadataOutbox(read: CountReader): () => void {
  ensureMetadataOutboxGaugeRegistered();
  metadataOutboxReaders.add(read);
  return () => {
    metadataOutboxReaders.delete(read);
  };
}
