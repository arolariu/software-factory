import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { EffectKind, EffectRecord, EffectState } from '../runs/types.js';

type EffectRow = {
  id: string; run_id: string; piece_id: string | null; kind: EffectKind; subject: string; state: EffectState;
  provider_ref: string | null; problem_code: string | null; connection_generation: number; attempts: number;
  reserved_at: number; updated_at: number;
};

const toEffect = (row: EffectRow): EffectRecord => ({
  id: row.id, runId: row.run_id, pieceId: row.piece_id, kind: row.kind, subject: row.subject, state: row.state,
  providerRef: row.provider_ref, problemCode: row.problem_code, connectionGeneration: row.connection_generation,
  attempts: row.attempts, reservedAt: row.reserved_at, updatedAt: row.updated_at,
});

// A ledger of external effects. Receipts hold only provider references and problem codes, never tokens or prompt
// text. Callers act only on an effect they began, and never act again while its outcome is uncertain.
export function createRunEffects(db: SQLite.Database, now: () => number = Date.now) {
  const insert = db.prepare(`INSERT INTO run_effects
    (id,run_id,piece_id,kind,subject,state,connection_generation,attempts,reserved_at,updated_at)
    VALUES (?,?,?,?,?,'reserved',?,0,?,?) ON CONFLICT(run_id,kind,subject) DO NOTHING`);
  const byKey = db.prepare<[string, EffectKind, string], EffectRow>('SELECT * FROM run_effects WHERE run_id=? AND kind=? AND subject=?');
  const markInFlight = db.prepare<[number, string], EffectRow>(`UPDATE run_effects SET state='in_flight',attempts=attempts+1,updated_at=?
    WHERE id=? AND state='reserved' RETURNING *`);
  const markConfirmed = db.prepare(`UPDATE run_effects SET state='confirmed',provider_ref=?,problem_code=NULL,updated_at=?
    WHERE id=? AND state<>'confirmed'`);
  const markOutcome = db.prepare("UPDATE run_effects SET state=?,problem_code=?,updated_at=? WHERE id=? AND state='in_flight'");
  const markReserved = db.prepare(`UPDATE run_effects SET state='reserved',problem_code=NULL,updated_at=?
    WHERE id=? AND state IN ('in_flight','uncertain','failed')`);
  const markDeferred = db.prepare(`UPDATE run_effects SET state='reserved',problem_code=NULL,attempts=attempts-1,updated_at=?
    WHERE id=? AND state='in_flight'`);
  const markAbandoned = db.prepare(`UPDATE run_effects SET state='failed',problem_code=?,updated_at=?
    WHERE id=? AND state IN ('in_flight','uncertain')`);
  const unsettled = db.prepare<[string], EffectRow>(`SELECT * FROM run_effects
    WHERE run_id=? AND state IN ('in_flight','uncertain','failed') ORDER BY reserved_at,rowid`);
<<<<<<< HEAD
  // A released or abandoned uncertain attempt may still complete after a negative read. Multiple attempts conservatively
  // retain that possibility even when a later refusal or confirmation overwrote the earlier problem code.
  const stopConflicts = db.prepare<[string], EffectRow>(`SELECT * FROM run_effects
    WHERE run_id=? AND kind IN ('merge_pull','mark_ready') AND
      (state IN ('in_flight','uncertain') OR (state='reserved' AND attempts>0)
        OR (state='failed' AND (problem_code='PROVIDER_ERROR' OR attempts>1))
        OR (state='confirmed' AND kind='mark_ready' AND attempts>1))
    ORDER BY reserved_at,rowid`);
=======
  const byPrefixCount = db.prepare<[string, EffectKind, string, string], { total: number }>(
    'SELECT COUNT(*) AS total FROM run_effects WHERE run_id=? AND kind=? AND substr(subject,1,length(?))=?',
  );
>>>>>>> d1dfc323c19f31f9f27232a413ab4c8a6eb01b1a
  const interrupted = db.prepare("UPDATE run_effects SET state='uncertain',updated_at=? WHERE state='in_flight'");

  function find(runId: string, kind: EffectKind, subject: string): EffectRecord | undefined {
    const row = byKey.get(runId, kind, subject);
    return row && toEffect(row);
  }

  return {
    reserve: db.transaction((input: { runId: string; pieceId: string | null; kind: EffectKind; subject: string; generation: number }) => {
      const at = now();
      insert.run(randomUUID(), input.runId, input.pieceId, input.kind, input.subject, input.generation, at, at);
      return find(input.runId, input.kind, input.subject) as EffectRecord;
    }).immediate,
    begin(id: string): EffectRecord | undefined {
      const row = markInFlight.get(now(), id);
      return row && toEffect(row);
    },
    confirm(id: string, providerRef: string): void { markConfirmed.run(providerRef, now(), id); },
    uncertain(id: string, problemCode: string): void { markOutcome.run('uncertain', problemCode, now(), id); },
    fail(id: string, problemCode: string): void { markOutcome.run('failed', problemCode, now(), id); },
    release(id: string): void { markReserved.run(now(), id); },
    // Returns an attempt that the provider turned away before acting (a rate limit, or grants that no longer act for the
    // requester) to its reservation without counting it: only attempts whose outcome went uncertain count.
    defer(id: string): void { markDeferred.run(now(), id); },
    // Concludes an effect whose outcome stayed unknown too long, as if it had failed; only a release acts on it again.
    abandon(id: string, problemCode: string): void { markAbandoned.run(problemCode, now(), id); },
    find,
    countByPrefix(runId: string, kind: EffectKind, prefix: string): number {
      return byPrefixCount.get(runId, kind, prefix, prefix)?.total ?? 0;
    },
    unsettled(runId: string): EffectRecord[] { return unsettled.all(runId).map(toEffect); },
    stopConflicts(runId: string): EffectRecord[] { return stopConflicts.all(runId).map(toEffect); },
    recoverInterrupted(): number { return interrupted.run(now()).changes; },
  };
}
export type RunEffects = ReturnType<typeof createRunEffects>;
