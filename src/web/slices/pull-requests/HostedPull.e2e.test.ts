import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../../../server/core/app.js';
import { createConfiguredPortal } from '../../../server/core/composition/portal.js';
import { migrate } from '../../../server/core/persistence/migrations.js';
import { openDatabase } from '../../../server/core/persistence/open.js';
import { openCredentialVault } from '../../../server/slices/identity/credentials.js';
import { createRegistry } from '../../../server/slices/identity/github-hosts.js';
import { expect, freePort, test } from '../../shell/e2e.test-helper.js';

test('reviews and explicitly merges a standalone PR through Fastify and a simulated GitHub', async ({ page, context }) => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const root = mkdtempSync(join(tmpdir(), 'factory-hosted-pull-'));
  const db = openDatabase(join(root, 'factory.sqlite'));
  migrate(db);
  const head = 'a'.repeat(40), base = 'b'.repeat(40), merged = 'c'.repeat(40);
  const user = { id: 42, login: 'me' };
  const repo = { id: 91, node_id: 'R_kgDO91', private: true, name: 'demo', owner: user,
    default_branch: 'main', delete_branch_on_merge: false, permissions: { push: true } };
  const pr = { number: 17, node_id: 'pull17', state: 'open', merged: false, draft: true, title: '', body: '', user,
    changed_files: 1, updated_at: '2026-12-25T00:00:00Z', head: { ref: 'topic', sha: head, repo }, base: { ref: 'main', sha: base, repo } };
  const writes: string[] = [];
  const github: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/(?:repos\/me\/demo|repositories\/91)/, '');
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      writes.push(`${method} ${path}`);
      const body = JSON.parse(String(init?.body));
      if (path === '/pulls') {
        pr.title = body.title;
        pr.body = body.body;
        pr.draft = body.draft;
        return Response.json(pr, { status: 201 });
      }
      if (path === '/pulls/17') { Object.assign(pr, body); return Response.json(pr); }
      if (path === '/graphql') { pr.draft = false; return Response.json({ data: {} }); }
      if (path === '/pulls/17/merge') {
        expect(body).toEqual({ sha: head, merge_method: 'merge' });
        pr.merged = true;
        pr.state = 'closed';
        return Response.json({ merged: true, sha: merged, message: 'merged' });
      }
    }
    if (path === '/user') return Response.json(user);
    if (path === '/user/installations') return Response.json({ installations: [
      { id: 13, account: user, permissions: { issues: 'write', pull_requests: 'write' } },
    ] });
    if (path === '/user/installations/13/repositories') return Response.json({ repositories: [repo] });
    if (path === '') return Response.json(repo);
    if (path === '/branches') return Response.json([{ name: 'main' }, { name: 'topic' }]);
    if (path === '/branches/topic') return Response.json({ name: 'topic' });
    if (path === '/issues') return Response.json([]);
    if (path === '/pulls') return Response.json(pr.title ? [pr] : []);
    if (path === '/pulls/17') return Response.json({ ...pr, merge_commit_sha: pr.merged ? merged : null });
    if (path === '/pulls/17/files') return Response.json([{ filename: 'readme', patch: '+reviewed line', additions: 1, deletions: 0 }]);
    if (path === `/commits/${merged}`) return Response.json({ parents: [{ sha: base }, { sha: head }] });
    return new Response(null, { status: 404 });
  };
  const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'fixture-app' }]);
  const auth = createConfiguredPortal(db, { origin, registry }, openCredentialVault(join(root, 'credentials.sqlite'), randomBytes(32)),
    randomBytes(32), github);
  const app = await buildApp({ db, staticRoot: resolve('dist', 'web'), build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
    portal: auth.portal });
  try {
    const { identity } = auth;
    const pre = identity.csrf(undefined).sessionId!;
    const person = { subject: '42', label: 'me', avatarUrl: null,
      tokens: { accessToken: 'fixture-access', refreshToken: null, expiresAt: null } };
    const login = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
    const signed = identity.persistAuthorization(pre, login.pending, login.registration, person).sessionId!;
    const repositoryUrl = 'https://github.com/me/demo';
    const connect = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl }, signed, identity.resolveRequester(signed)!);
    identity.persistAuthorization(signed, connect.pending, connect.registration, {
      ...person, repo: { id: '91', scope: '42', name: 'demo', host: 'github.com', url: repositoryUrl },
    });
    await app.listen({ host: '127.0.0.1', port });
    auth.start();
    await context.addCookies([{ name: 'factory_session', value: signed, url: origin, httpOnly: true, sameSite: 'Lax' }]);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.goto(`${origin}/pull-requests`);
    await button('New pull request').click();
    await page.getByRole('combobox', { name: 'Source branch' }).selectOption('topic');
    await page.getByLabel('PR title').fill('Hosted change');
    await page.getByLabel('Create as draft').check();
    await button('Create pull request').click();
    await expect(button('Hosted change')).toBeVisible({ timeout: 12_000 });
    const before = [...writes];
    db.exec("UPDATE repository_sources SET fetched_at=fetched_at-301000 WHERE source='pull_requests'");
    const decision = page.waitForResponse(response => response.url().endsWith('/snapshot-refresh'));
    await page.reload();
    await expect(button('Hosted change')).toBeVisible();
    expect(await (await decision).json()).toMatchObject({ state: 'queued' });
    await expect.poll(() => db.prepare('SELECT state FROM repository_sync WHERE snapshot_only=1').pluck().get()).toBe('completed');
    expect(writes).toEqual(before);
    await button('Hosted change').click();
    await button('Review changes').click();
    await expect(page.getByText('+reviewed line', { exact: false })).toBeVisible();
    await button('Mark ready').click();
    await expect(button('Merge pull request')).toBeEnabled();
    await button('Edit pull request').click();
    await page.getByLabel('PR title').fill('Revised change');
    await button('Save changes').click();
    await expect(button('Revised change')).toBeVisible();
    await button('Close pull request').click();
    await button('Confirm close').click();
    await expect(button('Revised change')).toHaveCount(0);
    await button('Closed').click();
    await button('Revised change').click();
    await button('Review changes').click();
    await button('Reopen pull request').click();
    await button('Confirm reopen').click();
    await expect(button('Revised change')).toHaveCount(0);
    await button('Active').click();
    await button('Revised change').click();
    await button('Review changes').click();
    await button('Merge pull request').click();
    expect(pr.merged).toBe(false);
    await button('Confirm merge').click();
    await expect(page.getByText(/Merged pull request #17/)).toBeVisible();
    expect(writes).toEqual(['POST /pulls', 'POST /graphql', 'PATCH /pulls/17', 'PATCH /pulls/17', 'PATCH /pulls/17', 'PUT /pulls/17/merge']);
  } finally {
    await app.close();
    await auth.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
