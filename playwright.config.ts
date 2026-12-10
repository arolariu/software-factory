import { defineConfig } from '@playwright/test';

const externalBaseUrl = process.env['FACTORY_SMOKE_URL'];

export default defineConfig({
  testDir: './src/web',
  testMatch: '**/*.e2e.test.ts',
  use: {
    baseURL: externalBaseUrl ?? 'http://127.0.0.1:3000',
    viewport: { width: 1080, height: 720 },
  },
  ...(!externalBaseUrl && {
    webServer: {
      command: 'node dist/server/main.js',
      url: 'http://127.0.0.1:3000/healthz',
      reuseExistingServer: true,
      timeout: 120_000,
    },
  }),
});
