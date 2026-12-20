import type { TimerOptions } from 'node:timers';
import { vi } from 'vitest';

vi.mock('node:timers/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers/promises')>();
  return {
    ...actual,
    // Yield to I/O and let Node preserve AbortError, cause and ref semantics.
    setTimeout: <T = void>(_delay?: number, value?: T, options?: TimerOptions) =>
      actual.setImmediate<T>(value, options),
  };
});
