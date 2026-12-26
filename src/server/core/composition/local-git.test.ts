import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { buildApp } from '../app.js';
import { sha256Hex } from '../security/digest.js';
import { createRegistry } from '../../slices/identity/module.js';
import { localFixture } from '../../slices/repo-connectors/local-git/fixtures.test-helper.js';
import { openManagementRuntime } from './management-runtime.js';

// Each test starts many Git processes, which is slow on Windows.
vi.setConfig({ testTimeout: 300_000 });

it('publishes, edits, discusses and closes issues through the authenticated local connection', async () => {
  const { db, data, root, initial, git } = await localFixture();
  const origin = 'https://factory.example';
  const client = 'factory-client';
  const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: client }])
    .registration('github.com', 'portal').binding;
  db.prepare('UPDATE management_owner SET registration_id=?').run(binding);
  const management = openManagementRuntime(db, data, { publicOrigin: origin, githubClientId: client },
    async () => { throw new Error('No provider calls expected'); });
  db.prepare(`INSERT INTO delegated_grants(id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('portal','owner','actor','github.com','portal',?,'unused')`).run(binding);
  db.prepare("INSERT INTO portal_sessions VALUES (?,'csrf','owner','actor','github.com',?,?)")
    .run(sha256Hex('local-session'), binding, Date.now() + 300_000);
  mkdirSync(join(data, 'assets'));
  writeFileSync(join(data, 'index.html'), '<main></main>');
  if (!management.localGit || !management.portal) throw new Error('Expected managed local connector');
  const app = await buildApp({
    db, management, portal: management.portal, staticRoot: data, build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
  });
  onTestFinished(async () => { await app.close(); await management.close(); });
  const headers = { cookie: 'factory_session=local-session', origin, 'x-csrf-token': 'csrf' };
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers });
  const selectionId = await management.localGit.selections.stageLocalSelection('owner', root);
  const connection = await post('/api/connectors/local/connect', {
    selectionId, requestId: 'connect', targetBranch: 'main', expectedTargetSha: initial, expectedArtifactHead: null, confirmed: true,
  });
  expect(connection.statusCode).toBe(200);
  const { connectionId } = connection.json();
  const list = (await app.inject({ url: '/api/connections', headers })).json();
  expect(list.items).toMatchObject([{ id: connectionId, provider: 'local_git', artifactBranch: { state: 'ready' } }]);
  const checked = await post('/api/access-checks', {});
  expect(checked.statusCode).toBe(200);
  expect(checked.json().items).toMatchObject([{ id: connectionId, access: 'checked', provider: 'local_git' }]);
  expect(JSON.stringify(checked.json())).not.toContain(root);
  expect(db.prepare("SELECT id FROM delegated_grants WHERE purpose='repository'").all()).toEqual([]);
  const url = `/api/connections/${connectionId}/issues`;
  expect((await post(url, { title: 'Without a receipt' })).statusCode).toBe(400);
  const created = await post(url, { title: 'Fix the parser', body: 'First case', requestId: 'create' });
  expect(created.statusCode).toBe(201);
  expect(created.json().issue.key).toBe('1');
  const edit = await app.inject({ method: 'PATCH', url: `${url}/1`, headers,
    payload: { requestId: 'edit', expectedRevision: '1', changes: { body: 'Second case' } } });
  expect(edit.statusCode).toBe(200);
  expect((await post(`${url}/1/comments`, { requestId: 'note', expectedRevision: '2', body: 'Confirmed' })).statusCode).toBe(204);
  const detail = (await app.inject({ url: `${url}/1`, headers })).json();
  expect(detail.issue.url).toBe(`/issues?repo=${list.items[0].repoId}&issue=1`);
  expect(JSON.stringify(detail)).not.toContain(root);
  expect(detail.description.content).toBe('Second case');
  expect(detail.comments.items[0].body.content).toBe('Confirmed');
  const closed = await post(`${url}/1/close`, { confirmed: true, expectedRevision: '3', requestId: 'closed' });
  expect(closed.json().issue.state).toBe('closed');
  const overview = await app.inject({ url: '/api/runs?days=30', headers });
  expect(overview.statusCode).toBe(200);
  expect(overview.json().repositories).toMatchObject([{ connectionId, provider: 'local_git' }]);
  // Until its tracker is ready the repository is withheld, but the cross-repository pages still name it.
  const setTracker = db.prepare('UPDATE artifact_branches SET state=?,reason_code=? WHERE connection_id=?');
  setTracker.run('drifted', 'EXTERNAL_COMMITS_DETECTED', connectionId);
  for (const page of ['/api/runs?days=30', '/api/insights?range=7d']) {
    const read = await app.inject({ url: page, headers });
    expect(read.statusCode, page).toBe(200);
    expect(read.json()).toMatchObject({
      repositories: [], unchecked: [{ id: list.items[0].repoId, connectionId, name: list.items[0].name, provider: 'local_git' }],
    });
  }
  setTracker.run('ready', null, connectionId);
  expect((await post(`${url}/1/close`, { confirmed: true })).statusCode).toBe(400);
  const base = `/api/connections/${connectionId}`;
  const batchId = randomUUID();
  const contentBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const upload = await post(`${base}/attachments`, {
    requestId: randomUUID(), displayName: 'screen.png', batchId, mimeType: 'image/png', contentBase64,
  });
  expect(upload.statusCode).toBe(201);
  const receipt = upload.json();
  expect((await app.inject({ url: receipt.url })).statusCode).toBe(401);
  for (const resource of [receipt.url, receipt.previewUrl]) {
    const preview = await app.inject({ url: resource, headers });
    expect(preview.statusCode).toBe(200);
    expect(preview.rawPayload.toString('base64')).toBe(contentBase64);
    expect(preview.headers['content-type']).toBe('image/png');
  }
  const body = `![Result](${receipt.url})`;
  const publish = { title: 'Proof', body, requestId: 'evidence', labels: ['visual'],
    attachmentBatchId: batchId, attachmentReceiptIds: [receipt.id] };
  expect((await post(url, { title: 'No receipt', requestId: 'invalid', body })).statusCode).toBe(400);
  const evidence = await post(url, publish);
  expect(evidence.statusCode).toBe(201);
  const head = git('rev-parse', 'software-factory-artifacts-fixture');
  expect((await post(url, publish)).json()).toEqual(evidence.json());
  expect(git('rev-parse', 'software-factory-artifacts-fixture')).toBe(head);
  expect((await app.inject({ url: `${base}/issue-create-options`, headers })).json().labels).toEqual(['visual']);
  expect((await app.inject({ url: `${url}/2`, headers })).json().description.content).toBe(body);
  const edited = await app.inject({ method: 'PATCH', url: `${url}/2`, headers, payload: {
    requestId: 'labels', expectedRevision: '1', changes: { labels: ['help'] },
  } });
  expect(edited.statusCode).toBe(200);
  expect((await app.inject({ url: `${base}/issue-create-options?page=2`, headers })).json().labels).toEqual([]);
  expect((await post(`${base}/attachments/${receipt.id}/recheck`, {})).json()).toMatchObject({ url: receipt.url });
  const draft = await post(`${url}/draft`, { prompt: 'Describe a new issue' });
  expect(draft.json()).toMatchObject({ code: 'DRAFT_AUTH' });
  const sync = await post(`${base}/sync`, {});
  expect(sync.statusCode).toBe(202);
  management.start();
  await vi.waitFor(async () => {
    const operation = await app.inject({ url: String(sync.headers.location), headers });
    expect(operation.json()).toMatchObject({ state: 'completed' });
  }, { timeout: 25_000, interval: 250 });
  const open = await app.inject({ url: `${url}?state=open`, headers });
  expect(open.json().items).toMatchObject([{ key: '2', title: 'Proof', revision: '2' }]);
  expect(open.body).not.toContain(root);
  management.disconnectRepository!(connectionId, { id: 'owner' });
  expect((await app.inject({ url: receipt.url, headers })).statusCode).toBe(404);
});
