import { isDeepStrictEqual } from 'node:util';
import { ApiFailure } from '../../../core/http/problems.js';
import { buildLifecycleActivityEvent } from '../activity/lifecycle.js';
import { transferredHoldId } from '../snapshot-handoffs.js';
import { isPieceDecision } from '../states.js';
import {
  terminalRunStates, type ConflictAttemptRecord, type ConflictStageRecord, type PieceRecord, type RunRecord, type RunState,
} from '../types.js';
import { MAX_ACTIVITY_LABEL_CHARS, RESUMABLE_RUN_STATES } from './constants.js';
import type { createHandoffQueries } from './handoff-queries.js';
import {
  clip, stateLabel, toConflictAttempt, toConflictStage, toRound, type ClaimTakeoverPatch, type ConflictAttemptPatch,
  type ConflictAttemptRow, type ConflictStageRow, type HydratedRunBundle, type HydrateRunResult, type NewConflictAttempt,
  type PieceRow, type RoundRow, type RunStoreContext, type SessionRow,
} from './row-mappers.js';

/** Builds conflict-stage, conflict-attempt, cross-device mirror hydration, and takeover queries. */
export function createConflictsAndTakeoverQueries(ctx: RunStoreContext, handoffs: ReturnType<typeof createHandoffQueries>) {
  const {
    db, now, runInTx, afterCommit, load, touchOwnedSnapshotVersion,
    insertActivityRow, persistProjectedActivity, insertRawActivityRow,
  } = ctx;

  const conflictStageRow = db.prepare<[string], ConflictStageRow>(
    'SELECT * FROM run_conflict_stages WHERE run_id=?',
  );
  const insertConflictStage = db.prepare(`INSERT INTO run_conflict_stages
    (run_id,outcome,attempts,max_attempts,expected_base_sha,expected_head_sha,test_merge_base_sha,test_merge_sha,
      started_at,deadline_at,problem_code,manual_recheck,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id) DO NOTHING`);
  const writeConflictStage = db.prepare(`UPDATE run_conflict_stages SET outcome=?,attempts=?,max_attempts=?,
    expected_base_sha=?,expected_head_sha=?,test_merge_base_sha=?,test_merge_sha=?,started_at=?,deadline_at=?,
    problem_code=?,manual_recheck=?,updated_at=? WHERE run_id=?`);
  const conflictAttemptRows = db.prepare<[string], ConflictAttemptRow>(
    'SELECT * FROM run_conflict_attempts WHERE run_id=? ORDER BY attempt',
  );
  const conflictAttemptRow = db.prepare<[string, number], ConflictAttemptRow>(
    'SELECT * FROM run_conflict_attempts WHERE run_id=? AND attempt=?',
  );
  const lastConflictAttempt = db.prepare<[string], { attempt: number }>(
    'SELECT coalesce(max(attempt),0) AS attempt FROM run_conflict_attempts WHERE run_id=?',
  );
  const insertConflictAttempt = db.prepare(`INSERT INTO run_conflict_attempts
    (run_id,attempt,trigger,guidance,merger_model,observed_model,expected_base_sha,expected_head_sha,state,outcome,
    problem_code,problem_note,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const writeConflictAttempt = db.prepare(`UPDATE run_conflict_attempts SET
    observed_model=?,expected_base_sha=?,expected_head_sha=?,state=?,outcome=?,problem_code=?,problem_note=?,updated_at=?
    WHERE run_id=? AND attempt=?`);

  const insertHydratedRun = db.prepare(`INSERT INTO runs (
      id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
      repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,
      work_item_key,parent_issue_number,title,issue_url,work_mode,runner_id,custom_instructions,
      planner_model,planner_effort,implementer_model,implementer_effort,reviewer_model,reviewer_effort,reviewer_same_family,
      merger_model,merger_effort,conflict_max_attempts,conflict_stage_ms,state,resume_state,attention_code,attention_note,
      pending_feedback,plan_correction_used,pull_number,pull_url,pull_head_sha,pull_draft,
      next_poll_at,created_at,updated_at,sync_mode,owner_device_id,owner_device_name,ownership_epoch,
      snapshot_version,synced_snapshot_version,legacy_free_text_redacted,remote_blob_sha
    ) VALUES (
      @id,@requesterId,@connectionId,@repoId,@identityId,@connectionGeneration,@copilotAccountId,
      @repoOwner,@repoName,@providerRepoId,@defaultBranch,@requesterLogin,@requesterGithubId,
      @workItemKey,@parentIssueNumber,@title,@issueUrl,@workMode,@runnerId,@customInstructions,
      @plannerModel,@plannerEffort,@implementerModel,@implementerEffort,@reviewerModel,@reviewerEffort,@reviewerSameFamily,
      @mergerModel,@mergerEffort,@conflictMaxAttempts,@conflictStageMs,@state,@resumeState,@attentionCode,@attentionNote,
      @pendingFeedback,@planCorrectionUsed,@pullNumber,@pullUrl,@pullHeadSha,@pullDraft,
      @nextPollAt,@createdAt,@updatedAt,'mirrored',@ownerDeviceId,@ownerDeviceName,@ownershipEpoch,
      @snapshotVersion,@snapshotVersion,0,@remoteBlobSha
    )`);
  const updateHydratedRun = db.prepare(`UPDATE runs SET
      requester_id=@requesterId,connection_id=@connectionId,repo_id=@repoId,identity_id=@identityId,
      connection_generation=@connectionGeneration,copilot_account_id=@copilotAccountId,
      repo_owner=@repoOwner,repo_name=@repoName,provider_repo_id=@providerRepoId,default_branch=@defaultBranch,
      requester_login=@requesterLogin,requester_github_id=@requesterGithubId,
      work_item_key=@workItemKey,parent_issue_number=@parentIssueNumber,title=@title,issue_url=@issueUrl,
      work_mode=@workMode,runner_id=@runnerId,custom_instructions=@customInstructions,
      planner_model=@plannerModel,planner_effort=@plannerEffort,implementer_model=@implementerModel,implementer_effort=@implementerEffort,
      reviewer_model=@reviewerModel,reviewer_effort=@reviewerEffort,reviewer_same_family=@reviewerSameFamily,
      merger_model=@mergerModel,merger_effort=@mergerEffort,conflict_max_attempts=@conflictMaxAttempts,conflict_stage_ms=@conflictStageMs,
      state=@state,resume_state=@resumeState,attention_code=@attentionCode,attention_note=@attentionNote,
      pending_feedback=@pendingFeedback,plan_correction_used=@planCorrectionUsed,
      pull_number=@pullNumber,pull_url=@pullUrl,pull_head_sha=@pullHeadSha,pull_draft=@pullDraft,
      next_poll_at=@nextPollAt,created_at=@createdAt,updated_at=@updatedAt,
      sync_mode='mirrored',owner_device_id=@ownerDeviceId,owner_device_name=@ownerDeviceName,
      ownership_epoch=@ownershipEpoch,snapshot_version=@snapshotVersion,synced_snapshot_version=@snapshotVersion,
      legacy_free_text_redacted=0,remote_blob_sha=@remoteBlobSha
    WHERE id=@id`);
  const clearTables = [
    'run_activity', 'run_effects', 'run_conflict_attempts', 'run_conflict_stages',
    'run_cost_checkpoints', 'run_review_rounds', 'run_sessions', 'run_pieces', 'run_plan_revisions',
  ].map((table) => db.prepare(`DELETE FROM ${table} WHERE run_id=?`));
  const insertHydratedRevision = db.prepare(`INSERT INTO run_plan_revisions
    (run_id,revision,plan_json,head_sha,outside_files,decision,feedback,decided_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)`);
  const insertHydratedPiece = db.prepare(`INSERT INTO run_pieces
    (run_id,piece_id,ordinal,title,scope,acceptance_checks,depends_on,state,blocker,issue_number,issue_id,issue_url,
      pr_number,pr_url,head_sha,head_ref,rounds_used,open_findings,checks,checks_passed,checks_total,checks_wait_started_at,
      assigned_at,attempts,closed_prs,retry_guidance,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertHydratedSession = db.prepare(`INSERT INTO run_sessions
    (id,run_id,piece_id,role,work_mode,model,model_source,reasoning_effort,session_id,session_url,head_sha,pending_turn_id,
      provider_state,observed_at,read_marker,turn_ended_at,active,usage_source,ai_credits,premium_requests,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertHydratedRound = db.prepare(`INSERT INTO run_review_rounds
    (run_id,piece_id,attempt,head_sha,reviewer_session,state,counted,verdict_json,comment_id,follow_up_ref,
      api_review_status,api_review_head_sha,api_review_provider_ref,api_review_requested_at,api_review_completed_at,
      api_review_reason,api_review_finding_count,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertHydratedCostCheckpoint = db.prepare(`INSERT INTO run_cost_checkpoints
    (run_id,stage,run_session_id,source,source_id,ai_credits,premium_requests,source_ai_credits,source_premium_requests,
      observation_marker,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertHydratedEffect = db.prepare(`INSERT INTO run_effects
    (id,run_id,piece_id,kind,subject,state,provider_ref,problem_code,connection_generation,attempts,reserved_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const localSdkCoverageWatermarkStmt = db.prepare<[string, string], { max_at: number | null }>(`
    SELECT MAX(max_at) AS max_at FROM (
      SELECT MAX(occurred_at) AS max_at FROM run_activity_events WHERE run_id = ? AND runtime_source IN ('factory_managed', 'byoc')
      UNION ALL
      SELECT MAX(updated_at) AS max_at FROM run_local_turns WHERE run_id = ?
    )`);
  const markActivityFinalizedStmt = db.prepare<[number, string]>(
    'UPDATE runs SET activity_finalized_at=? WHERE id=? AND activity_finalized_at IS NULL',
  );
  const claimTakeoverRunStmt = db.prepare(`UPDATE runs SET
      sync_mode='owned',owner_device_id=?,owner_device_name=?,ownership_epoch=?,snapshot_version=?,
      synced_snapshot_version=?,legacy_free_text_redacted=0,
      copilot_account_id=?,connection_generation=?,remote_blob_sha=?,
      state=?,resume_state=?,attention_code=?,attention_note=?,
      custom_instructions=?,pending_feedback=?,next_poll_at=?,updated_at=?
    WHERE id=? AND sync_mode='mirrored' AND ownership_epoch=?`);
  const claimTakeoverReconciledStmt = db.prepare(`UPDATE runs SET
      sync_mode='owned',owner_device_id=?,owner_device_name=?,ownership_epoch=?,snapshot_version=?,
      synced_snapshot_version=?,legacy_free_text_redacted=0,
      copilot_account_id=?,connection_generation=?,remote_blob_sha=?,next_poll_at=?,updated_at=?
    WHERE id=? AND sync_mode='mirrored' AND ownership_epoch=?`);
  const markRunInFlightEffectsUncertain = db.prepare(
    "UPDATE run_effects SET state='uncertain',updated_at=? WHERE run_id=? AND state='in_flight'",
  );
  const clearPieceRetryGuidance = db.prepare(
    'UPDATE run_pieces SET retry_guidance=NULL,updated_at=? WHERE run_id=? AND retry_guidance IS NOT NULL',
  );
  const clearConflictAttemptGuidance = db.prepare(
    'UPDATE run_conflict_attempts SET guidance=NULL,updated_at=? WHERE run_id=? AND guidance IS NOT NULL',
  );
  const deactivateFactoryManagedSessions = db.prepare(
    "UPDATE run_sessions SET active=0,updated_at=? WHERE run_id=? AND work_mode='factory_managed' AND active=1",
  );
  const setPieceBlockerStmt = db.prepare(
    'UPDATE run_pieces SET blocker=?,updated_at=? WHERE run_id=? AND piece_id=?',
  );
  const sessionRows = db.prepare<[string], SessionRow>(
    'SELECT * FROM run_sessions WHERE run_id=? ORDER BY created_at,rowid',
  );
  const pieceRows = db.prepare<[string], PieceRow>(
    'SELECT * FROM run_pieces WHERE run_id=? ORDER BY ordinal',
  );
  const lastReview = db.prepare<[string, string], RoundRow>(
    'SELECT * FROM run_review_rounds WHERE run_id=? AND piece_id=? ORDER BY attempt DESC LIMIT 1',
  );
  const fenceOwner = db.prepare(`UPDATE runs SET sync_mode='mirrored',owner_device_id=@ownerDeviceId,
    owner_device_name=@ownerDeviceName,ownership_epoch=@ownershipEpoch,snapshot_version=@snapshotVersion,
    synced_snapshot_version=0,remote_blob_sha=NULL,copilot_account_id='',state='needs_recovery',resume_state=NULL,
    attention_code='ARTIFACT_BRANCH_NEEDS_RECOVERY',attention_note=@note,updated_at=@at
    WHERE id=@id AND requester_id=@requesterId AND repo_id=@repoId AND provider_repo_id=@providerRepoId
      AND sync_mode='owned' AND ownership_epoch<@ownershipEpoch`);
  const deleteTakeoverIntentStmt = db.prepare('DELETE FROM run_takeover_intents WHERE run_id=?');

  const startConflictStageTxn = db.transaction((runId: string, expectedHeadSha: string): ConflictStageRecord => {
    const at = now();
    const run = load(runId) as RunRecord;
    const inserted = insertConflictStage.run(
      runId, 'running', 0, run.conflictLimits.maxAttempts, null, expectedHeadSha, null, null,
      at, at + run.conflictLimits.timeoutMs, null, 0, at,
    );
    if (inserted.changes === 1) touchOwnedSnapshotVersion(runId);
    return toConflictStage(conflictStageRow.get(runId) as ConflictStageRow);
  });
  const updateConflictStage = db.transaction(
    (runId: string, patch: Partial<Omit<ConflictStageRecord, 'runId' | 'updatedAt'>>) => {
      const row = conflictStageRow.get(runId);
      if (!row) return;
      const prev = toConflictStage(row);
      const next = { ...prev, ...patch };
      writeConflictStage.run(
        next.outcome, next.attempts, next.maxAttempts, next.expectedBaseSha, next.expectedHeadSha,
        next.testMergeBaseSha, next.testMergeSha, next.startedAt, next.deadlineAt, next.problemCode,
        Number(next.manualRecheck), now(), runId,
      );
      const changed =
        next.outcome !== prev.outcome || next.attempts !== prev.attempts || next.maxAttempts !== prev.maxAttempts ||
        next.expectedBaseSha !== prev.expectedBaseSha || next.expectedHeadSha !== prev.expectedHeadSha ||
        next.testMergeBaseSha !== prev.testMergeBaseSha || next.testMergeSha !== prev.testMergeSha ||
        next.startedAt !== prev.startedAt || next.deadlineAt !== prev.deadlineAt ||
        next.problemCode !== prev.problemCode || next.manualRecheck !== prev.manualRecheck;
      if (changed) touchOwnedSnapshotVersion(runId);
    },
  );
  const resetConflictStage = db.transaction((runId: string, expectedHeadSha: string, manualRecheck = true) => {
    const row = conflictStageRow.get(runId);
    if (!row) {
      const run = load(runId) as RunRecord;
      const at = now();
      insertConflictStage.run(
        runId, 'running', 0, run.conflictLimits.maxAttempts, null, expectedHeadSha, null, null,
        at, at + run.conflictLimits.timeoutMs, null, Number(manualRecheck), at,
      );
      touchOwnedSnapshotVersion(runId);
      return;
    }
    const at = now();
    writeConflictStage.run(
      'running', row.attempts, row.max_attempts, null, expectedHeadSha, null, null, at,
      at + (row.deadline_at - row.started_at), null, Number(manualRecheck), at, runId,
    );
    touchOwnedSnapshotVersion(runId);
  });
  const addConflictAttempt = db.transaction((input: NewConflictAttempt): ConflictAttemptRecord => {
    const run = load(input.runId);
    if (!run) throw new TypeError('CONFLICT_ATTEMPT_RUN_MISSING');
    const attempt = (lastConflictAttempt.get(input.runId)?.attempt ?? 0) + 1;
    const at = now();
    insertConflictAttempt.run(
      input.runId, attempt, input.trigger, input.guidance, input.mergerModel, null, input.expectedBaseSha,
      input.expectedHeadSha, 'requested', null, null, null, at, at,
    );
    touchOwnedSnapshotVersion(input.runId);
    return toConflictAttempt(conflictAttemptRow.get(input.runId, attempt) as ConflictAttemptRow);
  });
  const updateConflictAttempt = db.transaction((runId: string, attempt: number, patch: ConflictAttemptPatch): void => {
    const row = conflictAttemptRow.get(runId, attempt);
    if (!row) return;
    const prev = toConflictAttempt(row);
    const next = { ...prev, ...patch };
    writeConflictAttempt.run(
      next.observedModel, next.expectedBaseSha, next.expectedHeadSha, next.state, next.outcome,
      next.problemCode, next.problemNote, now(), runId, attempt,
    );
    const changed =
      next.observedModel !== prev.observedModel || next.expectedBaseSha !== prev.expectedBaseSha ||
      next.expectedHeadSha !== prev.expectedHeadSha || next.state !== prev.state || next.outcome !== prev.outcome ||
      next.problemCode !== prev.problemCode || next.problemNote !== prev.problemNote;
    if (changed) touchOwnedSnapshotVersion(runId);
  });

  function writeHydratedBundle(bundle: HydratedRunBundle, existing: boolean): void {
    const { run } = bundle;
    const params = {
      id: run.id, requesterId: run.requesterId, connectionId: run.connectionId, repoId: run.repoId,
      identityId: run.identityId, connectionGeneration: run.connectionGeneration, copilotAccountId: run.copilotAccountId,
      repoOwner: run.repoOwner, repoName: run.repoName, providerRepoId: run.providerRepoId, defaultBranch: run.defaultBranch,
      requesterLogin: run.requesterLogin, requesterGithubId: run.requesterGithubId, workItemKey: run.workItemKey,
      parentIssueNumber: run.parentIssueNumber, title: run.title, issueUrl: run.issueUrl, workMode: run.workMode,
      customInstructions: run.customInstructions, plannerModel: run.planner.model, plannerEffort: run.planner.reasoningEffort,
      implementerModel: run.implementer.model, implementerEffort: run.implementer.reasoningEffort,
      reviewerModel: run.reviewer.model, reviewerEffort: run.reviewer.reasoningEffort,
      reviewerSameFamily: Number(run.reviewer.sameFamily), mergerModel: run.merger.model, mergerEffort: run.merger.reasoningEffort,
      conflictMaxAttempts: run.conflictLimits.maxAttempts, conflictStageMs: run.conflictLimits.timeoutMs,
      state: run.state, resumeState: run.resumeState, attentionCode: run.attentionCode, attentionNote: run.attentionNote,
      pendingFeedback: run.pendingFeedback, planCorrectionUsed: Number(run.planCorrectionUsed),
      pullNumber: run.pull?.number ?? null, pullUrl: run.pull?.url ?? null, pullHeadSha: run.pull?.headSha ?? null,
      pullDraft: run.pull?.draft === undefined ? null : Number(run.pull.draft),
      nextPollAt: run.nextPollAt, createdAt: run.createdAt, updatedAt: run.updatedAt,
      ownerDeviceId: run.ownerDeviceId, ownerDeviceName: run.ownerDeviceName, runnerId: run.runnerId ?? null,
      ownershipEpoch: run.ownershipEpoch, snapshotVersion: run.snapshotVersion, remoteBlobSha: run.remoteBlobSha,
    };
    if (existing) {
      updateHydratedRun.run(params);
      for (const stmt of clearTables) stmt.run(run.id);
    } else {
      insertHydratedRun.run(params);
    }
    for (const rev of bundle.revisions) {
      insertHydratedRevision.run(
        run.id, rev.revision, JSON.stringify(rev.plan), rev.headSha, rev.outsideFiles,
        rev.decision, rev.feedback, rev.decidedAt, rev.createdAt,
      );
    }
    for (const piece of bundle.pieces) {
      insertHydratedPiece.run(
        run.id, piece.pieceId, piece.ordinal, piece.title, piece.scope,
        JSON.stringify(piece.acceptanceChecks), JSON.stringify(piece.dependsOn),
        piece.state, piece.blocker, piece.issueNumber, piece.issueId, piece.issueUrl,
        piece.prNumber, piece.prUrl, piece.headSha, piece.headRef, piece.roundsUsed,
        piece.openFindings, piece.checks, piece.checksPassed, piece.checksTotal,
        piece.checksWaitStartedAt, piece.assignedAt, piece.attempts,
        JSON.stringify(piece.closedPrs ?? []), piece.retryGuidance, piece.updatedAt,
      );
    }
    for (const session of bundle.sessions) {
      const usage = session.usage ?? { aiCredits: null, premiumRequests: null };
      insertHydratedSession.run(
        session.id, run.id, session.pieceId, session.role, session.workMode, session.model,
        session.modelSource ?? null, session.reasoningEffort, session.sessionId, session.sessionUrl,
        session.headSha, session.pendingTurnId, session.providerState, session.observedAt,
        session.readMarker, session.turnEndedAt, Number(session.active), session.usageSource,
        session.usageSource === null ? null : usage.aiCredits,
        session.usageSource === null ? null : usage.premiumRequests,
        session.createdAt, session.updatedAt,
      );
    }
    for (const round of bundle.reviewRounds) {
      insertHydratedRound.run(
        run.id, round.pieceId, round.attempt, round.headSha, round.reviewerSession, round.state,
        Number(round.counted), round.verdict === null ? null : JSON.stringify(round.verdict),
        round.commentId, round.followUpRef, round.apiReviewStatus, round.apiReviewHeadSha,
        round.apiReviewProviderRef, round.apiReviewRequestedAt, round.apiReviewCompletedAt,
        round.apiReviewReason, round.apiReviewFindingCount, round.createdAt, round.updatedAt,
      );
    }
    // Holds and claimed fixes reference session row IDs, not provider session IDs.
    handoffs.setScopeHold(run.id, bundle.phaseHold ?? null);
    for (const { pieceId, reviewControl } of bundle.pieces) {
      if (reviewControl) handoffs.saveReviewControl(run.id, pieceId, null, reviewControl);
    }
    for (const choice of bundle.pieceDecisions ?? []) handoffs.recordPieceDecision(choice);
    for (const checkpoint of bundle.costCheckpoints) {
      insertHydratedCostCheckpoint.run(
        run.id, checkpoint.stage, checkpoint.runSessionId, checkpoint.source, checkpoint.sourceId,
        checkpoint.usage.aiCredits, checkpoint.usage.premiumRequests,
        checkpoint.sourceCoverage?.aiCredits ?? null, checkpoint.sourceCoverage?.premiumRequests ?? null,
        checkpoint.observationMarker, checkpoint.createdAt, checkpoint.updatedAt,
      );
    }
    if (bundle.conflictStage !== null) {
      const stage = bundle.conflictStage;
      insertConflictStage.run(
        run.id, stage.outcome, stage.attempts, stage.maxAttempts, stage.expectedBaseSha, stage.expectedHeadSha,
        stage.testMergeBaseSha, stage.testMergeSha, stage.startedAt, stage.deadlineAt,
        stage.problemCode, Number(stage.manualRecheck), stage.updatedAt,
      );
    }
    for (const attempt of bundle.conflictAttempts) {
      insertConflictAttempt.run(
        run.id, attempt.attempt, attempt.trigger, attempt.guidance, attempt.mergerModel, attempt.observedModel,
        attempt.expectedBaseSha, attempt.expectedHeadSha, attempt.state, attempt.outcome,
        attempt.problemCode, attempt.problemNote, attempt.createdAt, attempt.updatedAt,
      );
    }
    for (const effect of bundle.effects) {
      const state = effect.state === 'in_flight' ? 'uncertain' : effect.state;
      const providerRef = state === 'confirmed' ? effect.providerRef : null;
      insertHydratedEffect.run(
        effect.id, run.id, effect.pieceId, effect.kind, effect.subject, state, providerRef,
        effect.problemCode, effect.connectionGeneration ?? run.connectionGeneration,
        effect.attempts, effect.reservedAt, effect.updatedAt,
      );
    }
    const localSdkWatermark = existing
      ? (localSdkCoverageWatermarkStmt.get(run.id, run.id)?.max_at ?? null)
      : null;
    const occurrenceCounts = new Map<string, number>();
    for (const item of bundle.activity) {
      const clipped = clip(item.label, MAX_ACTIVITY_LABEL_CHARS);
      insertRawActivityRow(run.id, item.pieceId, item.kind, clipped, item.occurredAt);
      const isOwnedLifecycleKind = item.kind === 'state' || item.kind === 'effect' || item.kind === 'note';
      if (localSdkWatermark !== null && !isOwnedLifecycleKind && item.occurredAt <= localSdkWatermark) continue;
      const baseKey = `${item.occurredAt}\0${item.kind}\0${item.pieceId ?? ''}\0${clipped}`;
      const occurrence = occurrenceCounts.get(baseKey) ?? 0;
      occurrenceCounts.set(baseKey, occurrence + 1);
      persistProjectedActivity(
        buildLifecycleActivityEvent(
          run.id,
          { occurredAt: item.occurredAt, kind: item.kind, pieceId: item.pieceId, label: clipped },
          occurrence,
          { mirrored: true },
        ),
      );
    }
    if (terminalRunStates.includes(run.state)) {
      const marked = markActivityFinalizedStmt.run(run.updatedAt, run.id).changes === 1;
      if (marked) afterCommit(() => ctx.getActivityBus()?.notifyFinalized(run.id, run.state));
    }
  }

  // An authenticated higher epoch revokes local authority even when its projection is unusable.
  const fenceSupersededRun = runInTx((remote: Pick<RunRecord, 'id' | 'requesterId' | 'repoId' | 'providerRepoId' |
    'ownershipEpoch' | 'snapshotVersion' | 'ownerDeviceId' | 'ownerDeviceName'>): 'stepped_down' | 'invalid' => {
    const note = 'Ownership changed. Restore the missing run evidence on the owning device, then sync again.';
    const at = now();
    if (!fenceOwner.run({ ...remote, at, note }).changes) return 'invalid';
    markRunInFlightEffectsUncertain.run(at, remote.id);
    insertActivityRow(remote.id, 'state', stateLabel('needs_recovery'));
    insertActivityRow(remote.id, 'note', note);
    return 'stepped_down';
  });

  function preservesProgress(input: HydratedRunBundle): boolean {
    const runId = input.run.id;
    for (const piece of pieceRows.all(runId)) {
      const pieceId = piece.piece_id;
      const replacement = input.pieces.find((p) => p.pieceId === pieceId);
      if (!replacement || replacement.roundsUsed < piece.rounds_used || replacement.attempts < piece.attempts ||
          (piece.state === 'ready' && !['ready', 'merged', 'closed'].includes(replacement.state)) ||
          (['merged', 'closed', 'skipped'].includes(piece.state) && replacement.state !== piece.state)) return false;
      const previous = handoffs.reviewControl(runId, pieceId);
      const next = replacement.reviewControl;
      const last = lastReview.get(runId, pieceId);
      if (last) {
        const rounds = input.reviewRounds.filter((r) => r.pieceId === pieceId);
        if (!rounds.some((r) => r.attempt >= last.attempt)) return false;
        const same = rounds.find((r) => r.attempt === last.attempt);
        if (same && (same.headSha !== last.head_sha || same.reviewerSession !== last.reviewer_session ||
            (next?.decision?.reviewAttempt === same.attempt && last.verdict_json &&
              !isDeepStrictEqual(same.verdict, toRound(last).verdict)))) return false;
      }
      if (!previous) continue;
      const decision = previous.decision && { ...previous.decision, guidance: null };
      if (!next || next.pieceStartSha !== previous.pieceStartSha || next.version < previous.version ||
          next.ownerCycles < previous.ownerCycles || (previous.automaticClosed && !next.automaticClosed) ||
          (next.version === previous.version && !isDeepStrictEqual(next, { ...previous, decision }))) return false;
    }
    const choices = new Map(input.pieceDecisions?.map((row) => [row.id, row]));
    return handoffs.pieceDecisions(runId).every((row) => isDeepStrictEqual(choices.get(row.id), row));
  }

  function applyHydratedRun(input: HydratedRunBundle): HydrateRunResult {
    const local = load(input.run.id);
    if (!local) {
      writeHydratedBundle(input, false);
      return 'inserted';
    }
    if (
      local.repoId !== input.run.repoId ||
      local.requesterId !== input.run.requesterId ||
      local.providerRepoId !== input.run.providerRepoId
    ) {
      return 'invalid';
    }
    const owned = local.syncMode === 'owned';
    const isNewer =
      input.run.ownershipEpoch > local.ownershipEpoch ||
      (!owned && input.run.ownershipEpoch === local.ownershipEpoch && input.run.snapshotVersion > local.snapshotVersion);
    if (!isNewer) return 'ignored';
    if (!preservesProgress(input)) return owned ? fenceSupersededRun(input.run) : 'invalid';
    writeHydratedBundle(input, true);
    if (owned) {
      insertActivityRow(input.run.id, 'note', `Run taken over by ${input.run.ownerDeviceName ?? 'another device'}`);
      return 'stepped_down';
    }
    return 'updated';
  }

  const hydrateMirroredRunTxn = runInTx(applyHydratedRun);
  const stepDownToMirroredTxn = runInTx((runId: string, remote: HydratedRunBundle): RunRecord | undefined => {
    if (remote.run.id !== runId) return undefined;
    const local = load(runId);
    if (!local) return undefined;
    const outcome = applyHydratedRun(remote);
    if (outcome === 'invalid') return undefined;
    if (local.syncMode === 'owned' && outcome !== 'stepped_down') return undefined;
    return load(runId);
  });

  const claimTakeoverTxn = runInTx((runId: string, patch: ClaimTakeoverPatch): RunRecord => {
    const current = load(runId);
    if (!current) throw new ApiFailure('NOT_FOUND');
    if (current.remoteBlobSha === null && current.attentionCode === 'ARTIFACT_BRANCH_NEEDS_RECOVERY') {
      throw new ApiFailure('RUN_STATE_CHANGED');
    }
    const at = now();
    if (patch.reconciled) {
      if (current.syncMode !== 'mirrored' || current.ownershipEpoch !== patch.ownershipEpoch ||
          current.ownerDeviceId !== patch.ownerDeviceId || current.remoteBlobSha !== patch.remoteBlobSha ||
          current.snapshotVersion !== patch.snapshotVersion) {
        throw new ApiFailure('RUN_STATE_CHANGED');
      }
      try {
        const updated = claimTakeoverReconciledStmt.run(
          patch.ownerDeviceId, patch.ownerDeviceName, patch.ownershipEpoch, patch.snapshotVersion,
          patch.snapshotVersion, patch.copilotAccountId, patch.connectionGeneration, patch.remoteBlobSha,
          at, at, runId, patch.ownershipEpoch,
        );
        if (updated.changes !== 1) throw new ApiFailure('RUN_STATE_CHANGED');
      } catch (error) {
        if (error instanceof ApiFailure) throw error;
        if (error instanceof Error && (error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
          throw new ApiFailure('RUN_ALREADY_ACTIVE');
        }
        throw error;
      }
      deleteTakeoverIntentStmt.run(runId);
      return load(runId) as RunRecord;
    }

    if (current.syncMode !== 'mirrored' || current.ownershipEpoch !== patch.expectedEpoch) {
      throw new ApiFailure('RUN_STATE_CHANGED');
    }
    let nextState: RunState = current.state;
    let nextResumeState: RunState | null = current.resumeState;
    let nextAttentionCode: string | null = current.attentionCode;
    let nextAttentionNote: string | null = current.attentionNote;
    const hold = handoffs.scopeHold(runId);
    if (hold) handoffs.setScopeHold(runId, { ...hold, id: transferredHoldId(runId, hold.id, patch.ownershipEpoch) });

    const deactivatedImplementerPieces = new Set<string>();
    const deactivatedReviewerPieces = new Set<string>();
    if (current.workMode === 'factory_managed') {
      if (patch.factoryManagedTransfer) {
        for (const session of sessionRows.all(runId)) {
          if (session.work_mode === 'factory_managed' && session.active === 1 && session.piece_id !== null) {
            if (session.role === 'implementer') deactivatedImplementerPieces.add(session.piece_id);
            else if (session.role === 'reviewer') deactivatedReviewerPieces.add(session.piece_id);
          }
        }
      }
      deactivateFactoryManagedSessions.run(at, runId);
    }

    if (patch.intent === 'stop') {
      nextState = 'stopping';
      nextResumeState = null;
    } else if (patch.factoryManagedTransfer && !hold) {
      nextState = 'needs_attention';
      nextAttentionCode = 'LOCAL_SESSION_TRANSFERRED';
      nextAttentionNote = null;
      nextResumeState = RESUMABLE_RUN_STATES.includes(current.state) ? current.state : current.resumeState;
    } else if (!hold && isPieceDecision(current)) {
      nextState = 'working';
      nextResumeState = nextAttentionCode = nextAttentionNote = null;
    }

    const nextCustomInstructions = patch.clearGuidance ? null : current.customInstructions;
    const nextPendingFeedback = patch.clearGuidance ? null : current.pendingFeedback;

    try {
      const updated = claimTakeoverRunStmt.run(
        patch.ownerDeviceId, patch.ownerDeviceName, patch.ownershipEpoch, patch.snapshotVersion,
        patch.snapshotVersion, patch.copilotAccountId, patch.connectionGeneration, patch.remoteBlobSha,
        nextState, nextResumeState, nextAttentionCode, nextAttentionNote,
        nextCustomInstructions, nextPendingFeedback, at, at, runId, patch.expectedEpoch,
      );
      if (updated.changes !== 1) throw new ApiFailure('RUN_STATE_CHANGED');
    } catch (error) {
      if (error instanceof ApiFailure) throw error;
      if (error instanceof Error && (error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new ApiFailure('RUN_ALREADY_ACTIVE');
      }
      throw error;
    }

    if (patch.factoryManagedTransfer && !hold) {
      const remaining = sessionRows.all(runId);
      const remainingActiveImplementer = new Set(
        remaining.filter((s) => s.active === 1 && s.role === 'implementer' && s.piece_id !== null).map((s) => s.piece_id as string),
      );
      const remainingActiveReviewer = new Set(
        remaining.filter((s) => s.active === 1 && s.role === 'reviewer' && s.piece_id !== null).map((s) => s.piece_id as string),
      );
      for (const piece of pieceRows.all(runId)) {
        if (handoffs.reviewControl(runId, piece.piece_id)?.decision) continue;
        if (piece.blocker !== null && piece.blocker !== 'agent_waiting') continue;
        let nextBlocker: PieceRecord['blocker'] = null;
        if (piece.state === 'in_review' && (deactivatedReviewerPieces.has(piece.piece_id) || !remainingActiveReviewer.has(piece.piece_id))) {
          nextBlocker = 'reviewer_failed';
        } else if (
          (piece.state === 'implementing' || piece.state === 'revising') &&
          (deactivatedImplementerPieces.has(piece.piece_id) || !remainingActiveImplementer.has(piece.piece_id))
        ) {
          nextBlocker = 'implementer_failed';
        } else if (deactivatedImplementerPieces.has(piece.piece_id)) {
          nextBlocker = 'implementer_failed';
        } else if (deactivatedReviewerPieces.has(piece.piece_id)) {
          nextBlocker = 'reviewer_failed';
        }
        if (nextBlocker !== null) setPieceBlockerStmt.run(nextBlocker, at, runId, piece.piece_id);
      }
    }

    markRunInFlightEffectsUncertain.run(at, runId);
    if (patch.clearGuidance) {
      clearPieceRetryGuidance.run(at, runId);
      clearConflictAttemptGuidance.run(at, runId);
    }
    deleteTakeoverIntentStmt.run(runId);
    if (nextState !== current.state) insertActivityRow(runId, 'state', stateLabel(nextState));
    insertActivityRow(runId, 'note', `Taken over by ${patch.ownerDeviceName} (epoch ${patch.ownershipEpoch})`);
    return load(runId) as RunRecord;
  });

  return {
    conflictStage(runId: string): ConflictStageRecord | undefined {
      const row = conflictStageRow.get(runId);
      return row && toConflictStage(row);
    },
    conflictAttempts(runId: string): ConflictAttemptRecord[] {
      return conflictAttemptRows.all(runId).map(toConflictAttempt);
    },
    addConflictAttempt: addConflictAttempt.immediate,
    updateConflictAttempt: updateConflictAttempt.immediate,
    startConflictStage: startConflictStageTxn.immediate,
    updateConflictStage: updateConflictStage.immediate,
    resetConflictStage: resetConflictStage.immediate,
    hydrateMirroredRun: hydrateMirroredRunTxn,
    fenceSupersededRun,
    stepDownToMirrored: stepDownToMirroredTxn,
    claimTakeover: claimTakeoverTxn,
  };
}
