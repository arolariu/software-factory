import type SQLite from 'better-sqlite3';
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
}

export function informationStore(db: SQLite.Database) {
  const select = `SELECT sequence, connection_id AS connectionId, generation, request_id AS requestId,
    fingerprint, repository_key AS repositoryKey, source_commit AS source, parent, digest, marker,
    author_hash AS authorHash, state, head, adopted FROM repository_information_operations`;
  const latest = db.prepare<[string, number], Row>(`${select} WHERE connection_id=? AND generation=?
    AND state='confirmed' ORDER BY sequence DESC LIMIT 1`);
  const previous = db.prepare<[string, number, string], Row>(`${select} WHERE connection_id=? AND generation=? AND request_id=?`);
  const pending = db.prepare<[string], Row>(`${select} WHERE repository_key=? AND state IN ('staging','sent')`);
  const published = db.prepare<[string]>('SELECT 1 FROM repository_information_operations WHERE repository_key=? AND state=\'confirmed\' LIMIT 1');
  const insert = db.prepare<Omit<Row, 'sequence'>>(`INSERT INTO repository_information_operations
    (connection_id,generation,request_id,fingerprint,repository_key,source_commit,parent,digest,marker,author_hash,state,head,adopted)
    VALUES (@connectionId,@generation,@requestId,@fingerprint,@repositoryKey,@source,@parent,@digest,@marker,@authorHash,@state,@head,@adopted)`);
  const dispatch = db.prepare<[string, number]>(`UPDATE repository_information_operations SET state='sent',digest=?,adopted=0
    WHERE sequence=? AND state='staging'`);
  const finish = db.prepare<[string | null, string, number]>(`UPDATE repository_information_operations SET head=?,state=?
    WHERE sequence=? AND state IN ('staging','sent')`);
  return {
    latest: (id: string, generation: number) => latest.get(id, generation),
    previous: (id: string, generation: number, request: string) => previous.get(id, generation, request),
    pending: (key: string) => pending.get(key),
    published: (key: string) => !!published.get(key),
    reserve: (row: Omit<Row, 'sequence'>) => Number(insert.run(row).lastInsertRowid),
    dispatch: (sequence: number, digest: string) => {
      if (!dispatch.run(digest, sequence).changes) throw new Error('UNVERIFIED');
    },
    finish: (sequence: number, head: string | null) => finish.run(head, head ? 'confirmed' : 'failed', sequence),
  };
}
