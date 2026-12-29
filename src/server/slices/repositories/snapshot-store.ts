import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { IssueRowDto } from '../../../shared/slices/issues/schemas.js';
import type { PullRequestRowDto } from '../../../shared/slices/pull-requests/schemas.js';
import { classifyIssueView } from './provider.js';
import type { BoundRepositoryAccess, SnapshotSource } from './types.js';

interface StoredRow {
  ordinal: number;
  payload_json: string;
}

/** Publication shares the caller's transaction with access verification and the Sync outcome. */
export function createSnapshotStore(db: SQLite.Database, now: () => number) {
  const meta = db.prepare<[string, SnapshotSource, number], { revision: string | null; fetched_at: number | null; failed: number }>(
    'SELECT revision,fetched_at,failed FROM repository_sources WHERE connection_id=? AND source=? AND generation=?',
  );
  const page = db.prepare<[string, SnapshotSource, string, number, number], StoredRow>(`
    SELECT ordinal,payload_json FROM repository_rows WHERE connection_id=? AND source=? AND view_state=? AND ordinal>?
    ORDER BY ordinal LIMIT ?`);
  const prior = db.prepare<[string, SnapshotSource], StoredRow & { view_state: string }>(
    'SELECT view_state,ordinal,payload_json FROM repository_rows WHERE connection_id=? AND source=?',
  );
  const saveSource = db.prepare(`INSERT INTO repository_sources (connection_id,source,generation,revision,fetched_at,failed)
    VALUES (?,?,?,?,?,0) ON CONFLICT(connection_id,source) DO UPDATE SET
    generation=excluded.generation,revision=excluded.revision,fetched_at=excluded.fetched_at,failed=0`);
  const deleteRows = db.prepare('DELETE FROM repository_rows WHERE connection_id=? AND source=?');
  const invalidate = db.prepare('DELETE FROM repository_sources WHERE connection_id=? AND generation=?');
  const insertRow = db.prepare(
    'INSERT INTO repository_rows (connection_id,source,view_state,ordinal,payload_json) VALUES (?,?,?,?,?)',
  );
  const markSourceFailed = db.prepare(`INSERT INTO repository_sources (connection_id,source,generation,revision,fetched_at,failed)
    VALUES (?,?,?,NULL,NULL,1) ON CONFLICT(connection_id,source) DO UPDATE SET
    revision=CASE WHEN generation=excluded.generation THEN revision END,
    fetched_at=CASE WHEN generation=excluded.generation THEN fetched_at END,
    generation=excluded.generation,failed=1`);

  function matches(id: string, kind: SnapshotSource, rows: { view: string; payload: string }[]) {
    let count = 0;
    // Ordinals span all view buckets. The primary key makes a second match at the same ordinal impossible.
    for (const old of prior.iterate(id, kind)) {
      const next = rows[old.ordinal];
      if (!next || next.view !== old.view_state || next.payload !== old.payload_json) return false;
      count++;
    }
    return count === rows.length;
  }

  return {
    invalidateLocal({ id, generation, grantId }: BoundRepositoryAccess, code: string) {
      if (grantId !== null || !['LOCAL_GIT_CHANGED', 'LOCAL_GIT_UNSAFE', 'LOCAL_GIT_DRIFT'].includes(code)) return false;
      invalidate.run(id, generation);
      return true;
    },
    meta: meta.get.bind(meta),
    page: page.all.bind(page),
    save({ id, generation }: BoundRepositoryAccess, kind: SnapshotSource, rows: IssueRowDto[] | PullRequestRowDto[]) {
      const encoded = rows.map(row => ({
        view: kind === 'work_items' ? classifyIssueView(row as IssueRowDto) : row.state === 'merged' ? 'closed' : row.state,
        payload: JSON.stringify(row),
      }));
      const same = meta.get(id, kind, generation)?.revision && matches(id, kind, encoded);
      saveSource.run(id, kind, generation, randomUUID(), now());
      if (same) return;
      deleteRows.run(id, kind);
      encoded.forEach(({ view, payload }, index) => insertRow.run(id, kind, view, index, payload));
    },
    fail({ id, generation }: BoundRepositoryAccess, kind: SnapshotSource) {
      const retained = meta.get(id, kind, generation)?.revision;
      markSourceFailed.run(id, kind, generation);
      return retained ? 'unchanged' as const : 'failed' as const;
    },
  };
}
