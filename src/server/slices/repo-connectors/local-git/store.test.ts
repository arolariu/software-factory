import SQLite from 'better-sqlite3';
import { expect, it } from 'vitest';
import { migrate } from '../../../core/persistence/migrations.js';
import { createLocalGitStore } from './store.js';

it('returns a local binding only to its owner for the current connection generation', () => {
  const db = new SQLite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    migrate(db);
    db.exec(`
      INSERT INTO users VALUES ('owner'), ('other');
      INSERT INTO identities(id,user_id,provider,issuer,subject) VALUES ('actor','owner','github','portal:github.com','100');
      INSERT INTO repositories VALUES ('repo','local_git','local','owner','uuid','urn:local:uuid','example');
      INSERT INTO repo_connections(id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','owner','actor',1);
    `);
    const store = createLocalGitStore(db);
    const binding = {
      connectionId: 'conn', repositoryId: 'uuid', ownerId: 'owner', generation: 1,
      root: 'fixture', gitDir: 'fixture-git', identity: 'proof', bare: false,
      targetBranch: 'trunk', artifactBranch: 'software-factory-artifacts-example', head: 'a'.repeat(40),
    };
    store.bind(binding);
    expect(() => store.bind({ ...binding, root: 'replacement' })).toThrow('LOCAL_GIT_CHANGED');
    const op = { ownerId: 'owner', requestId: 'request', generation: 1, repositoryId: 'uuid', fingerprint: 'operation',
      oldHead: 'c'.repeat(40), intendedHead: 'b'.repeat(40), result: '{}', state: 'prepared' as const };
    store.prepare(op);
    expect(() => store.prepare({ ...op, fingerprint: 'changed' })).toThrow('REQUEST_ID_REUSED');
    expect(() => store.confirm({ ...op, intendedHead: 'a'.repeat(40) })).toThrow('LOCAL_GIT_CHANGED');
    expect(() => store.confirm(op)).toThrow('LOCAL_GIT_CHANGED');
    expect(store.pending('owner', 'uuid')).toBe('request');
    expect(store.binding('owner', 'conn')).toMatchObject({ repositoryId: 'uuid', targetBranch: 'trunk', generation: 1 });
    expect(store.binding('other', 'conn')).toBeUndefined();
    expect(db.prepare('SELECT * FROM connection_access').all()).toEqual([]);
    db.exec("UPDATE repo_connections SET generation=2 WHERE id='conn'");
    expect(store.binding('owner', 'conn')).toBeUndefined();
  } finally { db.close(); }
});
