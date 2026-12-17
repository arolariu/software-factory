import { defineConfig } from 'vitest/config';

const ISOLATED_SERVER_TESTS = [
  'src/server/main.test.ts',
  'src/server/main-telemetry.test.ts',
  'src/server/core/app.test.ts',
  'src/server/core/composition/portal.test.ts',
  'src/server/core/composition/portal-hydration.test.ts',
  'src/server/core/composition/portal-routes.test.ts',
  'src/server/core/copilot/runtime.test.ts',
  'src/server/core/http/problems.test.ts',
  'src/server/core/persistence/open.test.ts',
  'src/server/core/provider/github-rest.test.ts',
  'src/server/core/telemetry/domain.test.ts',
  'src/server/core/telemetry/exporters.test.ts',
  'src/server/core/telemetry/fastify.test.ts',
  'src/server/core/telemetry/logger.test.ts',
  'src/server/core/telemetry/routes.test.ts',
  'src/server/core/telemetry/sdk.test.ts',
  'src/server/core/telemetry/sqlite.test.ts',
  'src/server/slices/artifacts/routes.test.ts',
  'src/server/slices/artifacts/attachments/service.test.ts',
  'src/server/slices/artifacts/github/artifact-github.test.ts',
  'src/server/slices/identity/copilot-access.test.ts',
  'src/server/slices/jobs/scheduler/scheduler.test.ts',
  'src/server/slices/repositories/access-checks.test.ts',
  'src/server/slices/repositories/adapters.test.ts',
  'src/server/slices/repositories/sync.test.ts',
  'src/server/slices/runners/worker-artifacts.test.ts',
  'src/server/slices/runs/activity/bus.test.ts',
  'src/server/slices/runs/activity/ingest.test.ts',
  'src/server/slices/runs/engine/engine.test.ts',
  'src/server/slices/runs/proofs/proof-steps.test.ts',
  'src/server/slices/runs/proofs/prove-team-runs.test.ts',
  'src/server/slices/runs/runtimes/factory-managed/git-exec.test.ts',
  'src/server/slices/runs/runtimes/factory-managed/sessions/local-sessions.test.ts',
  'src/server/slices/settings/authorization.test.ts',
  'src/server/slices/settings/desktop-sidecar.test.ts',
  'src/server/slices/settings/owner-rebind.test.ts',
];

const sharedTestOptions = {
  pool: 'threads' as const,
  testTimeout: 15_000,
  maxConcurrency: 4,
  setupFiles: ['./src/server/core/test-timers.test-helper.ts'],
};

export default defineConfig({
  test: {
    maxWorkers: 8,
    projects: [
      {
        test: {
          ...sharedTestOptions,
          name: 'server-isolated',
          isolate: true,
          include: ISOLATED_SERVER_TESTS,
          exclude: ['**/*.image.test.ts'],
        },
      },
      {
        test: {
          ...sharedTestOptions,
          name: 'server-fast',
          isolate: false,
          include: ['src/{server,shared}/**/*.test.ts'],
          exclude: ['**/*.image.test.ts', ...ISOLATED_SERVER_TESTS],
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
