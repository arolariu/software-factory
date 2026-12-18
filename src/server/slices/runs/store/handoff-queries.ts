import { isDeepStrictEqual } from 'node:util';
import Type from 'typebox';
import Value from 'typebox/value';
import { HTTPS_URL_PATTERN } from '../../../../shared/core/constants.js';
import { id, nullable, strictObject } from '../../../../shared/core/schemas.js';
import { RUN_GUIDANCE_MAX_LENGTH } from '../../../../shared/slices/runs/constants.js';
import { repoRelativePathSchema } from '../instructions/primitives.js';
import type { PieceDecision, PieceDecisionRecord, ReviewControl, ScopeHold } from '../types.js';
import {
  toPieceDecisionRecord, type PieceDecisionRow, type ReviewControlRow, type RunStoreContext, type ScopeHoldRow, type SessionRow,
} from './row-mappers.js';

const paths = Type.Array(repoRelativePathSchema, { maxItems: 20 });
const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const sha = Type.String({ pattern: '^[0-9a-f]{40}(?:[0-9a-f]{24})?$' });
const code = Type.String({ pattern: '^[a-zA-Z][a-zA-Z0-9_]{0,79}$' });
const ref = Type.String({ minLength: 1, maxLength: 200, pattern: '^\\S+$' });
const decisionSchema = strictObject({
  id, ownershipEpoch: positive, reviewAttempt: positive, reviewedSha: sha, branchHeadSha: sha,
  evidenceDigest: Type.String({ pattern: '^[0-9a-f]{64}$' }), reason: code,
  disposition: Type.Enum(['pending', 'requested', 'claimed', 'accepted']),
  claimedSessionId: nullable(id),
  guidance: nullable(Type.String({ minLength: 1, maxLength: RUN_GUIDANCE_MAX_LENGTH, pattern: '^[^\\u0000]+$' })),
  failingChecks: Type.Array(strictObject({
    name: Type.String({ minLength: 1, maxLength: 300, pattern: '\\S' }),
    outcome: code,
    url: nullable(Type.String({ pattern: HTTPS_URL_PATTERN, maxLength: 2_000 })),
    unrelated: Type.Optional(strictObject({ beforeRef: ref, afterRef: ref })),
  }), { maxItems: 100 }),
  nativeReview: nullable(strictObject({
    pullNumber: positive, headSha: sha, providerRef: ref, findingCount: Type.Integer({ minimum: 0 }),
  })),
});

function checkedDecision(value: unknown): PieceDecision {
  if (!Value.Check(decisionSchema, value) ||
      (value.disposition === 'claimed') !== (value.claimedSessionId !== null) ||
      (value.guidance !== null && value.disposition !== 'requested' && value.disposition !== 'claimed')) {
    throw new TypeError('INVALID_PIECE_DECISION');
  }
  return value;
}

