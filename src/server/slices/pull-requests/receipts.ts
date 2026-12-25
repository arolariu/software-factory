import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { PullCommandDto } from '../../../shared/slices/pull-requests/schemas.js';
import { sha256Hex } from '../../core/security/digest.js';
import { ApiFailure } from '../../core/http/problems.js';

interface Receipt {
  fingerprint: string;
  state: 'sent' | 'confirmed' | 'failed';
  marker: string;
  pull_key: string | null;
}

export function pullReceipts(db: SQLite.Database) {
  const active = new Set<string>();
  const find = db.prepare<[string, string], Receipt>(`SELECT fingerprint,state,marker,pull_key FROM pull_request_writes
    WHERE owner_id=? AND request_id=?`);
  const reserve = db.prepare(`INSERT INTO pull_request_writes(owner_id,request_id,connection_id,fingerprint,marker,state)
    VALUES(?,?,?,?,?,'sent') ON CONFLICT(owner_id,request_id) DO UPDATE SET state='sent',marker=excluded.marker
    WHERE state='failed' AND fingerprint=excluded.fingerprint`);
  const finish = db.prepare(`UPDATE pull_request_writes SET state=?,pull_key=?
    WHERE owner_id=? AND request_id=? AND marker=? AND state='sent'`);
  return (owner: string, id: string, repositoryId: string, target: string, command: PullCommandDto) => {
    const request = command.requestId;
    const subject = JSON.stringify([repositoryId, command.action === 'create' ? command.source : command.key]);
    const fingerprint = sha256Hex(JSON.stringify([id, repositoryId, target, command], [
      'action', 'generation', 'target', 'source', 'title', 'body', 'draft', 'key', 'head', 'base', 'revision', 'confirmed',
    ]));
    const prior = find.get(owner, request);
    if (prior && prior.fingerprint !== fingerprint) throw new ApiFailure('REQUEST_ID_REUSED');
    const marker = prior && prior.state !== 'failed' ? prior.marker : randomUUID();
    return {
      marker: `<!-- software-factory:pull:${marker} -->`, key: prior?.pull_key, recheck: prior?.state === 'sent',
      acquire() {
        if (active.has(subject)) throw new ApiFailure('ACTION_UNAVAILABLE');
        active.add(subject);
      },
      release() { active.delete(subject); },
      dispatch() {
        if (!reserve.run(owner, request, id, fingerprint, marker).changes) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
      },
      confirm(key: string) { finish.run('confirmed', key, owner, request, marker); return { key }; },
      refuse() { finish.run('failed', null, owner, request, marker); },
    };
  };
}
