import { expect, test, type Page } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../server/build-app.js';
import { createConfiguredPortal } from '../server/identity/portal.js';
import { openCredentialVault } from '../server/identity/credentials.js';
import { createRegistry } from '../server/identity/github-hosts.js';
import { migrate } from '../server/persistence/migrations.js';
import { openDatabase } from '../server/persistence/open.js';

const scrollsSideways = () => document.documentElement.scrollWidth > innerWidth;

async function fitsEachWidth(page: Page, name: string) {
  for (const width of [1080, 390, 320]) {
    await page.setViewportSize({ width, height: 720 });
    expect(await page.evaluate(scrollsSideways), `${name} at ${width} CSS px`).toBe(false);
  }
}

test('serves the signed-out shell at a direct link without fixtures or horizontal overflow', async ({ page }) => {
  const response = await page.goto('/connections/example/issues');
  expect(response?.status()).toBe(200);
  const rail = page.getByRole('navigation', { name: 'Factory' });
  await expect(rail.getByRole('link', { name: 'Issues', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { level: 1, name: 'Issues', exact: true })).toBeVisible();
  await expect(page.getByText('Signed out. Use Settings to sign in.')).toBeVisible();
  await expect(page.getByRole('banner')).toBeVisible();
  await expect(page.getByRole('contentinfo')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to workspace' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
  await fitsEachWidth(page, 'The workbench');
  await page.setViewportSize({ width: 1080, height: 720 });
  await rail.getByRole('link', { name: 'Insights', exact: true }).click();
  await expect(page).toHaveURL(/\/insights$/);
  await expect(page).toHaveTitle('Insights · Software Factory');
  await expect(page.locator('body')).not.toContainText('Welcome to Vite');
  await fitsEachWidth(page, 'Insights');
  await page.setViewportSize({ width: 390, height: 720 });
  const menu = page.getByRole('button', { name: 'Menu' });
  await menu.click();
  await expect(rail.getByRole('link', { name: 'Overview', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rail).toBeHidden();
  await expect(menu).toBeFocused();
  await page.setViewportSize({ width: 1080, height: 720 });
  await page.goto('/overview');
  await expect(page.getByRole('heading', { level: 1, name: 'Overview', exact: true })).toBeVisible();
  await fitsEachWidth(page, 'Overview');
  await page.setViewportSize({ width: 1080, height: 720 });
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('combobox', { name: 'Go to a page or repository' })).toBeFocused();
  await page.keyboard.type('ins');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/insights$/);
});

test('generates and edits a skill before explicitly saving it', async ({ page }) => {
  const proposal = '---\nname: review-helper\ndescription: Review changes\n---\nReview the diff.';
  const edited = `${proposal}\nCheck the tests.`;
  const writes: { path: string; body: unknown }[] = [];
  const row = {
    id: 'review-helper-id', name: 'review-helper', origin: 'owner', archived: false, latestVersion: 1,
    description: 'Review changes', sourceRelease: null, hiddenCharacters: 0, updatedAt: '2026-11-28T09:30:00.000Z',
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path === '/api/build') return route.fulfill({ json: { revision: null, builtAt: null, runUrl: null } });
    if (path === '/api/auth/csrf') return route.fulfill({ json: { csrfToken: 'fixture' } });
    if (path === '/api/settings/skills' && request.method() === 'GET') {
      return route.fulfill({ json: { items: writes.some((write) => write.path === path) ? [row] : [], nextCursor: null } });
    }
    if (path === '/api/settings/skills/generate' && request.method() === 'POST') {
      writes.push({ path, body: request.postDataJSON() });
      return route.fulfill({ json: { skillMd: proposal } });
    }
    if (path === '/api/settings/skills' && request.method() === 'POST') {
      writes.push({ path, body: request.postDataJSON() });
      return route.fulfill({ status: 201, json: {
        detail: { skill: row, versions: [], references: { defaultLoadouts: 0 } }, version: 1, created: true,
      } });
    }
    return route.fulfill({ status: 401 });
  });
  await page.goto('/settings/skills');
  await page.getByRole('button', { name: 'New skill' }).click();
  await page.getByLabel('Describe the skill you want Copilot to create').fill('Help review changes.');
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await expect(page.getByLabel('SKILL.md')).toHaveValue(proposal);
  expect(writes).toEqual([{ path: '/api/settings/skills/generate', body: { description: 'Help review changes.' } }]);
  await page.getByLabel('SKILL.md').fill(edited);
  expect(writes).toHaveLength(1);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Saved review-helper v1.');
  expect(writes).toEqual([
    { path: '/api/settings/skills/generate', body: { description: 'Help review changes.' } },
    { path: '/api/settings/skills', body: { files: [{ path: 'SKILL.md', text: edited }] } },
  ]);
});

