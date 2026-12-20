import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterAll, onTestFinished } from 'vitest';
import { inspectLocalRepository } from './repository.js';
import { createLocalGitConnector } from './connector.js';
import { createLocalSelections } from './selection.js';

let seed: { root: string; initial: string } | undefined;

afterAll(() => {
  if (seed) rmSync(seed.root, { recursive: true, force: true, maxRetries: 5 });
  seed = undefined;
});

export function localInstance(db: SQLite.Database) {
  let base: string | undefined;
  onTestFinished(() => {
    try { db.close(); } finally {
      if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  base = mkdtempSync(join(tmpdir(), 'factory-repo-'));
  const data = join(base, 'data');
  mkdirSync(data);
  db.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities(id,user_id,provider,issuer,subject,login)
    VALUES ('actor','owner','github','portal:github.com','42','fixture');
    INSERT INTO management_owner VALUES(1,'github','github.com','42','fixture');`);
  return { db, base, data };
}

export async function localFixture(db: SQLite.Database) {
  const { base, data } = localInstance(db);
  const root = join(base, 'project');
  const git = (...args: string[]) => execFileSync('git', [
    '-c', `core.hooksPath=${data}`, '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: root, windowsHide: true, encoding: 'utf8' }).trim();
  let initial: string;
  if (seed) {
    cpSync(seed.root, root, { recursive: true });
    initial = seed.initial;
  } else {
    mkdirSync(root);
    git('init', '-qb', 'main');
    writeFileSync(join(root, 'README.md'), 'initial\n');
    git('add', 'README.md');
    git('commit', '-qm', 'seed');
    initial = git('rev-parse', 'HEAD');
  }
  const repo = await inspectLocalRepository(root, data);
  if (!seed) {
    const template = mkdtempSync(join(tmpdir(), 'factory-repo-template-'));
    try {
      cpSync(root, template, { recursive: true });
      seed = { root: template, initial };
    } finally {
      if (!seed) rmSync(template, { recursive: true, force: true, maxRetries: 5 });
    }
  }
  return { db, base, root, data, git, initial, repo };
}

export async function connectedFixture(db: SQLite.Database) {
  const fixture = await localFixture(db);
  const { data, root, initial } = fixture;
  const owner = { id: 'owner' };
  const selections = createLocalSelections(db, data);
  const connector = createLocalGitConnector(db, selections);
  const { connectionId } = await connector.connectLocal(owner, {
    selectionId: await selections.stageLocalSelection(owner.id, root),
    targetBranch: 'main', expectedTargetSha: initial, expectedArtifactHead: null, requestId: 'connect', confirmed: true,
  });
  const binding = connector.requireBinding(connectionId, owner);
  return { ...fixture, owner, connector, connectionId, binding };
}
