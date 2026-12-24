import { expect, test } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../../../server/core/app.js';
import { openManagementRuntime } from '../../../server/core/composition/management-runtime.js';
import { migrate } from '../../../server/core/persistence/migrations.js';
import { openDatabase } from '../../../server/core/persistence/open.js';

// What GitHub answers, for an owner who approves right away.
const github: Record<string, object> = {
  'https://github.com/login/device/code': {
    device_code: 'private-device', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5,
  },
  'https://github.com/login/oauth/access_token': {
    access_token: 'ghu_fixture', refresh_token: 'fixture-refresh', token_type: 'bearer', expires_in: 3600,
  },
  'https://api.github.com/user': { id: 42, login: 'owner' },
};

test('pairs a new factory, signs in with GitHub, saves a setting and signs out', async ({ page }) => {
  const listener = createServer().listen(0, '127.0.0.1');
  await new Promise((done) => listener.once('listening', done));
  const { port } = listener.address() as { port: number };
  await new Promise((done) => listener.close(done));
  const origin = `http://127.0.0.1:${port}`;

  const root = mkdtempSync(join(tmpdir(), 'factory-sign-in-e2e-'));
  const db = openDatabase(join(root, 'factory.sqlite'));
  migrate(db);
  const management = openManagementRuntime(db, root, { publicOrigin: origin, githubClientId: 'factory-client' }, async (input) => {
    const reply = github[String(input)];
    return reply ? Response.json(reply) : new Response(null, { status: 404 });
  });
  const app = await buildApp({
    db, management, portal: management.portal, staticRoot: resolve('dist/web'), build: { revision: null, builtAt: null, runUrl: null },
  });
  try {
    await app.listen({ host: '127.0.0.1', port });
    await page.goto(`${origin}/settings`);
    await page.getByLabel('Host pairing code').fill(management.setup.issueCode().code);
    await page.getByRole('button', { name: 'Pair this browser' }).click();
    await page.getByRole('button', { name: 'Sign in with GitHub' }).click();
    await expect(page.getByText('ABCD-EFGH')).toBeVisible();

    // Ask GitHub now instead of waiting for the next poll.
    db.exec('UPDATE management_flows SET next_poll = 0');
    await management.authorization!.pollNext();
    await page.getByRole('button', { name: 'Check approval' }).click();
    const account = page.getByRole('button', { name: 'Account: owner' });
    await expect(account).toBeVisible();

    const refused: string[] = [];
    page.on('response', (response) => {
      if (response.status() >= 400) refused.push(`${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`);
    });

    const runtimes = page.getByRole('tab', { name: 'Managed Runtimes' });
    await runtimes.click();
    await page.getByRole('tab', { name: 'Factory', exact: true }).click();
    await page.getByLabel('Device name').fill('Office');
    await page.getByRole('button', { name: 'Save team runs' }).click();
    await expect(runtimes).toContainText('Office');
    expect(refused).toEqual([]);

    await account.click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect((await page.request.get(`${origin}/api/me`)).status()).toBe(401);
  } finally {
    await app.close();
    await management.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
