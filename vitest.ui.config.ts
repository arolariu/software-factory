import { sveltekit } from '@sveltejs/kit/vite';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  cacheDir: 'node_modules/.vite-ui',
  plugins: [sveltekit({ files: { src: 'src/web' }, appDir: 'assets' })],
  optimizeDeps: { include: ['mermaid', '@opentelemetry/api', '@opentelemetry/resources', '@opentelemetry/sdk-trace'] },
  test: {
    fsModuleCachePath: 'node_modules/.vitest-cache-ui',
    include: ['src/web/**/*.test.ts'],
    exclude: ['**/*.e2e.test.ts'],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: 'chromium' }],
    },
    coverage: {
      provider: 'v8',
      include: ['src/web/**/*.{ts,svelte}'],
      exclude: ['**/*.test.ts', '**/*.test-helper.ts', '**/*.e2e.test.ts'],
      reportsDirectory: 'coverage/ui',
      reporter: ['text', 'json-summary'],
      thresholds: { lines: 95, statements: 95, functions: 95, branches: 95 },
    },
  },
});
