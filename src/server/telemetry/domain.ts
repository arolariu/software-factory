import { metrics, trace, type Attributes } from '@opentelemetry/api';
import { recordSafeFailure } from './errors.js';

export const domainScope = 'software-factory.domain';
export const domainOperations = [
  'run.advance', 'run.phase', 'run.session', 'job.schedule', 'job.execute',
  'provider.github.request', 'provider.azure.request', 'merge.execute', 'merge.resolve',
] as const;
export type DomainOperation = typeof domainOperations[number];

const meter = metrics.getMeter(domainScope);
const duration = meter.createHistogram('factory.domain.duration', { unit: 's' });
const completed = meter.createCounter('factory.domain.operations');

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
  return safe;
}

export async function domainOperation<T>(
  operation: DomainOperation,
  attributes: Attributes,
  work: () => Promise<T>,
): Promise<T> {
  const safe = domainAttributes(attributes);
  return trace.getTracer(domainScope).startActiveSpan(operation, { attributes: safe }, async (span) => {
    const start = performance.now();
    let outcome = 'success';
    try {
      return await work();
    } catch (error) {
      outcome = 'failure';
      recordSafeFailure('DOMAIN_OPERATION_FAILED');
      throw error;
    } finally {
      span.setAttribute('operation.outcome', outcome);
      const labels = { ...safe, 'operation.name': operation, 'operation.outcome': outcome };
      duration.record((performance.now() - start) / 1000, labels);
      completed.add(1, labels);
      span.end();
    }
  });
}
