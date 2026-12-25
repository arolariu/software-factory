import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { PullCommandDto, PullRecheckDto } from '../../../shared/slices/pull-requests/schemas.js';
import { sha256Hex } from '../../core/security/digest.js';
import { ApiFailure } from '../../core/http/problems.js';

export interface PullEvidence {
  scope: string;
  action: PullCommandDto['action'];
  subject: string;
  head: string | null;
  base: string | null;
  edit_hash: string | null;
}

interface Receipt extends PullEvidence {
  fingerprint: string;
  state: 'sent' | 'confirmed' | 'failed';
  marker: string;
  pull_key: string | null;
}

export function pullReceipts(db: SQLite.Database) {
  const active = new Set<string>();
  const inFlight = new Set<string>();
  const find = db.prepare<[string, string], Receipt>(`SELECT fingerprint,state,marker,pull_key,scope,action,subject,head,base,edit_hash FROM pull_request_writes
    WHERE owner_id=? AND request_id=?`);
  const reserve = db.prepare(`INSERT INTO pull_request_writes(owner_id,request_id,connection_id,fingerprint,marker,
    scope,action,subject,head,base,edit_hash,state)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,'sent') ON CONFLICT(owner_id,request_id) DO UPDATE SET state='sent',marker=excluded.marker
    WHERE state='failed' AND fingerprint=excluded.fingerprint ON CONFLICT DO NOTHING`);
  const finish = db.prepare(`UPDATE pull_request_writes SET state=?,pull_key=?
    WHERE owner_id=? AND request_id=? AND marker=? AND state='sent'`);
  return (owner: string, id: string, repositoryId: string, target: string, input: PullRecheckDto | PullCommandDto) => {
    const request = input.requestId;
    const scope = sha256Hex(JSON.stringify([id, repositoryId, target, input.generation]));
    const prior = find.get(owner, request);
    if (prior && prior.scope !== scope) throw new ApiFailure('REQUEST_ID_REUSED');
    if (inFlight.has(request)) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
    if (!('action' in input) && (!prior || prior.state === 'failed')) throw new ApiFailure('PULL_NOT_SENT');
    const subject = 'action' in input ? (input.action === 'create' ? `source:${input.source}` : input.key) : prior!.subject;
    const lock = JSON.stringify([repositoryId, subject]);
    const fingerprint = sha256Hex(JSON.stringify([scope, input], [
      'action', 'generation', 'target', 'source', 'title', 'body', 'draft', 'key', 'head', 'base', 'revision', 'confirmed',
    ]));
    if (prior && 'action' in input && prior.fingerprint !== fingerprint) throw new ApiFailure('REQUEST_ID_REUSED');
    const marker = prior && prior.state !== 'failed' ? prior.marker : randomUUID();
    return {
      marker: `<!-- software-factory:pull:${marker} -->`, key: prior?.pull_key, pending: prior?.state === 'sent' ? prior : undefined,
      acquire() {
        if (active.has(lock)) throw new ApiFailure('ACTION_UNAVAILABLE');
        active.add(lock);
        inFlight.add(request);
      },
      release() { active.delete(lock); inFlight.delete(request); },
      dispatch(editHash: string | null) {
        if (!('action' in input)) throw new ApiFailure('ACTION_UNAVAILABLE');
        const result = reserve.run(owner, request, id, fingerprint, marker, scope, input.action, subject,
          'head' in input ? input.head : null, 'base' in input ? input.base : null, editHash);
        if (!result.changes) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
      },
      confirm(key: string) { finish.run('confirmed', key, owner, request, marker); return { key }; },
      refuse() { finish.run('failed', null, owner, request, marker); },
    };
  };
}
