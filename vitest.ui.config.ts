import { sveltekit } from '@sveltejs/kit/vite';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [sveltekit({ files: { src: 'src/web' }, appDir: 'assets' })],
  optimizeDeps: { include: ['mermaid', '@opentelemetry/api', '@opentelemetry/resources', '@opentelemetry/sdk-trace'] },
  test: {
    testTimeout: 60_000,
    hookTimeout: 60_000,
    setupFiles: ['./src/web/shell/test-fonts.test-helper.ts', './src/web/shell/test-resize.test-helper.ts'],
    include: ['src/web/**/*.test.ts'],
    exclude: ['**/*.e2e.test.ts'],
    browser: {
      enabled: true,
      headless: true,
      // Linux otherwise rounds each letter to whole pixels, so text wraps earlier there.
      provider: playwright({ launchOptions: { args: ['--font-render-hinting=none'] } }),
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
