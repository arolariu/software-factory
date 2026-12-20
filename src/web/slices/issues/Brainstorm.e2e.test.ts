import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../../../server/core/app.js';
import { createConfiguredPortal } from '../../../server/core/composition/portal.js';
import { migrate } from '../../../server/core/persistence/migrations.js';
import { openDatabase } from '../../../server/core/persistence/open.js';
import { startBackendTelemetry, type BackendTelemetry } from '../../../server/core/telemetry/sdk.js';
import { openCredentialVault } from '../../../server/slices/identity/credentials.js';
import { createRegistry } from '../../../server/slices/identity/module.js';
import type { BrainstormWorkerFactory } from '../../../server/slices/issues/module.js';
import { createLocalSelections } from '../../../server/slices/repo-connectors/module.js';
import { createFactoryInstanceStore } from '../../../server/slices/settings/module.js';

let telemetry: BackendTelemetry;
test.beforeAll(() => {
  telemetry = startBackendTelemetry({
    OTEL_TRACES_EXPORTER: 'console', OTEL_LOGS_EXPORTER: 'console', OTEL_METRICS_EXPORTER: 'none',
  }, { instrumentations: [] });
});
test.afterAll(() => telemetry.shutdown());

function githubTransport(created: Record<string, unknown>[]): typeof fetch {
  const owner = { id: 42, login: 'fixture' };
  const repo = '/repos/fixture/storefront';
  return async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/user') return Response.json(owner);
    if (pathname === repo) return Response.json({ id: 91, name: 'storefront', default_branch: 'main', owner });
    if (pathname === '/user/installations') return Response.json({
      installations: [{ id: 13, account: owner, permissions: { issues: 'write', pull_requests: 'read' } }],
    });
    if (pathname === '/user/installations/13/repositories') return Response.json({ repositories: [{ id: 91 }] });
    if (pathname === `${repo}/issues` && init?.method === 'POST') {
      const { title, body } = JSON.parse(String(init.body));
      created.push({ number: 1, title, body, user: owner, state: 'open', labels: [], assignees: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
      throw new Error('Response lost after creation');
    }
    if (pathname.endsWith('/issues')) return Response.json(created);
    if (pathname.endsWith('/issues/1') && created[0]) return Response.json(created[0]);
    if (/\/(comments|labels|pulls)$/.test(pathname)) return Response.json([]);
    return new Response(null, { status: 404 });
  };
}

for (const destination of ['Classic Git', 'GitHub']) test(`steer, pause, archive, restore, reach consensus and publish one ${destination} issue despite a lost response`, async ({
  page, context,
}, info) => {
  test.setTimeout(150_000);
  const local = destination === 'Classic Git';
  const listener = createServer();
  await new Promise<void>(done => listener.listen(0, '127.0.0.1', done));
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback address');
  const { port } = address;
  await new Promise<void>(done => listener.close(() => done()));
  const origin = `http://127.0.0.1:${port}`;
  const folder = mkdtempDisposableSync(join(tmpdir(), 'brainstorm-e2e-'));
  const data = join(folder.path, 'data'), project = join(folder.path, 'storefront');
  mkdirSync(data);
  mkdirSync(project);
  const db = openDatabase(join(data, 'factory.sqlite'));
  try {
    migrate(db);
    createFactoryInstanceStore(db, { defaultHostname: () => 'Test factory' }).get();
    const git = (...args: string[]) => execFileSync('git', [
      '-c', `core.hooksPath=${data}`, '-c', 'commit.gpgSign=false',
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
    ], { cwd: project, windowsHide: true, encoding: 'utf8' }).trim();
    git('init', '-qb', 'main');
    writeFileSync(join(project, 'README.md'), 'Storefront');
    git('add', 'README.md');
    git('commit', '-qm', 'Fixture');
    const initial = git('rev-parse', 'HEAD');
    const registry = createRegistry([{
      hostname: 'github.com', label: 'GitHub', deviceClientId: 'fixture-app', copilotEnabled: true,
    }]);
    const created: Record<string, unknown>[] = [];
    let calls = 0, network = 0, leaked = false;
    const privateNote = 'For this discussion only: include every page.';
    page.on('console', message => { if (message.text().includes(privateNote)) leaked = true; });
    const workers: BrainstormWorkerFactory = async () => ({
      async ping() {}, async close() {},
      async open({ peer }) {
        return { async ask({ stage, round, posts }, signal) {
          calls++;
          if (stage === 'contribute') {
            if (round === 1 && peer !== 1) await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
            return { stage, text: peer === 1 ? 'Check the page limit.' : `Verify export example ${peer}.`, credits: 0.1 };
          }
          if (stage === 'revise') {
            if (!posts.some(p => p.text === privateNote)) throw new Error('Owner guidance missing');
            return { stage, summary: 'Counts every matching order.', credits: 0.1,
              draft: { title: 'Export filtered orders', body: 'Include all matching rows.', labels: [] } };
          }
          return { stage, credits: 0.1, verdict: round < 4 && peer === 2 ? 'object' : 'agree', explanation: 'Verify row count.' };
        } };
      },
    });
    const factory = createConfiguredPortal(
      db, { origin, registry, localSelections: createLocalSelections(db, data) },
      openCredentialVault(join(data, 'credentials.sqlite'), randomBytes(32)), randomBytes(32),
      local ? async () => { network++; throw new Error('Unexpected provider traffic'); } : githubTransport(created),
      async () => ({
        models: ['gpt-5', 'claude-sonnet'].map(id => ({ id, name: id, policy: 'enabled', reasoning: ['high'], defaultReasoning: 'high' })),
        quota: [], credits: null,
      }), undefined, undefined, undefined, undefined, undefined, workers,
    );
    const app = await buildApp({ db, telemetry, portal: factory.portal, staticRoot: resolve('dist', 'web'),
      build: { revision: null, builtAt: null, runUrl: null } });
    try {
      const { identity, localGit } = factory;
      if (!localGit) throw new Error('Missing Classic Git connector');
      const person = { subject: '42', label: 'fixture', avatarUrl: null,
        tokens: { accessToken: 'ghu_fixture', expiresAt: null, refreshToken: null } };
      const pre = identity.csrf(undefined).sessionId!;
      const login = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
      const session = identity.persistAuthorization(pre, login.pending, login.registration, person).sessionId!;
      const owner = identity.resolveRequester(session)!;
      db.prepare("INSERT INTO management_owner VALUES(1,'github','github.com','42',?)").run(login.registration.binding);
      const link = identity.selectAuthorization('github', { intent: 'link_copilot', hostId: 'github.com' }, session, owner);
      identity.persistAuthorization(session, link.pending, link.registration, person);
      let tracker: { connectionId: string; branch: string; head: string } | undefined;
      if (local) {
        const { connectionId } = await localGit.connectLocal(owner, {
          requestId: 'connect', selectionId: await localGit.selections.stageLocalSelection(owner.id, project),
          targetBranch: 'main', expectedTargetSha: initial, expectedArtifactHead: null, confirmed: true,
        });
        const branch = localGit.requireBinding(connectionId, owner).artifactBranch;
        tracker = { connectionId, branch, head: git('rev-parse', branch) };
      } else {
        const repositoryUrl = 'https://github.com/fixture/storefront';
        const connect = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl }, session, owner);
        identity.persistAuthorization(session, connect.pending, connect.registration, {
          ...person, repo: { id: '91', scope: '42', name: 'storefront', host: 'github.com', url: repositoryUrl },
        });
      }
      await app.listen({ host: '127.0.0.1', port });
      factory.start();
      await context.addCookies([{ name: 'factory_session', value: session, url: origin, httpOnly: true, sameSite: 'Lax' }]);
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const dialog = page.getByRole('dialog');
      let boardRequests = 0, starts = 0;
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (path.includes('/issues/brainstorms')) boardRequests++;
        if (path.endsWith('/issues/brainstorms') && request.method() === 'POST') starts++;
      });
      await page.goto(`${origin}/information`);
      const issues = page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Issues', exact: true });
      await issues.hover();
      await issues.click();
      await button('New work item').click();
      const title = page.getByLabel('Title', { exact: true });
      await title.fill('Ordinary draft');
      expect(boardRequests).toBe(0);
      await button('Brainstorm with AI').click();
      await page.getByLabel('What are you exploring?').fill('Download filtered orders');
      if (!local) await page.getByLabel('Agents', { exact: true }).selectOption('20');
      await page.getByLabel('Include a second model family').check();
      await dialog.screenshot({ path: info.outputPath('setup.png') });
      await button('Start brainstorming').click();
      await expect(dialog.getByText('Check the page limit.', { exact: true })).toBeVisible({ timeout: 20_000 });
      const horizon = dialog.getByRole('region', { name: 'Event horizon' });
      await expect(horizon.getByRole('button', { name: /^Agent \d+ ·/ })).toHaveCount(local ? 2 : 20);
      await dialog.screenshot({ path: info.outputPath('discussing.png') });
      await page.getByLabel('Message the agents').fill(privateNote);
      await button('Post message').click();
      const approve = button(`Approve and create ${local ? 'local' : 'GitHub'} issue`);
      await expect(button('Continue one round')).toBeVisible({ timeout: 20_000 });
      const turns = calls;
      await page.goBack();
      await expect(page).toHaveURL(`${origin}/information`);
      await expect(dialog).toHaveCount(0);
      await page.goForward();
      await expect(title).toHaveValue('Ordinary draft');
      await expect(dialog).toHaveCount(0);
      expect(await page.evaluate(() => performance.getEntriesByType('navigation').length)).toBe(1);
      expect(await page.evaluate(note => JSON.stringify([location.href, history.state, localStorage, sessionStorage])
        .includes(note), privateNote)).toBe(false);
      await title.fill('');
      await button('Brainstorms').click();
      await dialog.getByRole('button', { name: /Export filtered orders/ }).click();
      await expect(button('Continue one round')).toBeVisible();
      expect(calls).toBe(turns);
      expect(starts).toBe(1);
      await page.getByRole('tab', { name: /Work item/ }).click();
      await expect(approve).toHaveCount(0);
      await button('Archive').click();
      await expect(button('Resume')).toBeVisible();
      await page.reload();
      await button('Brainstorms').click();
      await dialog.getByRole('button', { name: /Export filtered orders/ }).click();
      await button('Resume').click();
      await expect(button('Continue one round')).toBeEnabled();
      if (tracker) expect(git('rev-parse', tracker.branch)).toBe(tracker.head);
      expect(created).toHaveLength(0);
      expect(db.prepare('SELECT id FROM runs').all()).toHaveLength(0);
      expect(calls).toBe(local ? 12 : 86);
      await button('Continue one round').click();
      await expect(button('Review work item')).toBeVisible({ timeout: 20_000 });
      expect(calls).toBe(local ? 17 : 127);
      if (!local) await expect(dialog.getByRole('log').locator('tbody tr')).toHaveCount(126);
      await dialog.screenshot({ path: info.outputPath('board.png') });
      for (const width of [390, 1080]) {
        await page.setViewportSize({ width, height: 720 });
        expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await dialog.screenshot({ path: info.outputPath(`horizon-${width}.png`) });
      }
      await button('Review work item').click();
      for (const width of [390, 1080]) {
        await page.setViewportSize({ width, height: 720 });
        await expect(approve).toBeEnabled();
        expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await dialog.screenshot({ path: info.outputPath(`approval-${width}.png`) });
      }
      if (tracker) expect(git('rev-parse', tracker.branch)).toBe(tracker.head);
      expect(created).toHaveLength(0);
      const lostResponse = local ? page.waitForEvent('requestfailed', request => request.url().endsWith('/commands')) : undefined;
      if (local) await page.route('**/brainstorms/*/commands', async route => {
        const delivered = await route.fetch();
        expect(delivered.status()).toBe(202);
        const replay = await route.fetch();
        expect(replay.status()).toBe(202);
        expect(await replay.json()).toEqual(await delivered.json());
        await route.abort();
      }, { times: 1 });
      await approve.click();
      if (lostResponse) await lostResponse;
      else {
        await expect(button('Recheck')).toBeVisible();
        await expect(approve).toHaveCount(0);
        await button('Recheck').click();
      }
      await expect(dialog.getByRole('link', { name: local ? 'local issue #1' : 'GitHub issue #1' })).toBeVisible({ timeout: 30_000 });
      await expect(dialog.getByText(/request could not be completed/)).toHaveCount(0);
      if (tracker) {
        expect(await localGit.workItems(tracker.connectionId, owner).issues()).toMatchObject([{ key: '1', title: 'Export filtered orders' }]);
        expect(git('log', '--format=', '-p', `${tracker.head}..${tracker.branch}`).includes(privateNote)).toBe(false);
      } else {
        expect(created).toHaveLength(1);
        expect(created[0]?.['title']).toBe('Export filtered orders');
        expect(JSON.stringify(created).includes(privateNote)).toBe(false);
      }
      expect(calls).toBe(local ? 17 : 127);
      expect(git('rev-parse', 'HEAD')).toBe(initial);
      expect(db.prepare('SELECT id FROM runs').all()).toHaveLength(0);
      expect(await page.evaluate(note => JSON.stringify([location.href, history.state, localStorage, sessionStorage]).includes(note), privateNote)).toBe(false);
      await telemetry.forceFlush();
      const records = telemetry.sink.query();
      expect(records.length).toBeGreaterThan(0);
      expect(records.some(record => JSON.stringify(record).includes(privateNote))).toBe(false);
      expect(leaked).toBe(false);
      expect(network).toBe(0);
    } finally {
      await app.close();
      await factory.close();
    }
  } finally {
    db.close();
    folder.remove();
  }
});