export function createHandoffQueries(ctx: RunStoreContext) {
  const { db, runInTx, touchOwnedSnapshotVersion } = ctx;
  const session = db.prepare<[string, string | null, string], Pick<SessionRow, 'role' | 'head_sha'>>(
    'SELECT role,head_sha FROM run_sessions WHERE run_id=? AND piece_id IS ? AND id=?',
  );
  const holdRow = db.prepare<[string], ScopeHoldRow>('SELECT * FROM run_phase_holds WHERE run_id=?');
  const clearHold = db.prepare('DELETE FROM run_phase_holds WHERE run_id=?');
  const writeHold = db.prepare(`INSERT INTO run_phase_holds
    (run_id,hold_id,pass,session_row_id,piece_id,attempt,base_sha,start_sha,observed_head_sha,branch_name,pull_number,cause,paths_json)
    VALUES (@runId,@id,@pass,@sessionRowId,@pieceId,@attempt,@baseSha,@startSha,@observedHeadSha,@branchName,@pullNumber,@cause,@pathsJson)
    ON CONFLICT(run_id) DO UPDATE SET hold_id=@id,pass=@pass,session_row_id=@sessionRowId,piece_id=@pieceId,
      attempt=@attempt,base_sha=@baseSha,start_sha=@startSha,observed_head_sha=@observedHeadSha,
      branch_name=@branchName,pull_number=@pullNumber,cause=@cause,paths_json=@pathsJson`);
  const controlRow = db.prepare<[string, string], ReviewControlRow>(
    'SELECT * FROM run_piece_review_controls WHERE run_id=? AND piece_id=?',
  );
  const insertControl = db.prepare(`INSERT INTO run_piece_review_controls
    (run_id,piece_id,version,piece_start_sha,automatic_closed,owner_cycles,last_unchanged_fix_attempt,decision_json)
    VALUES (@runId,@pieceId,@version,@pieceStartSha,@automaticClosed,@ownerCycles,@lastUnchangedFixAttempt,@decisionJson)
    ON CONFLICT(run_id,piece_id) DO NOTHING`);
  const replaceControl = db.prepare(`UPDATE run_piece_review_controls
    SET version=@version,automatic_closed=@automaticClosed,owner_cycles=@ownerCycles,
      last_unchanged_fix_attempt=@lastUnchangedFixAttempt,decision_json=@decisionJson
    WHERE run_id=@runId AND piece_id=@pieceId AND version=@expectedVersion AND @version=version+1
      AND piece_start_sha IS @pieceStartSha AND automatic_closed<=@automaticClosed AND owner_cycles<=@ownerCycles`);
  const insertDecision = db.prepare(`INSERT INTO run_piece_decisions
    (run_id,piece_id,decision_id,request_id,version,ownership_epoch,review_attempt,reviewed_sha,branch_head_sha,
      evidence_digest,reason,action,decided_at)
    VALUES (@runId,@pieceId,@id,@requestId,@version,@ownershipEpoch,@reviewAttempt,@reviewedSha,@branchHeadSha,
      @evidenceDigest,@reason,@action,@decidedAt)`);
  const decisionRows = db.prepare<[string], PieceDecisionRow>(
    'SELECT * FROM run_piece_decisions WHERE run_id=? ORDER BY decided_at,rowid',
  );

  function scopeHold(runId: string): ScopeHold | null {
    const row = holdRow.get(runId);
    if (!row) return null;
    const offending: unknown = JSON.parse(row.paths_json);
    if (!Value.Check(paths, offending)) throw new TypeError('INVALID_SCOPE_HOLD');
    return {
      id: row.hold_id, pass: row.pass, sessionRowId: row.session_row_id, pieceId: row.piece_id, attempt: row.attempt,
      baseSha: row.base_sha, startSha: row.start_sha, observedHeadSha: row.observed_head_sha,
      branchName: row.branch_name, pullNumber: row.pull_number, cause: row.cause, paths: offending,
    };
  }

  const setScopeHold = runInTx((runId: string, hold: ScopeHold | null): void => {
    if (isDeepStrictEqual(scopeHold(runId), hold)) return;
    if (hold === null) {
      clearHold.run(runId);
    } else {
      if (!Value.Check(id, hold.id) || !Value.Check(paths, hold.paths) ||
          (hold.sessionRowId !== null && !session.get(runId, hold.pieceId, hold.sessionRowId))) {
        throw new TypeError('INVALID_SCOPE_HOLD');
      }
      writeHold.run({ ...hold, runId, pathsJson: JSON.stringify(hold.paths) });
    }
    touchOwnedSnapshotVersion(runId);
  });

  const saveReviewControl = runInTx((
    runId: string, pieceId: string, expectedVersion: number | null, next: ReviewControl,
  ): boolean => {
    const decision = next.decision === null ? null : checkedDecision(next.decision);
    if (decision?.claimedSessionId) {
      const fix = session.get(runId, pieceId, decision.claimedSessionId);
      if (fix?.role !== 'implementer' || fix.head_sha !== decision.branchHeadSha) {
        throw new TypeError('PIECE_DECISION_SESSION_MISMATCH');
      }
    }
    const write = expectedVersion === null ? insertControl : replaceControl;
    const result = write.run({
      ...next, runId, pieceId, expectedVersion, automaticClosed: Number(next.automaticClosed),
      decisionJson: decision === null ? null : JSON.stringify(decision),
    });
    if (!result.changes) return false;
    touchOwnedSnapshotVersion(runId);
    return true;
  });

  const recordPieceDecision = runInTx((row: PieceDecisionRecord): void => {
    if (!Value.Check(id, row.id) || !Value.Check(id, row.requestId)) throw new TypeError('INVALID_PIECE_DECISION');
    insertDecision.run(row);
    touchOwnedSnapshotVersion(row.runId);
  });

  return {
    scopeHold,
    setScopeHold,
    reviewControl(runId: string, pieceId: string): ReviewControl | null {
      const row = controlRow.get(runId, pieceId);
      if (!row) return null;
      return {
        version: row.version, pieceStartSha: row.piece_start_sha, automaticClosed: row.automatic_closed === 1,
        ownerCycles: row.owner_cycles, lastUnchangedFixAttempt: row.last_unchanged_fix_attempt,
        decision: row.decision_json === null ? null : checkedDecision(JSON.parse(row.decision_json)),
      };
    },
    saveReviewControl,
    recordPieceDecision,
    pieceDecisions(runId: string): PieceDecisionRecord[] {
      return decisionRows.all(runId).map(toPieceDecisionRecord);
    },
  };
}
