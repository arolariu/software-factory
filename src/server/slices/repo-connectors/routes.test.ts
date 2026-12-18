import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { createSessionGuards } from '../../core/http/guards.js';
import { migrate } from '../../core/persistence/migrations.js';
import { createLocalSelections } from './local-git/selection.js';
import { createLocalGitConnector } from './local-git/connector.js';
import { registerLocalGitRoutes } from './routes.js';

it('inspects only live owner selections, never client paths or a substituted directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'local-selection-'));
  const dir = join(root, 'sample');
  const data = join(root, 'data');
  const db = new SQLite(':memory:');
  const app = Fastify();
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
