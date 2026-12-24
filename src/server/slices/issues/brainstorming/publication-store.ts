import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { BrainstormPublication } from '../../../../shared/slices/issues/brainstorm.js';
import { ApiFailure, type ProblemCode } from '../../../core/http/problems.js';

export interface PublicationIntent {
  id: string;
  effectId: string;
  version: number;
  createdAt: number;
  state: 'reserved' | 'in_flight' | 'uncertain';
}

export function createPublicationStore(db: SQLite.Database, now: () => number, notify: (id: string) => void) {
  const pending = db.prepare<[string], PublicationIntent>(`
    SELECT board_id AS id,effect_id AS effectId,version,created_at AS createdAt,state
    FROM issue_brainstorm_publications WHERE board_id=? AND state IN ('reserved','in_flight','uncertain')`);
  const settlePublication = db.prepare(`UPDATE issue_brainstorm_publications SET state=?,result_json=?
    WHERE board_id=? AND effect_id=? AND (state IN ('in_flight','uncertain') OR (state='reserved' AND ?='failed'))`);
  const settleBoard = db.prepare(
    `UPDATE issue_brainstorms SET state=?,problem=?,sequence=sequence+1,updated_at=? WHERE id=?`,
  );
  const reservePublication = db.prepare(`INSERT INTO issue_brainstorm_publications
    (board_id,effect_id,version,state,created_at) VALUES (?,?,?,'reserved',?)
    ON CONFLICT(board_id) DO UPDATE SET effect_id=excluded.effect_id,version=excluded.version,
    state='reserved',created_at=excluded.created_at WHERE state='failed'`);
  const startPublication = db.prepare<[string], PublicationIntent>(`UPDATE issue_brainstorm_publications SET state='in_flight'
    WHERE board_id=? AND state='reserved'
    RETURNING board_id AS id,effect_id AS effectId,version,created_at AS createdAt,state`);
  const suspectStarted = db.prepare("UPDATE issue_brainstorm_publications SET state='uncertain' WHERE state='in_flight'");
  const failUnstarted = db.prepare("UPDATE issue_brainstorm_publications SET state='failed' WHERE state='reserved'");
  const markBoardsUncertain = db.prepare(`UPDATE issue_brainstorms SET state='uncertain',problem='ISSUE_UPDATE_UNCERTAIN',
    updated_at=?,sequence=sequence+1 WHERE state='publishing' AND id IN
    (SELECT board_id FROM issue_brainstorm_publications WHERE state='uncertain')`);
  const releaseBoards = db.prepare(`UPDATE issue_brainstorms SET state='ready',updated_at=?,sequence=sequence+1
    WHERE state='publishing'`);

  const settle = db.transaction((intent: PublicationIntent, state: 'confirmed' | 'uncertain' | 'failed',
    problem: ProblemCode | null, result: BrainstormPublication | null) => {
    const updated = settlePublication.run(
      state, result && JSON.stringify(result), intent.id, intent.effectId, state,
    );
    if (!updated.changes) throw new ApiFailure('BRAINSTORM_CHANGED');
    const next = state === 'confirmed' ? 'published' : state === 'uncertain' ? 'uncertain' :
      problem === 'BRAINSTORM_CHANGED' ? 'paused' : 'ready';
    settleBoard.run(next, problem, now(), intent.id);
  });

  return {
    // The approval command owns the surrounding transaction.
    reserve(id: string, version: number) {
      const inserted = reservePublication.run(id, randomUUID(), version, now());
      if (!inserted.changes) throw new ApiFailure('BRAINSTORM_CHANGED');
    },
    pending: (id: string) => pending.get(id),
    begin(id: string): PublicationIntent {
      const intent = startPublication.get(id);
      if (!intent) throw new ApiFailure('BRAINSTORM_CHANGED');
      return intent;
    },
    confirm(intent: PublicationIntent, result: BrainstormPublication) {
      settle.immediate(intent, 'confirmed', null, result);
      notify(intent.id);
    },
    uncertain(intent: PublicationIntent) {
      settle.immediate(intent, 'uncertain', 'ISSUE_UPDATE_UNCERTAIN', null);
      notify(intent.id);
    },
    refuse(intent: PublicationIntent, code: ProblemCode) {
      settle.immediate(intent, 'failed', code, null);
      notify(intent.id);
    },
    recover() {
      suspectStarted.run();
      failUnstarted.run();
      markBoardsUncertain.run(now());
      releaseBoards.run(now());
    },
  };
}