test('publishes the composer through real factory routes and a mocked private GitHub', async ({ page, context }) => {
      const listener = createServer();
      await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
      const port = (listener.address() as { port: number }).port;
      await new Promise<void>((done, reject) => listener.close((error) => error ? reject(error) : done()));
      const origin = `http://127.0.0.1:${port}`;
      const root = mkdtempSync(join(tmpdir(), 'factory-attachment-e2e-'));
      const db = openDatabase(join(root, 'factory.sqlite'));
      migrate(db);
      const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const blob = createHash('sha1').update(`blob ${image.length}\0`).update(image).digest('hex');
      const files = new Map<string, string>();
      const commits = ['a'.repeat(40), 'b'.repeat(40)];
      const baseCommit = 'c'.repeat(40);
      let headSha = baseCommit;
      const manifestBytes = Buffer.from(`${JSON.stringify({
        schemaVersion: 1,
        kind: 'software-factory-artifacts',
        ownerAlias: 'me',
        provider: 'github',
        repositoryId: '91',
        namespaces: {
          attachments: { path: 'attachments', immutability: 'append-only' },
          jobs: { path: 'jobs', immutability: 'versioned-reviewed' },
          workers: { path: 'workers', immutability: 'versioned-hash-pinned' },
        },
        createdAt: '2026-12-09T00:00:00.000Z',
      }, null, 2)}\n`, 'utf8');
      const manifestBlobSha = createHash('sha1').update(`blob ${manifestBytes.length}\0`).update(manifestBytes).digest('hex');
      let pendingPath: string | undefined;
      let pendingCommit: string | undefined;
      let published: unknown;
      const github: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        expect(url.origin).toBe('https://api.github.com');
        expect(new Headers(init?.headers).has('authorization')).toBe(true);
        if (url.pathname === '/user' && method === 'GET') {
          return Response.json({ id: 42, login: 'me' });
        }
        if (url.pathname === '/repos/me/disposable' && method === 'GET') {
          return Response.json({ id: 91, node_id: 'R_kgDO91', private: true, name: 'disposable', default_branch: 'main', owner: { id: 42, login: 'me' }, permissions: { push: true } });
        }
        if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
          return Response.json({ object: { sha: headSha } });
        }
        if (url.pathname === '/repos/me/disposable/git/blobs' && method === 'POST') {
          expect(JSON.parse(String(init?.body)).content).toBe(image.toString('base64'));
          return Response.json({ sha: blob }, { status: 201 });
        }
        if (url.pathname === '/repos/me/disposable/git/trees' && method === 'POST') {
          const body = JSON.parse(String(init?.body)) as { tree: { path: string }[] };
          pendingPath = body.tree[0]!.path;
          return Response.json({ sha: 'e'.repeat(40) }, { status: 201 });
        }
        if (url.pathname === '/repos/me/disposable/git/commits' && method === 'POST') {
          pendingCommit = commits[files.size]!;
          return Response.json({ sha: pendingCommit }, { status: 201 });
        }
        if (url.pathname === '/graphql' && method === 'POST') {
          const body = JSON.parse(String(init?.body)) as {
            variables: {
              input?: {
                expectedHeadOid: string;
                fileChanges: { additions: Array<{ path: string; contents: string }> };
              };
              beforeOid?: string;
              afterOid?: string;
            };
          };
          if (body.variables.input) {
            expect(body.variables.input.expectedHeadOid).toBe(headSha);
            const addition = body.variables.input.fileChanges.additions[0]!;
            expect(addition.contents).toBe(image.toString('base64'));
            const nextCommit = commits[files.size]!;
            headSha = nextCommit;
            files.set(addition.path, nextCommit);
            return Response.json({ data: { createCommitOnBranch: { commit: { oid: nextCommit } } } });
          }
          expect(body.variables.beforeOid).toBe(headSha);
          headSha = body.variables.afterOid!;
          if (pendingPath && pendingCommit) files.set(pendingPath, pendingCommit);
          return Response.json({ data: { updateRefs: { clientMutationId: null } } });
        }
        if (url.pathname.endsWith('/git/refs/heads/software-factory-artifacts-me') && method === 'PATCH') {
          const body = JSON.parse(String(init?.body)) as { sha: string; force: boolean };
          expect(body.force).toBe(false);
          headSha = body.sha;
          if (pendingPath && pendingCommit) files.set(pendingPath, pendingCommit);
          return Response.json({ object: { sha: headSha } });
        }
        const prefix = '/repos/me/disposable/contents/';
        if (url.pathname.startsWith(prefix) && method === 'GET') {
          const path = decodeURIComponent(url.pathname.slice(prefix.length));
          if (path === 'manifest.json') return Response.json({ type: 'file', sha: manifestBlobSha });
          if (files.get(path) === url.searchParams.get('ref')) return Response.json({ type: 'file', sha: blob });
          return new Response('', { status: 404 });
        }
        if (url.pathname.startsWith('/repos/me/disposable/git/commits/') && method === 'GET') {
          const cSha = url.pathname.slice('/repos/me/disposable/git/commits/'.length);
          return Response.json({ sha: cSha, tree: { sha: 'd'.repeat(40) }, parents: [] });
        }
        if (url.pathname === `/repos/me/disposable/git/trees/${'d'.repeat(40)}` && method === 'GET') {
          return Response.json({
            sha: 'd'.repeat(40),
            truncated: false,
            tree: [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha }],
          });
        }
        if (url.pathname === `/repos/me/disposable/git/blobs/${manifestBlobSha}`) {
          return Response.json({ sha: manifestBlobSha, size: manifestBytes.length, encoding: 'base64', content: manifestBytes.toString('base64') });
        }
        if (url.pathname === `/repos/me/disposable/git/blobs/${blob}`) {
          return Response.json({ sha: blob, size: image.length, encoding: 'base64', content: image.toString('base64') });
        }
        if (url.pathname === '/repos/me/disposable/issues' && method === 'POST') {
          published = JSON.parse(String(init?.body));
          return Response.json({ number: 42, title: 'Document screenshot', created_at: '2026-12-03T22:00:00Z' }, { status: 201 });
        }
        if (url.pathname === '/user/installations') {
          return Response.json({ installations: [{ id: 13, account: { id: 42 }, permissions: { issues: 'read', pull_requests: 'read' } }] });
        }
        if (url.pathname === '/user/installations/13/repositories') return Response.json({ repositories: [{ id: 91 }] });
        return new Response('', { status: 404 });
      };
      const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'fixture-app' }]);
      const auth = createConfiguredPortal(db, { origin, registry }, openCredentialVault(join(root, 'credentials.sqlite'), randomBytes(32)),
        randomBytes(32), github);
      const server = await buildApp({ db, staticRoot: resolve('dist/web'), build: { revision: null, builtAt: null, runUrl: null },
        portal: auth.portal });
      try {
        const { identity } = auth;
        const pre = identity.csrf(undefined).sessionId!;
        const person = { subject: '42', label: 'me', avatarUrl: null,
          tokens: { accessToken: 'fixture-access', refreshToken: null, expiresAt: null } };
        const signIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
        const signed = identity.persistAuthorization(pre, signIn.pending, signIn.registration, person).sessionId!;
        const principal = identity.resolveRequester(signed)!;
        const connect = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl: 'https://github.com/me/disposable' }, signed, principal);
        identity.persistAuthorization(signed, connect.pending, connect.registration, {
          ...person, repo: { id: '91', scope: '42', name: 'disposable', host: 'github.com', url: 'https://github.com/me/disposable' },
        });
        const connection = identity.connections(principal).items[0]!;
        await server.listen({ host: '127.0.0.1', port });
        await context.addCookies([{ name: 'factory_session', value: signed, url: origin, httpOnly: true, sameSite: 'Lax' }]);
        const accessCheck = page.waitForResponse((response) => response.url() === `${origin}/api/access-checks`);
        await page.goto(`${origin}/issues`);
        await accessCheck;
        await page.getByRole('button', { name: '✨ New work item' }).click();
        await page.getByLabel('Title').fill('Document screenshot');
        const description = page.getByLabel('Description (Markdown)');
        await description.fill('Before after');
        const urls: string[] = [];
        const receipts: { id: string; url: string; previewUrl: string }[] = [];
        for (let index = 0; index < 2; index++) {
          await description.evaluate((element: HTMLTextAreaElement) => {
            const position = element.value.indexOf('after');
            element.setSelectionRange(position, position);
          });
          const response = page.waitForResponse((result) =>
            result.url() === `${origin}/api/connections/${connection.id}/attachments` && result.request().method() === 'POST');
          const chooser = page.waitForEvent('filechooser');
          await page.getByRole('button', { name: 'Attach screenshot' }).click();
          await (await chooser).setFiles({ name: 'screen.png', mimeType: 'image/png', buffer: image });
          const upload = await response;
          expect(upload.status()).toBe(201);
          const receipt = await upload.json() as { id: string; url: string; previewUrl: string };
          receipts.push(receipt);
          urls.push(receipt.url);
          await expect.poll(async () => (await description.inputValue()).includes(receipt.url)).toBe(true);
        }
        const current = await description.inputValue();
        await description.fill(current.replace(`![screenshot](${urls[0]})`, ''));
        const previewResponse = page.waitForResponse((response) => response.url().includes('/preview'));
        await page.getByRole('button', { name: 'Preview', exact: true }).click();
        const preview = page.getByRole('img', { name: 'screenshot' });
        await expect(preview).toHaveAttribute('src', receipts[1]!.previewUrl);
        await expect.poll(() => preview.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
        const response = await previewResponse;
        expect(response.status()).toBe(200);
        expect(response.headers()).toMatchObject({ 'content-type': 'image/png', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        expect((await server.inject({ url: receipts[1]!.previewUrl })).statusCode).toBe(401);
        const submit = page.waitForRequest((request) =>
          request.url() === `${origin}/api/connections/${connection.id}/issues` && request.method() === 'POST');
        const created = page.waitForResponse((response) =>
          response.url() === `${origin}/api/connections/${connection.id}/issues` && response.request().method() === 'POST');
        await page.getByRole('button', { name: 'Create work item', exact: true }).click();
        expect((await submit).postDataJSON()).toMatchObject({ attachmentReceiptIds: [receipts[1]!.id] });
        expect((await created).status()).toBe(201);
        await expect.poll(() => published).toEqual({ title: 'Document screenshot', body: `Before ![screenshot](${urls[1]})after` });
        const paths = [...files.keys()];
        expect(paths).toHaveLength(2);
        for (const path of paths) {
          expect(path).toMatch(/^attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/);
        }
        expect(headSha).toBe(commits[1]);
        expect(urls).toEqual(paths.map((path, index) => `https://github.com/me/disposable/raw/${commits[index]}/${path}`));
        expect(JSON.stringify(published)).not.toContain('fixture-access');
      } finally {
        await server.close();
        await auth.close();
        db.close();
        rmSync(root, { recursive: true, force: true });
      }
});
