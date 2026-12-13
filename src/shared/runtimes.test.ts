import { expect, expectTypeOf, it } from 'vitest';
import { jobRuntimes } from './jobs-schema.js';
import { normalizeRuntime, runtimes, type Runtime } from './runtimes.js';

it('defines the canonical managed runtimes and preserves the jobs alias', () => {
  expect(runtimes).toEqual(['byoc', 'factory_managed', 'github_managed']);
  expect(jobRuntimes).toBe(runtimes);
  expectTypeOf<Runtime>().toEqualTypeOf<'github_managed' | 'factory_managed' | 'byoc'>();
});

it.each(runtimes)('normalizes %s to its canonical runtime', (runtime) => {
  expect(normalizeRuntime(runtime)).toBe(runtime);
});

it.each([undefined, null, '', 'unknown', 'github-cloud', 42, {}])(
  'normalizes missing or unknown input to null',
  (value) => {
    expect(normalizeRuntime(value)).toBeNull();
  },
);
