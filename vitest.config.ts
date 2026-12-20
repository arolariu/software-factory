import { defineConfig } from 'vitest/config';

// Isolate fixtures in workers only. Vitest locates its shared report lock in the parent's tmpdir.
const scratch = process.env['SF_COVERAGE_TMP'];

export default defineConfig({
  tsconfig: './tsconfig.test.json',
  test: {
    ...(scratch && { env: { TMP: scratch, TEMP: scratch, TMPDIR: scratch } }),
    pool: 'threads',
    isolate: true,
    maxWorkers: 8,
    testTimeout: 15_000,
    maxConcurrency: 4,
    setupFiles: ['./src/server/core/test-timers.test-helper.ts'],
    deps: {
      optimizer: {
        ssr: { enabled: true, include: ['typebox', 'typebox/value', 'typebox/schema', 'typebox/compile'] },
      },
    },
    include: ['src/{server,shared}/**/*.test.ts'],
    exclude: ['**/*.image.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/{server,shared}/**/*.ts'],
      exclude: ['**/*.test.ts', '**/*.test-helper.ts'],
      reportsDirectory: 'coverage/server',
      reporter: ['text', 'json-summary'],
      thresholds: { lines: 95, statements: 95, functions: 95, branches: 95 },
    },
  },
});
