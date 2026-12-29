import { expect, freePort, test } from '../../shell/e2e.test-helper.js';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../../../server/core/app.js';
import { openManagementRuntime } from '../../../server/core/composition/management-runtime.js';
import { migrate } from '../../../server/core/persistence/migrations.js';
import { openDatabase } from '../../../server/core/persistence/open.js';
import { sha256Hex } from '../../../server/core/security/digest.js';
import { createRegistry } from '../../../server/slices/identity/module.js';
import { registerLocalRepository } from '../../../server/slices/repo-connectors/module.js';
import { createFactoryInstanceStore } from '../../../server/slices/settings/module.js';

test('connects a registered Classic Git project, publishes a discussion and leaves the checkout untouched', async ({
  page, context,
}, testInfo) => {
  test.setTimeout(150_000);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const folder = mkdtempSync(join(tmpdir(), 'factory-classic-'));
  const data = join(folder, 'data');
  const project = join(folder, 'catalog');
  mkdirSync(data);
  mkdirSync(project);
  const db = openDatabase(join(data, 'factory.sqlite'));
  try {
    migrate(db);
    createFactoryInstanceStore(db, { defaultHostname: () => 'Test factory' }).get();
    const git = (...args: string[]) => execFileSync('git', ['-c', `core.hooksPath=${data}`, '-c', 'commit.gpgSign=false',
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: project, windowsHide: true, encoding: 'utf8' }).trim();
    git('init', '-qb', 'main');
    const file = join(project, 'README.md');
    writeFileSync(file, 'Committed text');
    git('add', 'README.md');
    git('commit', '-qm', 'Initial commit');
    const initial = git('rev-parse', 'HEAD');
    writeFileSync(file, 'Unpublished edits');
    const client = 'fixture-app';
    const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: client }])
      .registration('github.com', 'portal').binding;
    const session = randomUUID();
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO identities(id,user_id,provider,issuer,subject,login,display_name)
        VALUES ('actor','owner','github','portal:github.com','42','fixture','Factory owner')`);
    db.prepare("INSERT INTO management_owner VALUES(1,'github','github.com','42',?)").run(binding);
    let hostedCalls = 0;
    const management = openManagementRuntime(db, data, { publicOrigin: origin, githubClientId: client },
      async () => { hostedCalls++; throw new Error('No provider request expected'); });
    db.prepare(`INSERT INTO delegated_grants(id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('portal','owner','actor','github.com','portal',?,'unused')`).run(binding);
    db.prepare("INSERT INTO portal_sessions VALUES (?,?,'owner','actor','github.com',?,?)")
      .run(sha256Hex(session), randomUUID(), binding, Date.now() + 300_000);
    const app = await buildApp({ db, management, portal: management.portal, staticRoot: resolve('dist', 'web'),
      build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null } });
    try {
      await app.listen({ host: '127.0.0.1', port });
      management.start();
      await registerLocalRepository(data, project);
      await context.addCookies([{ name: 'factory_session', value: session, url: origin, httpOnly: true, sameSite: 'Lax' }]);
      await page.goto(`${origin}/settings`);
      await page.getByRole('button', { name: 'Classic Git', exact: true }).click();
      await page.getByRole('combobox', { name: 'Registered repository' }).selectOption({ label: 'catalog' });
      const confirm = page.getByRole('button', { name: 'Connect Classic Git' });
      await expect(confirm).toBeEnabled({ timeout: 15_000 });
      const tracker = 'software-factory-artifacts-fixture';
      await expect(page.getByText(tracker)).toBeVisible();
      await expect(page.locator('body')).not.toContainText(folder);
      expect(git('branch', '--format=%(refname:short)')).toBe('main');
      for (const width of [1080, 390]) {
        await page.setViewportSize({ width, height: 720 });
        await confirm.scrollIntoViewIfNeeded();
        expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
        await page.screenshot({ path: testInfo.outputPath(`connection-${width}.png`) });
      }
      await page.setViewportSize({ width: 1080, height: 720 });
      await confirm.click();
      await expect(page.getByRole('button', { name: 'Reconnect catalog' })).toBeVisible({ timeout: 15_000 });
      await page.goto(`${origin}/issues`);
      await page.getByRole('button', { name: 'New work item' }).click();
      await page.getByLabel('Title', { exact: true }).fill('Document the output');
      await page.getByLabel('Description (Markdown)').fill('Include a short example.');
      await page.getByRole('textbox', { name: 'New label' }).fill('docs');
      await page.getByRole('button', { name: 'Add label' }).click();
      const labels = page.getByRole('group', { name: 'Labels (optional)' });
      await expect(labels.getByRole('checkbox', { name: 'docs', exact: true })).toBeChecked();
      for (const width of [390, 1080]) {
        await page.setViewportSize({ width, height: 720 });
        await expect(labels.getByRole('button', { name: 'Add label' })).toBeVisible();
        expect(await labels.evaluate((node) => node.getBoundingClientRect().right <= innerWidth)).toBe(true);
        await labels.screenshot({ path: testInfo.outputPath(`labels-${width}.png`) });
      }
      await page.getByRole('button', { name: 'Create work item', exact: true }).click();
      await expect(page.getByText('Include a short example.', { exact: true })).toBeVisible({ timeout: 15_000 });
      const issue = JSON.parse(git('show', `${tracker}:work-items/1.json`));
      expect(issue).toMatchObject({ key: '1', revision: 1, body: 'Include a short example.', labels: ['docs'] });
      await page.getByLabel('Add a comment').fill('Cover the empty case too.');
      const comment = page.waitForResponse((response) => response.url().endsWith('/issues/1/comments'));
      await page.getByRole('button', { name: 'Post comment' }).click();
      expect((await comment).status()).toBe(204);
      await expect(page.getByRole('button', { name: 'Document the output' })).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByText('Cover the empty case too.', { exact: true })).toBeVisible({ timeout: 15_000 });
      await page.screenshot({ path: testInfo.outputPath('discussion.png') });
      await page.getByRole('button', { name: 'Close issue', exact: true }).click();
      await page.getByRole('button', { name: 'Confirm close' }).click();
      await expect(page.getByText(/Closed work item #1/)).toBeVisible({ timeout: 15_000 });
      expect(JSON.parse(git('show', `${tracker}:work-items/1.json`))).toMatchObject({ revision: 3, closedAt: expect.any(String) });
      await page.getByRole('button', { name: 'Closed', exact: true }).click();
      await page.getByRole('button', { name: 'Document the output' }).click();
      await page.getByRole('button', { name: 'Reopen issue', exact: true }).click();
      await page.getByRole('button', { name: 'Confirm reopen' }).click();
      await expect.poll(() => JSON.parse(git('show', `${tracker}:work-items/1.json`)), { timeout: 15_000 })
        .toMatchObject({ revision: 4, closedAt: null, nextComment: 2, labels: ['docs'] });
      expect(git('rev-parse', 'HEAD')).toBe(initial);
      expect(git('branch', '--show-current')).toBe('main');
      expect(readFileSync(file, 'utf8')).toBe('Unpublished edits');
      // Wait for the reopen receipt and its Sync before the fixture takes the Git index lock.
      await expect(page.getByRole('button', { name: 'Confirm reopen' })).not.toBeVisible();
      await expect.poll(() => db.prepare("SELECT count(*) FROM repository_sync WHERE state IN ('queued','running')").pluck().get(),
        { timeout: 15_000 }).toBe(0);
      git('checkout', '-qb', 'topic');
      writeFileSync(join(project, 'example.txt'), 'Proposed example\n');
      git('add', 'example.txt');
      git('commit', '-qm', 'Add example');
      const topic = git('rev-parse', 'HEAD');
      const refs = git('show-ref');
      db.exec("UPDATE repository_sources SET fetched_at=fetched_at-301000 WHERE source='pull_requests'");
      await page.goto(`${origin}/pull-requests`);
      await expect.poll(() => db.prepare('SELECT state FROM repository_sync WHERE snapshot_only=1').pluck().get(),
        { timeout: 20_000 }).toBe('completed');
      expect(git('show-ref')).toBe(refs);
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await button('New pull request').click();
      await page.getByLabel('Source branch').selectOption('topic');
      await page.getByLabel('PR title').fill('Add an example');
      await page.getByLabel('Create as draft').check();
      await button('Create pull request').click();
      await expect(button('Add an example')).toBeVisible({ timeout: 30_000 });
      await button('Add an example').click();
      await button('Review changes').click();
      await expect(page.getByText(/\+Proposed example/)).toBeVisible({ timeout: 15_000 });
      await button('Mark ready').click();
      await button('Merge pull request').click({ timeout: 20_000 });
      expect(git('rev-parse', 'main')).toBe(initial);
      await page.screenshot({ path: testInfo.outputPath('standalone-review.png') });
      await button('Confirm merge').click();
      await expect.poll(() => git('rev-parse', 'main'), { timeout: 30_000 }).not.toBe(initial);
      expect(git('rev-list', '--parents', '-1', 'main')).toBe(`${git('rev-parse', 'main')} ${initial} ${topic}`);
      expect(git('rev-parse', 'HEAD')).toBe(topic);
      expect(readFileSync(file, 'utf8')).toBe('Unpublished edits');
      expect(JSON.parse(git('show', `${tracker}:pull-requests/1.json`))).toMatchObject({ state: 'merged', kind: 'standalone' });
      expect(hostedCalls).toBe(0);
    } finally {
      await app.close();
      await management.close();
    }
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true, maxRetries: 4 });
  }
});
