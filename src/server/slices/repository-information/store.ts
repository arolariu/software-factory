import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import type { WriteReceipt } from './publication.js';

interface Row extends WriteReceipt {
  sequence: number;
  fingerprint: string;
  head: string | null;
  state: 'staging' | 'sent' | 'confirmed' | 'failed';
  adopted: number;
  requestId: string;
  connectionId: string;
  generation: number;
  repositoryKey: string;
  scopeDigest: string | null;
}

interface Approval {
  ref: string;
  policy: number;
  expected: string;
  groups: readonly string[];
}

export function receiptFingerprint(fingerprint: string, scopeDigest: string | null) {
  return scopeDigest === null ? fingerprint : sha256Hex(canonicalJson([fingerprint, scopeDigest]));
}

function approvals(db: SQLite.Database) {
  type Binding = [string, number, string, string, number];
  const binding = 'connection_id=? AND generation=? AND repository_key=? AND source_ref=? AND policy=?';
  const read = db.prepare<Binding, { group_digest: string; revision: string }>(
    `SELECT group_digest,revision FROM repository_information_scope WHERE ${binding} ORDER BY group_digest`);
  const remove = db.prepare<Binding>(`DELETE FROM repository_information_scope WHERE ${binding}`);
  const grant = db.prepare<[...Binding, string, string]>(`INSERT INTO repository_information_scope
    (connection_id,generation,repository_key,source_ref,policy,group_digest,revision) VALUES (?,?,?,?,?,?,?)`);

  function scope(...key: Binding) {
    const rows = read.all(...key);
    const groups = rows.map(row => row.group_digest);
    const digest = sha256Hex(canonicalJson([key, rows]));
    return { groups, digest };
  }
  function scopeFor(id: string, generation: number, repositoryKey: string, ref: string, policy: number): readonly string[] {
    return scope(id, generation, repositoryKey, ref, policy).groups;
  }
  function replace(row: Omit<Row, 'sequence' | 'scopeDigest'>, approval: Approval) {
    const key: Binding = [row.connectionId, row.generation, row.repositoryKey, approval.ref, approval.policy];
    const current = scope(...key);
    if (current.digest !== approval.expected || !approval.groups.length) throw new ApiFailure('ACTION_UNAVAILABLE');
    const groups = approval.groups.toSorted();
    if (current.groups.length === groups.length && groups.every((id, i) => id === current.groups[i])) return current.digest;
    // A → B → A is a new decision: neither a cached stage nor an old review can revive the original A.
    remove.run(...key);
    const revision = randomUUID();
    for (const group of groups) grant.run(...key, group, revision);
    return scope(...key).digest;
  }
  return { scope, scopeFor, replace };
}

export function informationStore(db: SQLite.Database) {
  const consent = approvals(db);
  const select = `SELECT sequence, connection_id AS connectionId, generation, request_id AS requestId,
    fingerprint, repository_key AS repositoryKey, source_commit AS source, parent, digest, marker,
    author_hash AS authorHash, state, head, adopted, scope_digest AS scopeDigest FROM repository_information_operations`;
  const latest = db.prepare<[string, number], Row>(`${select} WHERE connection_id=? AND generation=?
    AND state='confirmed' ORDER BY sequence DESC LIMIT 1`);
  const previous = db.prepare<[string, number, string], Row>(`${select} WHERE connection_id=? AND generation=? AND request_id=?`);
  const pending = db.prepare<[string], Row>(`${select} WHERE repository_key=? AND state IN ('staging','sent')`);
  const published = db.prepare<[string]>('SELECT 1 FROM repository_information_operations WHERE repository_key=? AND state=\'confirmed\' LIMIT 1');
  const insert = db.prepare<Omit<Row, 'sequence'>>(`INSERT INTO repository_information_operations
    (connection_id,generation,request_id,fingerprint,repository_key,source_commit,parent,digest,marker,author_hash,state,head,adopted,scope_digest)
    VALUES (@connectionId,@generation,@requestId,@fingerprint,@repositoryKey,@source,@parent,@digest,@marker,@authorHash,@state,@head,@adopted,@scopeDigest)`);
  const reserve = db.transaction((row: Omit<Row, 'sequence' | 'scopeDigest'>, approval: Approval) => {
    const scopeDigest = consent.replace(row, approval);
    const fingerprint = receiptFingerprint(row.fingerprint, scopeDigest);
    const sequence = Number(insert.run({ ...row, scopeDigest, fingerprint }).lastInsertRowid);
    return { sequence, scopeDigest };
  });
  const dispatch = db.prepare<[string, number]>(`UPDATE repository_information_operations SET state='sent',digest=?,adopted=0
    WHERE sequence=? AND state='staging'`);
  const finish = db.prepare<[string | null, string, string | null, number]>(`UPDATE repository_information_operations
    SET head=?,state=?,digest=coalesce(?,digest)
    WHERE sequence=? AND state IN ('staging','sent')`);
  return {
    scope: consent.scope,
    scopeFor: consent.scopeFor,
    latest: (id: string, generation: number) => latest.get(id, generation),
    previous: (id: string, generation: number, request: string) => previous.get(id, generation, request),
    pending: (key: string) => pending.get(key),
    published: (key: string) => !!published.get(key),
    reserve: reserve.immediate,
    dispatch: (sequence: number, digest: string) => {
      if (!dispatch.run(digest, sequence).changes) throw new Error('UNVERIFIED');
    },
    finish: (sequence: number, head: string | null, verifiedDigest: string | null = null) =>
      finish.run(head, head ? 'confirmed' : 'failed', verifiedDigest, sequence),
  };
}
