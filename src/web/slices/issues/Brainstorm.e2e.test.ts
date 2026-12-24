import { expect, test } from '../../shell/e2e.test-helper.js';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../../../server/core/app.js';
import { createConfiguredPortal } from '../../../server/core/composition/portal.js';
import { ApiFailure } from '../../../server/core/http/problems.js';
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

for (const [destination, agents] of [['Classic Git', 2], ['Classic Git', 5], ['GitHub', 20]] as const)
test(`recover a ${agents}-agent draft, review the recap and publish one ${destination} issue despite a lost response`, async ({
  page, context,
}, info) => {
  test.setTimeout(150_000);
  page.setDefaultTimeout(15_000);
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
    const calls: string[] = [];
    let network = 0, leaked = false, timeoutWriter = true;
    const privateNote = 'For this discussion only: include every page.';
    page.on('console', message => { if (message.text().includes(privateNote)) leaked = true; });
    const workers: BrainstormWorkerFactory = async () => ({
      async ping() {}, async close() {},
      async open({ peer }) {
        return { async ask({ stage, round, posts }, signal) {
          calls.push(`${round}:${stage}:${peer}`);
          if (stage === 'contribute') {
            if (round === 1 && peer !== 1) await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
            return { stage, text: peer === 1 ? 'Check the page limit.' : `Verify export example ${peer}.`, credits: 0.1 };
          }
          if (stage === 'revise') {
            if (!posts.some(p => p.text === privateNote)) throw new Error('Owner guidance missing');
            if (round === 3 && timeoutWriter) {
              timeoutWriter = false;
              throw new ApiFailure('DRAFT_TIMEOUT');
            }
            return { stage, summary: 'Counts every matching order.', credits: 0.1,
              draft: { title: 'Export filtered orders', body: 'Include all matching rows.', labels: [] } };
          }
          const blocked = peer === 2 && (round === 2 || (!local && round === 3));
          return { stage, credits: 0.1, verdict: blocked ? 'object' : 'agree', explanation: 'Verify row count.' };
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
      }), undefined, undefined, undefined, undefined, workers,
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
      if (tracker) {
        const repos = factory.portal.slices.repositories;
        const sync = await repos.sync(owner, tracker.connectionId, { provisionArtifactBranch: false });
        await expect.poll(async () => (await repos.read(owner, sync.operationId)).state, { timeout: 20_000 }).toBe('completed');
      }
      await context.addCookies([{ name: 'factory_session', value: session, url: origin, httpOnly: true, sameSite: 'Lax' }]);
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const main = page.getByRole('main');
      const capture = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`) });
      let boardRequests = 0, starts = 0;
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (path.includes('/issues/brainstorms')) boardRequests++;
        if (path.endsWith('/issues/brainstorms') && request.method() === 'POST') starts++;
      });
      await page.emulateMedia({ reducedMotion: agents === 5 ? 'reduce' : 'no-preference' });
      await page.goto(`${origin}/information`);
      const rail = page.getByRole('navigation', { name: 'Factory' });
      const issues = rail.getByRole('link', { name: 'Issues', exact: true });
      const library = rail.getByRole('link', { name: 'Brainstorming', exact: true });
      await expect(library).toBeHidden();
      await issues.hover();
      await issues.click();
      await button('New work item').click();
      const title = page.getByLabel('Title', { exact: true });
      await title.fill('Ordinary draft');
      expect(boardRequests).toBe(0);
      await button('Brainstorm with AI').click();
      await expect(page).toHaveURL(`${origin}/issues/brainstorming?new=1`);
      await expect(library).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.getByLabel('What are you exploring?').fill('Download filtered orders');
      await page.getByLabel('Agents', { exact: true }).selectOption(String(agents));
      await page.getByLabel('Include a second model family').check();
      await capture('setup');
      const accepted = Promise.withResolvers<string>(), left = Promise.withResolvers<void>();
      if (agents === 5) await page.route('**/issues/brainstorms', async route => {
        const delivered = await route.fetch();
        expect(delivered.status()).toBe(202);
        accepted.resolve((await delivered.json()).id);
        await left.promise;
        await route.abort();
      }, { times: 1 });
      await button('Start brainstorming').click();
      if (agents === 5) {
        const firstId = await accepted.promise;
        try {
          await button('Back to issues').click();
          await expect(title).toHaveValue('Ordinary draft');
        } finally { left.resolve(); }
        await button('Brainstorm with AI').click();
        await expect(button('Retry start')).toBeVisible();
        await capture('pending-start');
        await button('Retry start').click();
        await expect(page).toHaveURL(`${origin}/issues/brainstorming/${firstId}`);
      }
      await expect(page).toHaveURL(/\/issues\/brainstorming\/[\da-f-]+$/);
      const workspace = page.url();
      await expect(main.getByText('Check the page limit.', { exact: true })).toBeVisible({ timeout: 20_000 });
      if (agents === 2) {
        await page.goBack();
        await expect(page).toHaveURL(`${origin}/issues`);
        await expect(title).toHaveValue('Ordinary draft');
        await page.goForward();
        await expect(page).toHaveURL(workspace);
        await expect(main.getByText('Check the page limit.', { exact: true })).toBeVisible();
        expect(starts).toBe(1);
      }
      const horizon = main.getByRole('region', { name: 'Event horizon' });
      await expect(horizon.getByRole('button', { name: /^Agent \d+ ·/ })).toHaveCount(agents);
      const frame = () => horizon.locator('canvas').last().evaluate((el: HTMLCanvasElement) => el.toDataURL());
      if (agents === 5) {
        await expect(button('Play animation')).toBeVisible();
        const still = await frame();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        expect(await frame() === still).toBe(true);
        await button('Play animation').click();
      }
      await main.getByRole('log').getByRole('button', { name: 'You' }).click();
      const start = await frame();
      await expect.poll(async () => await frame() !== start).toBe(true);
      await button('Back to latest').click();
      await capture('discussing');
      await page.setViewportSize({ width: 390, height: 720 });
      await capture('discussing-390');
      await expect(button('Pause agents')).toBeInViewport({ ratio: 1 });
      await page.setViewportSize({ width: 1080, height: 720 });
      await page.getByLabel('Message the agents').fill(privateNote);
      await button('Post message').click();
      const approve = button(`Approve and create ${local ? 'local' : 'GitHub'} issue`);
      await expect(main.getByRole('alert')).toContainText('Draft v2 was not saved. v1 is unchanged.', { timeout: 20_000 });
      await expect(main.getByRole('alert')).toContainText(`${agents} idea verdicts saved`);
      await expect(main.getByText(/Live updates disconnected/)).toHaveCount(0);
      await expect(page.getByRole('tab', { name: /Work item · v1/ })).toBeVisible();
      await expect(approve).toHaveCount(0);
      await capture('writer-timeout');
      await page.setViewportSize({ width: 390, height: 720 });
      await capture('writer-timeout-390');
      await expect(button('Archive')).toBeInViewport({ ratio: 1 });
      await expect(main.getByRole('log').getByText('Verify row count.').last()).toBeInViewport();
      await page.setViewportSize({ width: 1080, height: 720 });
      const turns = calls.length;
      await button('Back to issues').click();
      await expect(title).toHaveValue('Ordinary draft');
      await page.goBack();
      await expect(page).toHaveURL(workspace);
      await expect(button('Retry drafting')).toBeVisible();
      await page.goForward();
      await expect(title).toHaveValue('Ordinary draft');
      expect(await page.evaluate(() => performance.getEntriesByType('navigation').length)).toBe(1);
      expect(await page.evaluate(note => JSON.stringify([location.href, history.state, localStorage, sessionStorage])
        .includes(note), privateNote)).toBe(false);
      if (agents === 5) {
        await page.setViewportSize({ width: 390, height: 720 });
        await button('Menu').click();
        await button('Expand Issues').click();
        await expect(library).toBeVisible();
        await capture('issues-navigation-390');
        await library.click();
        await expect(rail).toBeHidden();
        await page.setViewportSize({ width: 1080, height: 720 });
      } else await button('Brainstorms').click();
      await expect(page).toHaveURL(`${origin}/issues/brainstorming`);
      await button('Paused 1').click();
      await expect(button('All 1')).toBeVisible();
      await capture('library');
      await button('Export filtered orders').click();
      await expect(page).toHaveURL(workspace);
      if (!local) await page.reload();
      await expect(library).toHaveAttribute('aria-current', 'page');
      await expect(button('Collapse Issues')).toHaveAttribute('aria-expanded', 'true');
      await expect(button('Retry drafting')).toBeVisible();
      expect(starts).toBe(agents === 5 ? 2 : 1);
      await page.getByRole('tab', { name: /Work item/ }).click();
      await expect(approve).toHaveCount(0);
      await button('Retry drafting').click();
      if (local) await expect(main.getByText(/1 model turn to finish this round, up to 2/)).toBeVisible();
      else {
        await expect(main.getByText(/Repository context could not be verified/)).toBeVisible();
        await expect(main.getByText(/21 model turns to finish this round, up to 24/)).toBeVisible();
      }
      expect(calls).toHaveLength(turns);
      await button(local ? 'Confirm retry' : 'Confirm review').click();
      await expect(page.getByRole('tab', { name: /Work item · v2/ })).toBeVisible();
      const recovery = calls.slice(turns);
      expect(recovery.at(-1)).toBe(`3:revise:${agents === 2 ? 1 : 3}`);
      expect(recovery.slice(0, -1).sort()).toEqual(local ? [] : Array.from({ length: 20 }, (_, i) => `3:review:${i + 1}`).sort());
      await page.getByRole('tab', { name: /Message board/ }).click();
      await button('Round 3 recap').click();
      await expect(main.getByRole('article')).toHaveCount(agents);
      await expect(main.getByText(/Saved work item v2/)).toBeVisible();
      await capture('recap');
      await button('Round 2 · v1').click();
      await expect(main.getByText(/Agent 2 .* Objected/)).toBeVisible();
      await page.getByRole('tab', { name: /Message board/ }).click();
      if (tracker) expect(git('rev-parse', tracker.branch)).toBe(tracker.head);
      expect(created).toHaveLength(0);
      expect(db.prepare('SELECT id FROM runs').all()).toHaveLength(0);
      if (!local) {
        await button('Archive').click();
        await expect(button('Resume')).toBeVisible();
        await page.reload();
        await expect(page).toHaveURL(workspace);
        await button('Resume').click();
        await expect(button('Continue one round')).toBeEnabled();
        expect(calls).toHaveLength(turns + 21);
        await button('Continue one round').click();
      }
      await expect(button('Review work item')).toBeVisible({ timeout: 20_000 });
      const total = turns + (local ? 1 : 62);
      expect(calls).toHaveLength(total);
      if (!local) await expect(main.getByRole('log').locator('tbody tr')).toHaveCount(146);
      await capture('board');
      for (const width of [390, 1080]) {
        await page.setViewportSize({ width, height: 720 });
        expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await expect(button('Review work item')).toBeInViewport({ ratio: 1 });
        await capture(`horizon-${width}`);
      }
      await button('Review work item').click();
      for (const width of [390, 1080]) {
        await page.setViewportSize({ width, height: 720 });
        await expect(approve).toBeEnabled();
        expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await capture(`approval-${width}`);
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
      await expect(main.getByRole('link', { name: local ? 'local issue #1' : 'GitHub issue #1' })).toBeVisible({ timeout: 30_000 });
      await expect(main.getByText(/request could not be completed/)).toHaveCount(0);
      if (tracker) {
        expect(await localGit.workItems(tracker.connectionId, owner).issues()).toMatchObject([{ key: '1', title: 'Export filtered orders' }]);
        expect(git('log', '--format=', '-p', `${tracker.head}..${tracker.branch}`).includes(privateNote)).toBe(false);
      } else {
        expect(created).toHaveLength(1);
        expect(created[0]?.['title']).toBe('Export filtered orders');
        expect(JSON.stringify(created).includes(privateNote)).toBe(false);
      }
      expect(calls).toHaveLength(total);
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
