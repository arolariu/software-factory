import { execFileSync } from 'node:child_process';
import { defineConfig } from '@playwright/test';

const externalBaseUrl = process.env['FACTORY_SMOKE_URL'];

function resolvePlaywrightPort(): string {
  const existing = process.env['FACTORY_PLAYWRIGHT_PORT'];
  if (existing) {
    if (!/^[1-9]\d{0,4}$/.test(existing) || Number(existing) > 65535) {
      throw new Error('FACTORY_PLAYWRIGHT_PORT must be a TCP port from 1 to 65535.');
    }
    return existing;
  }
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

const baseURL = externalBaseUrl || `http://127.0.0.1:${resolvePlaywrightPort()}`;

export default defineConfig({
  testDir: './src/web',
  testMatch: '**/*.e2e.test.ts',
  timeout: 60_000,
  // A stray test.only would otherwise turn the check green after one test.
  forbidOnly: !!process.env['CI'],
  use: {
    baseURL,
    viewport: { width: 1080, height: 720 },
  },
  // Playwright force-kills webServer commands on Windows, bypassing directory cleanup.
  ...(!externalBaseUrl && { globalSetup: './scripts/playwright-webserver.mjs' }),
});
