import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { migrate } from '../../core/persistence/migrations.js';
import { localFixture } from './local-git/fixtures.js';
import { createLocalSelections, registerLocalRepository } from './local-git/selection.js';
import { createLocalGitConnector } from './local-git/connector.js';
import { registerLocalGitRoutes } from './routes.js';

it('requires a live owner and current database for the host command, then exposes only the approved selection', async () => {
  const { data, root, db } = await localFixture(openMigratedTestDb());
  const path = join(data, 'factory.sqlite');
  await expect(registerLocalRepository(data, root)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNAVAILABLE' });
  const persisted = new SQLite(path);
  try {
    await expect(registerLocalRepository(data, root)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNAVAILABLE' });
    migrate(persisted);
    await expect(registerLocalRepository(data, root)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  } finally { persisted.close(); }
  await db.backup(path);
  await expect(registerLocalRepository(data, root)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  db.exec(`INSERT INTO delegated_grants(id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('portal','owner','actor','github.com','portal','fixture','unused')`);
  await db.backup(path);
  await registerLocalRepository(data, root);
  const reopened = new SQLite(path);
  try {
    const selections = createLocalSelections(reopened, data);
    expect(selections.list('owner')).toMatchObject([{ label: 'project' }]);
    expect(JSON.stringify(selections.list('owner'))).not.toContain(root);
    expect(selections.list('other')).toEqual([]);
  } finally { reopened.close(); }
}, 40_000);

it('accepts a directory only on the authenticated native handoff, never on the picker intent', async () => {
  const { db, data, root } = await localFixture(openMigratedTestDb());
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  const selections = createLocalSelections(db, data);
  const origin = 'https://factory.example';
  const guards = createSessionGuards({ origin, resolveRequester: () => ({ id: 'owner' }), verifyCsrf: (_, csrf) => csrf === 'guard' });
  const headers = { cookie: 'factory_session=session', origin, 'x-csrf-token': 'guard' };
  registerLocalGitRoutes(app, { guards, localGit: createLocalGitConnector(db, selections), assertOwner: () => {}, native: true });
  try {
    const url = '/api/connectors/local/pick';
    expect((await app.inject({ method: 'POST', url, headers, payload: {} })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url, headers, payload: { directory: root } })).statusCode).toBe(400);
    expect(selections.list('owner')).toEqual([]);
    const selected = (meta: Record<string, string>) => app.inject({ method: 'POST', url: '/api/connectors/local/selected',
      headers: { ...headers, ...meta }, payload: { directory: root } });
    expect((await selected({})).statusCode).toBe(404);
    const approved = await selected({ 'x-factory-native-selection': '1' });
    const options = (await app.inject({ url: '/api/connectors/local/selections', headers })).json();
    expect(options).toMatchObject({ native: true, items: [{ id: approved.json().selectionId, label: 'project' }] });
    expect(JSON.stringify(options)).not.toContain(root);
  } finally { await app.close(); }
}, 30_000);

it('inspects only live owner selections, never client paths or a substituted directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'local-selection-'));
  const dir = join(root, 'sample');
  const data = join(root, 'data');
  const db = new SQLite(':memory:');
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  try {
    migrate(db);
    db.exec(`INSERT INTO users VALUES ('owner'),('other');
      INSERT INTO identities(id,user_id,provider,issuer,subject,login)
        VALUES ('actor','owner','github','portal:github.com','42','fixture');
      INSERT INTO management_owner VALUES(1,'github','github.com','42','fixture');`);
    mkdirSync(dir);
    mkdirSync(data);
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', `core.hooksPath=${data}`, 'commit', '-qm', 'root', '--allow-empty');
    let at = 100;
    const selections = createLocalSelections(db, data, () => at);
    const origin = 'https://factory.example';
    const headers = { cookie: 'factory_session=session', origin, 'x-csrf-token': 'guard' };
    const guards = createSessionGuards({
      origin, resolveRequester: () => ({ id: 'owner' }), verifyCsrf: (_, value) => value === 'guard',
    });
    registerLocalGitRoutes(app, { guards, localGit: createLocalGitConnector(db, selections), assertOwner: () => {}, native: false });
    const post = (body: object, url = '/api/connectors/local/inspect') =>
      app.inject({ method: 'POST', url, payload: body, headers });
    expect((await post({ directory: dir })).statusCode).toBe(400);
    expect((await post({ confirmed: false }, '/api/connectors/local/connect')).statusCode).toBe(400);
    expect((await post({ directory: dir }, '/api/connectors/local/selected')).statusCode).toBe(404);
    const selectionId = await selections.stageLocalSelection('owner', dir);
    expect(selections.list('other')).toEqual([]);
    const preview = await post({ selectionId });
    expect(preview.statusCode).toBe(200);
    const tracker = 'software-factory-artifacts-fixture';
    expect(preview.json()).toMatchObject({ label: 'sample', targetSha: git('rev-parse', 'HEAD'),
      artifactBranch: tracker, artifactHead: null });
    expect(preview.body).not.toContain('local-selection-');
    expect((await app.inject({ method: 'POST', url: '/api/connectors/local/inspect',
      headers: { ...headers, origin: 'https://other.invalid' }, payload: { selectionId } })).statusCode).toBe(403);
    expect(git('branch', '--format=%(refname:short)')).toBe('main');
    git('branch', tracker);
    expect((await post({ selectionId })).json().branches).toEqual(['main']);
    expect((await post({ selectionId, targetBranch: tracker })).statusCode).toBe(400);
    renameSync(dir, join(root, 'old'));
    mkdirSync(dir);
    git('init', '-q', '-b', 'main');
    expect((await post({ selectionId })).statusCode).toBe(409);
    at += 600_000;
    expect(selections.list('owner')).toEqual([]);
    expect((await post({ selectionId })).statusCode).toBe(404);
  } finally {
    await app.close();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30_000);
