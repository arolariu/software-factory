import { metrics, SpanStatusCode, trace, type Attributes } from '@opentelemetry/api';
import { recordSafeFailure } from './errors.js';

export const domainScope = 'software-factory.domain';
export const domainOperations = [
  'run.advance', 'run.phase', 'run.session', 'job.schedule', 'job.execute',
  'provider.github.request', 'provider.azure.request', 'merge.execute',
] as const;
export type DomainOperation = typeof domainOperations[number];
const failedSpans = new WeakSet<object>();

const safeValues: Record<string, readonly string[]> = {
  'run.phase': [
    'planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge', 'resolving_conflicts',
    'ready_for_review', 'needs_attention', 'needs_auth', 'needs_recovery', 'stopping', 'completed',
    'rejected', 'stopped', 'failed', 'other',
  ],
  'run.mode': ['github_managed', 'factory_managed'],
  'operation.outcome': ['success', 'failure', 'uncertain'],
  'session.role': ['planner', 'implementer', 'reviewer', 'resolver'],
  'session.outcome': ['success', 'failure', 'cancelled'],
  'job.runtime': ['github_managed', 'factory_managed'],
  'job.outcome': ['succeeded', 'failed', 'needs_decision'],
  'conflict.outcome': ['resolved', 'failed'],
  'conflict.trigger': ['automatic', 'owner'],
};

export function domainAttributes(attributes: Attributes): Attributes {
  const safe: Attributes = {};
  for (const [key, allowed] of Object.entries(safeValues)) {
    const value = attributes[key];
    if (typeof value === 'string' && allowed.includes(value)) safe[key] = value;
  }
  const runId = attributes['run.id'];
  if (typeof runId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)) {
    safe['run.id'] = runId;
  }
  return safe;
}

function addCount(name: string, attributes: Attributes = {}): void {
  metrics.getMeter(domainScope).createCounter(name).add(1, domainAttributes(attributes));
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

export function recordJobStarted(runtime: 'github_managed' | 'factory_managed'): void {
  addCount('factory.job.started', { 'job.runtime': runtime });
}

export function recordJobFinished(
  outcome: 'succeeded' | 'failed' | 'needs_decision',
  runtime: 'github_managed' | 'factory_managed',
  durationSeconds: number,
): void {
  const meter = metrics.getMeter(domainScope);
  const attributes = domainAttributes({ 'job.outcome': outcome, 'job.runtime': runtime });
  meter.createCounter('factory.job.executions').add(1, attributes);
  meter.createHistogram('factory.job.execution.duration', { unit: 's' }).record(durationSeconds, attributes);
  if (runtime === 'github_managed') {
    const end = Date.now();
    const span = trace.getTracer(domainScope).startSpan('job.execute', {
      startTime: end - durationSeconds * 1000,
      attributes: { ...attributes, 'operation.outcome': outcome === 'succeeded' ? 'success' : 'failure' },
    });
    if (outcome !== 'succeeded') span.setStatus({ code: SpanStatusCode.ERROR });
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
  });
  const meter = metrics.getMeter(domainScope);
  meter.createCounter('factory.merge.conflict.attempts').add(1, attributes);
  meter.createHistogram('factory.merge.conflict.duration', { unit: 's' }).record(durationSeconds, attributes);
}

export function markActiveDomainFailure(): void {
  const span = trace.getActiveSpan();
  if (!span) return;
  failedSpans.add(span);
  span.setAttribute('operation.outcome', 'failure');
  span.setStatus({ code: SpanStatusCode.ERROR });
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
    const markFailure = (shouldLog = logFailure) => {
      outcome = 'failure';
      if (shouldLog) recordSafeFailure('DOMAIN_OPERATION_FAILED');
      else {
        span.recordException(new Error('INTERNAL_ERROR'));
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
    };
    try {
      const result = await work();
      const resultOutcome = failed(result);
      if (resultOutcome === 'uncertain') outcome = 'uncertain';
      else if (resultOutcome) markFailure(true);
      return result;
    } catch (error) {
      markFailure();
      throw error;
    } finally {
      if (failedSpans.has(span)) outcome = 'failure';
      span.setAttribute('operation.outcome', outcome);
      const { 'run.id': _runId, ...bounded } = safe;
      const labels = { ...bounded, 'operation.name': operation, 'operation.outcome': outcome };
      const meter = metrics.getMeter(domainScope);
      const duration = (performance.now() - start) / 1000;
      meter.createHistogram('factory.domain.duration', { unit: 's' }).record(duration, labels);
      if (operation === 'run.phase') {
        meter.createHistogram('factory.run.phase.duration', { unit: 's' }).record(duration, labels);
      } else if (operation === 'provider.github.request' || operation === 'provider.azure.request') {
        meter.createHistogram('factory.provider.request.duration', { unit: 's' }).record(duration, labels);
      }
      meter.createCounter('factory.domain.operations').add(1, labels);
      span.end();
    }
  });
}

export function observeScheduler(read: () => { queued: number; inFlight: number }): () => void {
  const meter = metrics.getMeter(domainScope);
  const queue = meter.createObservableGauge('factory.job.queue.depth');
  const inFlight = meter.createObservableGauge('factory.job.in_flight');
  const observeQueue = (result: { observe(value: number): void }) => result.observe(read().queued);
  const observeInFlight = (result: { observe(value: number): void }) => result.observe(read().inFlight);
  queue.addCallback(observeQueue);
  inFlight.addCallback(observeInFlight);
  return () => {
    queue.removeCallback(observeQueue);
    inFlight.removeCallback(observeInFlight);
  };
}
