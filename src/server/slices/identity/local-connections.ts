import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import { ApiFailure } from '../../core/http/problems.js';

/** Reuses the portal principal and connection keys, without manufacturing a delegated grant. */
export function createLocalConnectionRecords(db: SQLite.Database) {
  const actor = db.prepare<[string], { id: string; issuer: string; subject: string; login: string | null }>(`
    SELECT i.id,i.issuer,i.subject,i.login FROM management_owner o
    JOIN identities i ON i.provider=o.provider AND i.issuer='portal:'||o.host AND i.subject=o.subject
    WHERE i.user_id=?`);
  const existing = db.prepare<[string, string], { id: string; generation: number; retired: number | null }>(`
    SELECT c.id,c.generation,c.retired_at AS retired FROM repo_connections c
    JOIN repositories r ON r.id=c.repo_id
    WHERE c.user_id=? AND r.provider='local_git' AND r.provider_repo_id=?`);
  const reviveConnection = db.prepare(`UPDATE repo_connections SET generation=?,connected_at=?,retired_at=NULL
    WHERE id=? AND user_id=?`);
  const renameRepository = db.prepare("UPDATE repositories SET name=? WHERE provider='local_git' AND provider_repo_id=?");
  const insertRepository = db.prepare(`INSERT INTO repositories(id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url,name)
    VALUES (?, 'local_git','local',?,?,?,?)`);
  const insertConnection = db.prepare(`INSERT INTO repo_connections(id,repo_id,user_id,identity_id,connected_at,generation)
    VALUES (?,?,?,?,?,?)`);
  const retireConnection = db.prepare(`UPDATE repo_connections SET retired_at=?,generation=generation+1
    WHERE id=? AND user_id=? AND retired_at IS NULL
    AND repo_id IN (SELECT id FROM repositories WHERE provider='local_git')`);

  return {
    owner(ownerId: string) {
      const found = actor.get(ownerId);
      if (!found) throw new ApiFailure('ACCESS_DENIED');
      return found;
    },
    existing: (ownerId: string, uuid: string) => existing.get(ownerId, uuid),
    attach(ownerId: string, uuid: string, id: string, generation: number, name: string) {
      const owner = actor.get(ownerId);
      if (!owner) throw new ApiFailure('ACCESS_DENIED');
      const previous = existing.get(ownerId, uuid);
      if (previous) {
        if (previous.id !== id || generation !== previous.generation + 1) throw new ApiFailure('LOCAL_GIT_CHANGED');
        reviveConnection.run(generation, Date.now(), id, ownerId);
        renameRepository.run(name, uuid);
        return;
      }
      const repoId = randomUUID();
      insertRepository.run(repoId, ownerId, uuid, `urn:software-factory:local-git:${uuid}`, name);
      insertConnection.run(id, repoId, ownerId, owner.id, Date.now(), generation);
    },
    retire(ownerId: string, connectionId: string) {
      const result = retireConnection.run(Date.now(), connectionId, ownerId);
      if (!result.changes) throw new ApiFailure('NOT_FOUND');
    },
  };
}
