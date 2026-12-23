import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  tsconfig: './tsconfig.test.json',
  test: {
    pool: 'threads',
    isolate: true,
    maxWorkers: Math.min(8, availableParallelism()),
    testTimeout: 60_000,
    hookTimeout: 60_000,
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
