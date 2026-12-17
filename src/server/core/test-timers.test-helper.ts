import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { afterAll, vi } from 'vitest';

vi.mock('node:timers/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers/promises')>();
  return {
    ...actual,
    setTimeout: async <T = void>(
      _delay?: number,
      value?: T,
      options?: { signal?: AbortSignal | undefined },
    ): Promise<T> => {
      options?.signal?.throwIfAborted();
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      options?.signal?.throwIfAborted();
      return value as T;
    },
  };
});

afterAll(() => {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
});
