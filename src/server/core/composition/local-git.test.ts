import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { buildApp } from '../app.js';
import { sha256Hex } from '../security/digest.js';
import { createRegistry } from '../../slices/identity/module.js';
import { localFixture } from '../../slices/repo-connectors/local-git/fixtures.js';
import { openManagementRuntime } from './management-runtime.js';

it('publishes, edits, discusses and closes issues through the authenticated local connection', async () => {
  const { db, data, root, initial } = await localFixture();
  const origin = 'https://factory.example';
  const client = 'factory-client';
  const binding = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: client }])
    .registration('github.com', 'portal').binding;
  db.prepare('UPDATE management_owner SET registration_id=?').run(binding);
  db.prepare(`INSERT INTO delegated_grants(id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('portal','owner','actor','github.com','portal',?,'unused')`).run(binding);
  db.prepare("INSERT INTO portal_sessions VALUES (?,'csrf','owner','actor','github.com',?,?)")
    .run(sha256Hex('local-session'), binding, Date.now() + 300_000);
  mkdirSync(join(data, 'assets'));
  writeFileSync(join(data, 'index.html'), '<main></main>');
  const management = openManagementRuntime(db, data, { publicOrigin: origin, githubClientId: client },
    async () => { throw new Error('No provider calls expected'); });
  if (!management.localGit || !management.portal) throw new Error('Expected managed local connector');
  const app = await buildApp({
    db, management, portal: management.portal, staticRoot: data, build: { revision: null, builtAt: null, runUrl: null },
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
  const url = `/api/connections/${connectionId}/issues`;
  const created = await post(url, { title: 'Fix the parser', body: 'First case', requestId: 'create' });
  expect(created.statusCode).toBe(201);
  expect(created.json().issue.key).toBe('1');
  const edit = await app.inject({ method: 'PATCH', url: `${url}/1`, headers,
    payload: { requestId: 'edit', expectedRevision: '1', changes: { body: 'Second case' } } });
  expect(edit.statusCode).toBe(200);
  expect((await post(`${url}/1/comments`, { requestId: 'note', expectedRevision: '2', body: 'Confirmed' })).statusCode).toBe(204);
  const detail = (await app.inject({ url: `${url}/1`, headers })).json();
  expect(detail.description.content).toBe('Second case');
  expect(detail.comments.items[0].body.content).toBe('Confirmed');
  const closed = await post(`${url}/1/close`, { confirmed: true, expectedRevision: '3', requestId: 'closed' });
  expect(closed.json().issue.state).toBe('closed');
}, 90_000);
