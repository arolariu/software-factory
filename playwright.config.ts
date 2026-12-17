import { execFileSync } from 'node:child_process';
import { defineConfig } from '@playwright/test';

const externalBaseUrl = process.env['FACTORY_SMOKE_URL'];

function resolvePlaywrightPort(): string {
  const existing = process.env['FACTORY_PLAYWRIGHT_PORT'];
  if (existing) return existing;
  const allocated = execFileSync(
    process.execPath,
    [
      '-e',
      'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close();});',
    ],
    { encoding: 'utf8' },
  ).trim();
  process.env['FACTORY_PLAYWRIGHT_PORT'] = allocated;
  return allocated;
}

const localPort = externalBaseUrl ? undefined : resolvePlaywrightPort();
const localOrigin = localPort ? `http://127.0.0.1:${localPort}` : undefined;

export default defineConfig({
  testDir: './src/web',
  testMatch: '**/*.e2e.test.ts',
  use: {
    baseURL: externalBaseUrl ?? localOrigin!,
    viewport: { width: 1080, height: 720 },
  },
  ...(!externalBaseUrl && {
    webServer: {
      command: `node scripts/playwright-webserver.mjs ${localPort}`,
      url: `${localOrigin}/healthz`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  }),
});
