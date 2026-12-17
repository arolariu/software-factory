import { defineConfig } from 'vitest/config';

const isolatedPatterns = [
  'src/server/main*.test.ts',
  'src/server/core/telemetry/**/*.test.ts',
  'src/server/core/copilot/runtime.test.ts',
  'src/server/core/composition/portal.test.ts',
  'src/server/core/composition/portal-hydration.test.ts',
  'src/server/slices/artifacts/attachments/service.test.ts',
  'src/server/slices/artifacts/routes.test.ts',
  'src/server/slices/artifacts/github/artifact-github.test.ts',
  'src/server/slices/identity/copilot-access.test.ts',
  'src/server/slices/runners/worker-artifacts.test.ts',
  'src/server/slices/runs/proofs/*.test.ts',
  'src/server/slices/runs/runtimes/factory-managed/windows-*.test.ts',
  'src/server/slices/settings/owner-rebind.test.ts',
  'src/server/slices/settings/vault-key.test.ts',
];

export default defineConfig({
  test: {
    pool: 'threads',
    maxWorkers: 8,
    testTimeout: 15_000,
    maxConcurrency: 4,
    projects: [
      {
        test: {
          name: 'isolated',
          pool: 'threads',
          isolate: true,
          testTimeout: 15_000,
          maxConcurrency: 4,
          include: isolatedPatterns,
          exclude: ['**/*.image.test.ts'],
        },
      },
      {
        test: {
          name: 'fast',
          pool: 'threads',
          isolate: false,
          testTimeout: 15_000,
          maxConcurrency: 4,
          include: ['src/{server,shared}/**/*.test.ts'],
          exclude: ['**/*.image.test.ts', ...isolatedPatterns],
        },
      },
    ],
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
