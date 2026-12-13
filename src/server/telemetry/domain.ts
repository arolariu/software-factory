import { metrics, SpanStatusCode, trace, type Attributes } from '@opentelemetry/api';
import { recordSafeFailure } from './errors.js';

export const domainScope = 'software-factory.domain';
export const domainOperations = [
  'run.advance', 'run.phase', 'run.session', 'job.schedule', 'job.execute',
  'provider.github.request', 'provider.azure.request', 'merge.execute', 'merge.resolve',
] as const;
export type DomainOperation = typeof domainOperations[number];

export function domainAttributes(attributes: Attributes): Attributes {
  const safe: Attributes = {};
  const values: Record<string, readonly string[]> = {
    'run.phase': ['planning', 'working', 'resolving_conflicts', 'awaiting_approval', 'ready_for_review', 'other'],
    'operation.outcome': ['success', 'failure'],
  };
  for (const [key, allowed] of Object.entries(values)) {
    const value = attributes[key];
    if (typeof value === 'string' && allowed.includes(value)) safe[key] = value;
  }
  const runId = attributes['run.id'];
  if (typeof runId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)) {
    safe['run.id'] = runId;
  }
  return safe;
}

export async function domainOperation<T>(
  operation: DomainOperation,
  attributes: Attributes,
  work: () => Promise<T>,
  failed: (result: T) => boolean = () => false,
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
      if (failed(result)) markFailure(true);
      return result;
    } catch (error) {
      markFailure();
      throw error;
    } finally {
      if (operation !== 'run.advance') span.setAttribute('operation.outcome', outcome);
      const { 'run.id': _runId, ...bounded } = safe;
      const labels = {
        ...bounded, 'operation.name': operation,
        ...(operation !== 'run.advance' && { 'operation.outcome': outcome }),
      };
      const meter = metrics.getMeter(domainScope);
      meter.createHistogram('factory.domain.duration', { unit: 's' }).record((performance.now() - start) / 1000, labels);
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
