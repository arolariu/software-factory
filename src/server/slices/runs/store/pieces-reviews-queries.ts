import { randomUUID } from 'node:crypto';
import { ApiFailure } from '../../../core/http/problems.js';
import type { LocalEntry } from '../../../../shared/slices/artifacts/local-records.js';
import { historyEntry, parseHistoryEntry } from '../local-checkpoint.js';
import {
  runLimits,
  type PieceDecisionRecord,
  type PieceRecord,
  type PieceState,
  type Plan,
  type RevisionRecord,
  type RoundRecord,
  type SessionRecord,
  type SessionRole,
} from '../types.js';
import { MAX_STORE_EVENT_ID_CHARS } from './constants.js';
import {
  toPiece,
  toRevision,
  toRound,
  toSession,
  type ClosedPr,
  type NewSession,
  type PiecePatch,
  type PieceRow,
  type RevisionRow,
  type RoundPatch,
  type RoundRow,
  type RunStoreContext,
  type SessionPatch,
  type SessionRow,
} from './row-mappers.js';

/** Builds plan-revision, piece, session, and review-round persistence queries. */
export function createPiecesAndReviewsQueries(ctx: RunStoreContext) {
  const { db, now, runInTx, load, touchOwnedSnapshotVersion, persistProjectedActivity } = ctx;
  const localRun = db.prepare<[string]>(`SELECT 1 FROM runs r JOIN repositories p ON p.id=r.repo_id
    WHERE r.id=? AND r.sync_mode='owned' AND p.provider='local_git'`);
  const historyRows = db.prepare<[string], { path: string; bytes: Buffer }>(
    'SELECT path,bytes FROM run_local_history WHERE run_id=? ORDER BY path');
  const saveHistory = db.prepare(`INSERT INTO run_local_history (run_id,path,bytes) VALUES (?,?,?)
    ON CONFLICT(run_id,path) DO UPDATE SET bytes=excluded.bytes WHERE bytes=excluded.bytes`);
  function queueLocalHistory(runId: string, entry: LocalEntry) {
    parseHistoryEntry(runId, entry);
    if (!saveHistory.run(runId, entry.path, entry.bytes).changes) throw new ApiFailure('LOCAL_GIT_DRIFT');
  }

  const revisionRows = db.prepare<[string], RevisionRow>(
    'SELECT * FROM run_plan_revisions WHERE run_id=? ORDER BY revision',
  );
  const lastRevision = db.prepare<[string], { last: number | null }>(
    'SELECT max(revision) AS last FROM run_plan_revisions WHERE run_id=?',
  );
  const insertRevision = db.prepare(
    `INSERT INTO run_plan_revisions (run_id,revision,plan_json,head_sha,outside_files,created_at)
    VALUES (?,?,?,?,?,?)`,
  );
  const clearPlanning = db.prepare(
    `UPDATE runs SET pending_feedback=NULL,plan_correction_used=0,updated_at=?,
      snapshot_version=CASE WHEN sync_mode='owned' THEN snapshot_version+1 ELSE snapshot_version END
      WHERE id=?`,
  );
  const decide = db.prepare(
    `UPDATE run_plan_revisions SET decision=?,feedback=?,decided_at=?
    WHERE run_id=? AND revision=? AND decision IS NULL AND NOT EXISTS (SELECT 1 FROM run_plan_revisions approved
      WHERE approved.run_id=run_plan_revisions.run_id AND approved.decision='approve')`,
  );
  const insertPiece = db.prepare(
    `INSERT INTO run_pieces (run_id,piece_id,ordinal,title,scope,acceptance_checks,depends_on,state,updated_at)
    VALUES (?,?,?,?,?,?,?,'pending',?)`,
  );
  const pieceRows = db.prepare<[string], PieceRow>(
    'SELECT * FROM run_pieces WHERE run_id=? ORDER BY ordinal',
  );
  const pieceRow = db.prepare<[string, string], PieceRow>(
    'SELECT * FROM run_pieces WHERE run_id=? AND piece_id=?',
  );
  const writePiece = db.prepare(
    `UPDATE run_pieces SET state=?,blocker=?,issue_number=?,issue_id=?,issue_url=?,pr_number=?,pr_url=?,
    head_sha=?,head_ref=?,rounds_used=?,open_findings=?,checks=?,checks_passed=?,checks_total=?,checks_wait_started_at=?,
    assigned_at=?,attempts=?,retry_guidance=?,updated_at=? WHERE run_id=? AND piece_id=?`,
  );
  const appendClosed = db.prepare(
    `UPDATE run_pieces SET closed_prs=json_insert(closed_prs,'$[#]',json(?)),updated_at=?
    WHERE run_id=? AND piece_id=? AND NOT EXISTS (SELECT 1 FROM json_each(closed_prs) WHERE json_extract(value,'$.number')=?)`,
  );
  const closedPrRows = db.prepare<[string], { piece_id: string; closed_prs: string }>(
    "SELECT piece_id,closed_prs FROM run_pieces WHERE run_id=? AND closed_prs<>'[]' ORDER BY ordinal",
  );
  const sessionRows = db.prepare<[string], SessionRow>(
    'SELECT * FROM run_sessions WHERE run_id=? ORDER BY created_at,rowid',
  );
  const sessionRow = db.prepare<[string], SessionRow>('SELECT * FROM run_sessions WHERE id=?');
  const activeSessionRow = db.prepare<[string, SessionRole, string | null], SessionRow>(
    `SELECT * FROM run_sessions
    WHERE run_id=? AND role=? AND piece_id IS ? AND active=1 ORDER BY created_at DESC,rowid DESC LIMIT 1`,
  );
  // Record the launch head before the first session. Never infer a baseline from a retry or an upgraded review.
  const startPiece = db.prepare(`INSERT INTO run_piece_review_controls (run_id,piece_id,version,piece_start_sha)
    SELECT run_id,piece_id,1,@headSha FROM run_pieces
    WHERE run_id=@runId AND piece_id=@pieceId AND state='pending' AND attempts=0 AND assigned_at IS NULL AND rounds_used=0
      AND NOT EXISTS (SELECT 1 FROM run_sessions WHERE run_id=@runId AND piece_id=@pieceId)
    ON CONFLICT(run_id,piece_id) DO NOTHING`);
  const insertSession = db.prepare<unknown[], SessionRow>(
    `INSERT INTO run_sessions (id,run_id,piece_id,role,work_mode,model,
    reasoning_effort,session_id,head_sha,pending_turn_id,model_source,active,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?,?)
    ON CONFLICT DO NOTHING RETURNING *`,
  );
  const writeSession = db.prepare(
    `UPDATE run_sessions SET model=?,model_source=?,session_id=?,session_url=?,pending_turn_id=?,provider_state=?,
    observed_at=?,read_marker=?,turn_ended_at=?,active=?,usage_source=?,ai_credits=?,premium_requests=?,updated_at=? WHERE id=?`,
  );
  const roundRows = db.prepare<[string, string], RoundRow>(
    'SELECT * FROM run_review_rounds WHERE run_id=? AND piece_id=? ORDER BY attempt',
  );
  const latestRound = db.prepare<[string, string], RoundRow>(
    'SELECT * FROM run_review_rounds WHERE run_id=? AND piece_id=? ORDER BY attempt DESC LIMIT 1',
  );
  const roundRow = db.prepare<[string, string, number], RoundRow>(
    'SELECT * FROM run_review_rounds WHERE run_id=? AND piece_id=? AND attempt=?',
  );
  const insertRound = db.prepare<
    Pick<RoundRecord, 'runId' | 'pieceId' | 'headSha' | 'reviewerSession'> & { at: number },
    RoundRow
  >(
    `INSERT INTO run_review_rounds (run_id,piece_id,attempt,head_sha,reviewer_session,state,counted,created_at,updated_at)
    SELECT @runId,@pieceId,coalesce(max(attempt),0)+1,@headSha,@reviewerSession,'reviewing',0,@at,@at
      FROM run_review_rounds WHERE run_id=@runId AND piece_id=@pieceId
    RETURNING *`,
  );
  const writeRound = db.prepare(
    `UPDATE run_review_rounds SET state=?,counted=?,verdict_json=?,comment_id=?,follow_up_ref=?,
    api_review_status=?,api_review_head_sha=?,api_review_provider_ref=?,api_review_requested_at=?,api_review_completed_at=?,
    api_review_reason=?,api_review_finding_count=?,updated_at=?
    WHERE run_id=? AND piece_id=? AND attempt=?`,
  );

  const appendRevision = db.transaction(
    (runId: string, plan: Plan, read?: { headSha: string; outsideFiles: number }) => {
      const revision = (lastRevision.get(runId)?.last ?? 0) + 1;
      if (revision > runLimits.maxPlanRevisions) throw new ApiFailure('PLAN_DECISION_CLOSED');
      const at = now();
      insertRevision.run(
        runId,
        revision,
        JSON.stringify(plan),
        read?.headSha ?? null,
        read?.outsideFiles ?? null,
        at,
      );
      clearPlanning.run(at, runId);
      if (localRun.get(runId)) {
        if (!read) throw new ApiFailure('LOCAL_GIT_CHANGED');
        queueLocalHistory(runId, historyEntry({
          schemaVersion: 1, kind: 'plan', runId, revision, plan, ...read, createdAt: at,
        }));
      }
      return revision;
    },
  );
  const decideRevisionTxn = db.transaction(
    (
      runId: string,
      revision: number,
      decision: 'approve' | 'request_changes' | 'reject',
      feedback: string | null,
    ): void => {
      const decidedAt = now();
      if (decide.run(decision, feedback, decidedAt, runId, revision).changes === 0) {
        throw new ApiFailure('PLAN_DECISION_CLOSED');
      }
      if (localRun.get(runId)) {
        const headSha = revisionRows.all(runId).find((r) => r.revision === revision)?.head_sha;
        if (!headSha) throw new ApiFailure('LOCAL_GIT_CHANGED');
        queueLocalHistory(runId, historyEntry({
          schemaVersion: 1, kind: 'decision', runId, revision, headSha, decision, feedback, decidedAt,
        }));
      }
      touchOwnedSnapshotVersion(runId);
    },
  );
  const createPieces = db.transaction((runId: string, plan: Plan) => {
    const at = now();
    plan.pieces.forEach((piece, index) =>
      insertPiece.run(
        runId,
        piece.id,
        index + 1,
        piece.title,
        piece.scope,
        JSON.stringify(piece.acceptanceChecks),
        JSON.stringify(piece.dependsOn),
        at,
      ),
    );
    if (plan.pieces.length > 0) touchOwnedSnapshotVersion(runId);
  });
  const updatePiece = runInTx(
    (runId: string, pieceId: string, patch: PiecePatch, expected?: readonly PieceState[]) => {
      const row = pieceRow.get(runId, pieceId);
      if (!row || (expected && !expected.includes(row.state))) return false;
      const prev = toPiece(row);
      const next = { ...prev, ...patch };
      const at = now();
      writePiece.run(
        next.state,
        next.blocker,
        next.issueNumber,
        next.issueId,
        next.issueUrl,
        next.prNumber,
        next.prUrl,
        next.headSha,
        next.headRef,
        next.roundsUsed,
        next.openFindings,
        next.checks,
        next.checksPassed,
        next.checksTotal,
        next.checksWaitStartedAt,
        next.assignedAt,
        next.attempts,
        next.retryGuidance,
        at,
        runId,
        pieceId,
      );
      const changed =
        next.state !== prev.state ||
        next.blocker !== prev.blocker ||
        next.issueNumber !== prev.issueNumber ||
        next.issueId !== prev.issueId ||
        next.issueUrl !== prev.issueUrl ||
        next.prNumber !== prev.prNumber ||
        next.prUrl !== prev.prUrl ||
        next.headSha !== prev.headSha ||
        next.headRef !== prev.headRef ||
        next.roundsUsed !== prev.roundsUsed ||
        next.openFindings !== prev.openFindings ||
        next.checks !== prev.checks ||
        next.checksPassed !== prev.checksPassed ||
        next.checksTotal !== prev.checksTotal ||
        next.checksWaitStartedAt !== prev.checksWaitStartedAt ||
        next.assignedAt !== prev.assignedAt ||
        next.attempts !== prev.attempts ||
        next.retryGuidance !== prev.retryGuidance;
      if (changed) touchOwnedSnapshotVersion(runId);
      const checksChanged =
        next.checks !== null &&
        (next.checks !== prev.checks ||
          next.checksPassed !== prev.checksPassed ||
          next.checksTotal !== prev.checksTotal ||
          next.headSha !== prev.headSha);
      if (checksChanged) {
        const run = load(runId);
        if (run && run.syncMode === 'owned') {
          const eventId = `engine:checks:${pieceId}:${next.headSha ?? 'none'}`.slice(
            0,
            MAX_STORE_EVENT_ID_CHARS,
          );
          const transitionOrdinal = ctx.countActivityEventsByEventId(runId, eventId) + 1;
          const sourceVersion =
            `${eventId}:t${transitionOrdinal}:${next.checks}:${next.checksPassed ?? 'null'}:${next.checksTotal ?? 'null'}`.slice(
              0,
              MAX_STORE_EVENT_ID_CHARS,
            );
          const summary =
            next.checksTotal !== null
              ? `Checks ${next.checks} (${next.checksPassed ?? 0}/${next.checksTotal})`
              : `Checks ${next.checks}`;
          persistProjectedActivity({
            runId,
            pieceId,
            sessionRowId: null,
            runtimeSource: 'engine',
            eventId,
            sourceVersion,
            sdkType: 'engine.checks_updated',
            category: 'lifecycle',
            level: next.checks === 'failed' ? 2 : 3,
            status:
              next.checks === 'passed'
                ? 'succeeded'
                : next.checks === 'failed'
                  ? 'failed'
                  : next.checks === 'pending' || next.checks === 'awaiting_approval'
                    ? 'running'
                    : 'info',
            title: summary,
            payload: {
              pieceId,
              checks: next.checks,
              checksPassed: next.checksPassed,
              checksTotal: next.checksTotal,
              headSha: next.headSha,
            },
            occurredAt: at,
          });
        }
      }
      return true;
    },
  );
  const appendClosedPrTxn = db.transaction((runId: string, pieceId: string, pr: ClosedPr): void => {
    if (
      appendClosed.run(JSON.stringify({ number: pr.number, url: pr.url }), now(), runId, pieceId, pr.number)
        .changes > 0
    ) {
      touchOwnedSnapshotVersion(runId);
    }
  });
  const addSessionTxn = db.transaction((session: NewSession): SessionRecord => {
    const at = now();
    if (session.startsPiece) {
      if (session.role !== 'implementer' || !session.pieceId || !session.headSha) throw new TypeError('INVALID_PIECE_START');
      startPiece.run(session);
    }
    const row = insertSession.get(
      randomUUID(),
      session.runId,
      session.pieceId,
      session.role,
      session.workMode,
      session.model,
      session.reasoningEffort,
      session.sessionId,
      session.headSha,
      session.pendingTurnId,
      session.modelSource ?? null,
      at,
      at,
    );
    if (!row) throw new ApiFailure('PIECE_BUSY');
    touchOwnedSnapshotVersion(session.runId);
    return toSession(row);
  });
  const updateSession = db.transaction((id: string, patch: SessionPatch) => {
    const row = sessionRow.get(id);
    if (!row) return;
    const prev = toSession(row);
    const next = { ...prev, ...patch };
    const usage = next.usage ?? { aiCredits: null, premiumRequests: null };
    writeSession.run(
      next.model,
      next.modelSource ?? null,
      next.sessionId,
      next.sessionUrl,
      next.pendingTurnId,
      next.providerState,
      next.observedAt,
      next.readMarker,
      next.turnEndedAt,
      Number(next.active),
      next.usageSource,
      usage.aiCredits,
      usage.premiumRequests,
      now(),
      id,
    );
    const prevUsage = prev.usage ?? { aiCredits: null, premiumRequests: null };
    const changed =
      next.model !== prev.model ||
      (next.modelSource ?? null) !== (prev.modelSource ?? null) ||
      next.sessionId !== prev.sessionId ||
      next.sessionUrl !== prev.sessionUrl ||
      next.pendingTurnId !== prev.pendingTurnId ||
      next.providerState !== prev.providerState ||
      next.readMarker !== prev.readMarker ||
      next.turnEndedAt !== prev.turnEndedAt ||
      next.active !== prev.active ||
      next.usageSource !== prev.usageSource ||
      usage.aiCredits !== prevUsage.aiCredits ||
      usage.premiumRequests !== prevUsage.premiumRequests;
    if (changed) touchOwnedSnapshotVersion(row.run_id);
  });
  const addRoundTxn = db.transaction(
    (round: Pick<RoundRecord, 'runId' | 'pieceId' | 'headSha' | 'reviewerSession'>): RoundRecord => {
      const { runId, pieceId, headSha, reviewerSession } = round;
      const inserted = insertRound.get({ runId, pieceId, headSha, reviewerSession, at: now() }) as RoundRow;
      touchOwnedSnapshotVersion(runId);
      return toRound(inserted);
    },
  );
  const updateRound = runInTx(
    (runId: string, pieceId: string, attempt: number, patch: RoundPatch) => {
      const row = roundRow.get(runId, pieceId, attempt);
      if (!row) return;
      const prev = toRound(row);
      const next = { ...prev, ...patch };
      const nextVerdictJson = next.verdict === null ? null : JSON.stringify(next.verdict);
      const at = now();
      writeRound.run(
        next.state,
        Number(next.counted),
        nextVerdictJson,
        next.commentId,
        next.followUpRef,
        next.apiReviewStatus,
        next.apiReviewHeadSha,
        next.apiReviewProviderRef,
        next.apiReviewRequestedAt,
        next.apiReviewCompletedAt,
        next.apiReviewReason,
        next.apiReviewFindingCount,
        at,
        runId,
        pieceId,
        attempt,
      );
      const changed =
        next.state !== prev.state ||
        next.counted !== prev.counted ||
        nextVerdictJson !== row.verdict_json ||
        next.commentId !== prev.commentId ||
        next.followUpRef !== prev.followUpRef ||
        next.apiReviewStatus !== prev.apiReviewStatus ||
        next.apiReviewHeadSha !== prev.apiReviewHeadSha ||
        next.apiReviewProviderRef !== prev.apiReviewProviderRef ||
        next.apiReviewRequestedAt !== prev.apiReviewRequestedAt ||
        next.apiReviewCompletedAt !== prev.apiReviewCompletedAt ||
        next.apiReviewReason !== prev.apiReviewReason ||
        next.apiReviewFindingCount !== prev.apiReviewFindingCount;
      if (changed) touchOwnedSnapshotVersion(runId);
      if (next.verdict !== null && nextVerdictJson !== row.verdict_json) {
        const run = load(runId);
        if (run && run.syncMode === 'owned') {
          if (localRun.get(runId)) {
            if (!run.pull) throw new ApiFailure('LOCAL_GIT_CHANGED');
            queueLocalHistory(runId, historyEntry({ schemaVersion: 1, kind: 'review', runId, pieceId, attempt,
              headSha: next.headSha, documentSha: run.pull.headSha, verdict: next.verdict }));
          }
          const eventId = `engine:review:${pieceId}:${attempt}`.slice(0, MAX_STORE_EVENT_ID_CHARS);
          const transitionOrdinal = ctx.countActivityEventsByEventId(runId, eventId) + 1;
          const sourceVersion = `${eventId}:t${transitionOrdinal}:${next.verdict.verdict}`.slice(
            0,
            MAX_STORE_EVENT_ID_CHARS,
          );
          persistProjectedActivity({
            runId,
            pieceId,
            sessionRowId: null,
            runtimeSource: 'engine',
            eventId,
            sourceVersion,
            sdkType: 'engine.review_verdict',
            category: 'lifecycle',
            level: 3,
            status: next.verdict.verdict === 'approve' ? 'succeeded' : 'info',
            title: `Review round ${attempt}: ${next.verdict.verdict}`,
            payload: {
              pieceId,
              attempt,
              headSha: next.headSha,
              verdict: next.verdict.verdict,
              findingsCount: next.verdict.findings.length,
            },
            occurredAt: at,
          });
        }
      }
    },
  );

  return {
    queueLocalChoice(choice: PieceDecisionRecord) {
      if (localRun.get(choice.runId)) {
        queueLocalHistory(choice.runId, historyEntry({ schemaVersion: 1, kind: 'piece_decision', ...choice }));
      }
    },
    queueLocalHistory,
    localHistory: (runId: string): LocalEntry[] => historyRows.all(runId),
    revisions(runId: string): RevisionRecord[] {
      return revisionRows.all(runId).map(toRevision);
    },
    appendRevision: appendRevision.immediate,
    decideRevision: decideRevisionTxn.immediate,
    createPieces: createPieces.immediate,
    pieces(runId: string): PieceRecord[] {
      return pieceRows.all(runId).map(toPiece);
    },
    updatePiece,
    appendClosedPr: appendClosedPrTxn.immediate,
    closedPrs(runId: string): Map<string, ClosedPr[]> {
      return new Map(
        closedPrRows
          .all(runId)
          .map((row) => [row.piece_id, JSON.parse(row.closed_prs) as ClosedPr[]]),
      );
    },
    sessions(runId: string): SessionRecord[] {
      return sessionRows.all(runId).map(toSession);
    },
    activeSession(
      runId: string,
      role: SessionRole,
      pieceId: string | null,
    ): SessionRecord | undefined {
      const row = activeSessionRow.get(runId, role, pieceId);
      return row && toSession(row);
    },
    addSession: addSessionTxn.immediate,
    updateSession: updateSession.immediate,
    rounds(runId: string, pieceId: string): RoundRecord[] {
      return roundRows.all(runId, pieceId).map(toRound);
    },
    latestRound(runId: string, pieceId: string): RoundRecord | undefined {
      const row = latestRound.get(runId, pieceId);
      return row && toRound(row);
    },
    addRound: addRoundTxn.immediate,
    updateRound,
  };
}
