import { randomUUID } from 'node:crypto';
import Value from 'typebox/value';
import { PlanningBase, type PlanningBaseDto } from '../../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { RUN_LIMITS } from '../constants.js';
import { isTerminal } from '../states.js';
import type { ActivityKind, ActivityRecord, PullRef, RunAttentionCode, RunRecord, RunState, WorkspaceRecord } from '../types.js';
import {
  BLOCKED_RUN_STATES,
  MAX_STORE_EVENT_ID_CHARS,
  NONTERMINAL_RUN_SQL,
} from './constants.js';
import {
  stateLabel,
  toActivity,
  toRun,
  toWorkspace,
  type ActivityRow,
  type ListQuery,
  type NewRun,
  type NewWorkspace,
  type RunPatch,
  type RunRow,
  type RunStoreContext,
  type WorkspacePatch,
  type WorkspaceRow,
} from './row-mappers.js';

/** Builds core run lifecycle, state-machine, snapshot-version, workspace, and legacy activity queries. */
export function createLifecycleQueries(ctx: RunStoreContext) {
  const { db, now, runInTx, load, insertActivityRow, persistProjectedActivity } = ctx;

  const insertRun = db.prepare(`INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,
      copilot_account_id,repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
      parent_issue_number,title,issue_url,work_mode,custom_instructions,planner_model,planner_effort,implementer_model,implementer_effort,reviewer_model,
      reviewer_effort,reviewer_same_family,merger_model,merger_effort,conflict_max_attempts,conflict_stage_ms,state,next_poll_at,created_at,updated_at,
      sync_mode,owner_device_id,owner_device_name,ownership_epoch,snapshot_version,synced_snapshot_version,legacy_free_text_redacted,remote_blob_sha)
    VALUES (@id,@requesterId,@connectionId,@repoId,@identityId,@connectionGeneration,@copilotAccountId,@repoOwner,@repoName,
      @providerRepoId,@defaultBranch,@requesterLogin,@requesterGithubId,@workItemKey,@parentIssueNumber,@title,@issueUrl,@workMode,
      @customInstructions,@plannerModel,@plannerEffort,@implementerModel,@implementerEffort,@reviewerModel,@reviewerEffort,@reviewerSameFamily,@mergerModel,@mergerEffort,
      @conflictMaxAttempts,@conflictStageMs,'planning',@at,@at,@at,
      'owned',@ownerDeviceId,@ownerDeviceName,1,1,0,0,NULL)
    ON CONFLICT DO NOTHING`);
  const activeForIssue = db.prepare<[string, string], RunRow>(
    `SELECT * FROM runs WHERE repo_id=? AND work_item_key=? AND ${NONTERMINAL_RUN_SQL}
    ORDER BY CASE WHEN sync_mode='owned' AND state<>'stopping' THEN 0 WHEN sync_mode='owned' THEN 1 ELSE 2 END, created_at DESC, id LIMIT 1`,
  );
  const collidingActive = db.prepare<[string, string, string], RunRow>(
    `SELECT * FROM runs
    WHERE repo_id=? AND work_item_key=? AND id<>? AND ${NONTERMINAL_RUN_SQL} AND state<>'stopping'
    ORDER BY CASE WHEN sync_mode='owned' THEN 0 ELSE 1 END, created_at ASC, id ASC LIMIT 1`,
  );
  const listed = db.prepare<ListQuery, RunRow>(
    `SELECT * FROM runs WHERE requester_id=@requesterId
      AND (@connectionId IS NULL OR connection_id=@connectionId) AND (@active=0 OR ${NONTERMINAL_RUN_SQL})
    ORDER BY created_at DESC,id`,
  );
  // Nothing deletes a run, so this counts them. A run of another computer has an older date than its row.
  const lastRow = db.prepare<[], number>('SELECT coalesce(max(rowid),0) FROM runs').pluck();
  const added = db.prepare<[string, number], string>('SELECT id FROM runs WHERE requester_id=? AND rowid>? ORDER BY rowid').pluck();
  const due = db.prepare<[number, number], RunRow>(
    `SELECT * FROM runs WHERE sync_mode='owned' AND ${NONTERMINAL_RUN_SQL}
      AND (
        ((state<>'awaiting_approval' OR work_mode='github_managed' OR pull_number IS NOT NULL)
          AND (state<>'needs_attention' OR attention_code IN
            ('PIECES_BLOCKED','PLANNER_WAITING','RUNS_DISABLED','VISUAL_EVIDENCE_INVALID'))
          AND (state<>'needs_recovery' OR resume_state='planning')
          AND next_poll_at<=?)
        OR id IN (SELECT run_id FROM run_conflict_stages WHERE outcome='running' AND deadline_at<=?)
      )
    ORDER BY next_poll_at,created_at,id LIMIT 1`,
  );
  const scheduleRun = db.prepare('UPDATE runs SET next_poll_at=? WHERE id=?');
  const oldRecordRuns = db.prepare<[], { id: string }>(
    `SELECT id FROM runs WHERE state='needs_attention' AND attention_code='PLAN_INCOMPATIBLE'
      OR EXISTS (SELECT 1 FROM run_plan_revisions WHERE run_id=runs.id AND schema_version IS NULL)
      OR EXISTS (SELECT 1 FROM run_review_rounds WHERE run_id=runs.id AND verdict_json IS NOT NULL
        AND (schema_version IS NULL OR has_criteria_checks=0))
    ORDER BY created_at,id`,
  );
  const markSnapshotSyncedStmt = db.prepare<[string, number | null, string]>(
    "UPDATE runs SET remote_blob_sha=?,synced_snapshot_version=MAX(synced_snapshot_version,COALESCE(?,snapshot_version)) WHERE id=? AND sync_mode='owned'",
  );
  const runsPendingBackfillStmt = db.prepare<
    [],
    { id: string; requester_id: string; connection_id: string; snapshot_version: number }
  >(
    "SELECT id,requester_id,connection_id,snapshot_version FROM runs WHERE sync_mode='owned' AND (remote_blob_sha IS NULL OR snapshot_version>synced_snapshot_version) ORDER BY created_at ASC,id ASC",
  );
  const writeRun = db.prepare(
    `UPDATE runs SET state=?,resume_state=?,attention_code=?,attention_note=?,pending_feedback=?,
    plan_correction_used=?,updated_at=?,
    snapshot_version=CASE WHEN sync_mode='owned' THEN snapshot_version+1 ELSE snapshot_version END
    WHERE id=?`,
  );
  const advance = db.prepare(
    'UPDATE runs SET connection_generation=?,updated_at=? WHERE id=? AND connection_generation<?',
  );
  const writePlanningBase = db.prepare(
    `UPDATE runs SET planning_base_json=?,updated_at=?,snapshot_version=snapshot_version+1
      WHERE id=? AND sync_mode='owned' AND ownership_epoch=? AND connection_generation=? AND default_branch=?
      AND terminal=0 AND state<>'stopping' AND planning_base_json IS NOT ?`,
  );
  const writePull = db.prepare(
    `UPDATE runs SET pull_number=?,pull_url=?,pull_head_sha=?,pull_draft=?,updated_at=?,
      snapshot_version=CASE WHEN sync_mode='owned' AND (pull_number IS NOT ? OR pull_url IS NOT ? OR pull_head_sha IS NOT ? OR pull_draft IS NOT ?)
        THEN snapshot_version+1 ELSE snapshot_version END
      WHERE id=?`,
  );
  const writePullDraft = db.prepare(
    `UPDATE runs SET pull_draft=?,updated_at=?,
      snapshot_version=CASE WHEN sync_mode='owned' THEN snapshot_version+1 ELSE snapshot_version END
      WHERE id=? AND pull_number IS NOT NULL
      AND (pull_draft IS NULL OR pull_draft<>?)`,
  );
  const activityRows = db.prepare<[string, number], ActivityRow>(
    'SELECT * FROM run_activity WHERE run_id=? ORDER BY id DESC LIMIT ?',
  );
  const latestNoteRows = db.prepare<[string, string], ActivityRow>(
    `SELECT * FROM run_activity WHERE run_id=? AND id IN
    (SELECT max(id) FROM run_activity WHERE run_id=? AND kind='note' AND piece_id IS NOT NULL GROUP BY piece_id)`,
  );
  const workspaceRow = db.prepare<[string], WorkspaceRow>('SELECT * FROM run_workspaces WHERE run_id=?');
  const upsertWorkspaceStmt = db.prepare(
    `INSERT INTO run_workspaces
    (run_id,branch_name,workspace_path,base_sha,head_sha,pushed_sha,state,retain_until,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(run_id) DO UPDATE SET
      branch_name=excluded.branch_name,workspace_path=excluded.workspace_path,
      base_sha=excluded.base_sha,head_sha=excluded.head_sha,pushed_sha=excluded.pushed_sha,
      state=excluded.state,retain_until=excluded.retain_until,updated_at=excluded.updated_at`,
  );
  const writeWorkspace = db.prepare(
    `UPDATE run_workspaces SET
    base_sha=?,head_sha=?,pushed_sha=?,state=?,retain_until=?,updated_at=? WHERE run_id=?`,
  );
  const expiredWorkspaceRows = db.prepare<[number], WorkspaceRow>(
    "SELECT * FROM run_workspaces WHERE state='retained' AND retain_until IS NOT NULL AND retain_until<=? ORDER BY retain_until ASC,created_at ASC,run_id ASC",
  );
  const provisioningWorkspaceRows = db.prepare<[], WorkspaceRow>(
    "SELECT * FROM run_workspaces WHERE state='provisioning' ORDER BY created_at ASC,run_id ASC",
  );

  function move(current: RunRecord, to: RunState, patch: RunPatch): void {
    const next = { ...current, ...patch };
    const resumeState = !BLOCKED_RUN_STATES.includes(to)
      ? null
      : BLOCKED_RUN_STATES.includes(current.state)
        ? current.resumeState
        : current.state;
    writeRun.run(
      to,
      resumeState,
      next.attentionCode,
      next.attentionNote,
      next.pendingFeedback,
      Number(next.planCorrectionUsed),
      now(),
      current.id,
    );
    if (to !== current.state) insertActivityRow(current.id, 'state', stateLabel(to));
  }

  const transition = runInTx(
    (runId: string, from: readonly RunState[], to: RunState, patch: RunPatch = {}) => {
      const current = load(runId);
      if (!current || !from.includes(current.state)) return false;
      move(current, to, patch);
      return true;
    },
  );
  const block = runInTx(
    (
      runId: string,
      to: 'needs_attention' | 'needs_auth' | 'needs_recovery',
      code: RunAttentionCode,
      note: string | null = null,
    ) => {
      const current = load(runId);
      if (current && !isTerminal(current.state)) {
        move(current, to, { attentionCode: code, attentionNote: note });
      }
    },
  );
  const resume = runInTx((runId: string): RunState | undefined => {
    const current = load(runId);
    if (!current?.resumeState) return undefined;
    const to = current.resumeState;
    move(current, to, { attentionCode: null, attentionNote: null });
    return to;
  });
  const addActivity = runInTx(
    (runId: string, kind: ActivityKind, label: string, pieceId: string | null = null): void => {
      insertActivityRow(runId, kind, label, pieceId);
    },
  );
  const setPlanningBase = runInTx((run: RunRecord, base: PlanningBaseDto): void => {
    if (!Value.Check(PlanningBase, base) || base.branch !== run.defaultBranch) throw new TypeError('Invalid planning base');
    const before = load(run.id)?.planningBase?.pullBase;
    const json = JSON.stringify(base);
    const result = writePlanningBase.run(json, now(), run.id, run.ownershipEpoch, run.connectionGeneration, base.branch, json);
    if (result.changes === 0) return;
    // The base tip moves with every merge to it; note only a new pull request base, not each later tip.
    if (base.pullBase && before?.branch === base.pullBase.branch) return;
    const label = base.pullBase ? 'Observed GitHub pull request base' : `Planning source: ${base.quality}`;
    insertActivityRow(run.id, 'note', label);
  });
  const setPullTxn = runInTx((runId: string, pull: PullRef): void => {
    const prev = load(runId);
    const draft = pull.draft === undefined ? null : Number(pull.draft);
    const at = now();
    writePull.run(
      pull.number,
      pull.url,
      pull.headSha,
      draft,
      at,
      pull.number,
      pull.url,
      pull.headSha,
      draft,
      runId,
    );
    if (prev && prev.syncMode === 'owned' && prev.pull?.headSha !== pull.headSha) {
      const transitionOrdinal =
        ctx.countActivityEventsBySdkType(runId, 'engine.pull_head_changed') + 1;
      const pullKey = `engine:pull:${pull.number}:${pull.headSha}:t${transitionOrdinal}`.slice(
        0,
        MAX_STORE_EVENT_ID_CHARS,
      );
      persistProjectedActivity({
        runId,
        pieceId: null,
        sessionRowId: null,
        runtimeSource: 'engine',
        eventId: pullKey,
        sourceVersion: pullKey,
        sdkType: 'engine.pull_head_changed',
        category: 'lifecycle',
        level: 3,
        status: 'info',
        title: `Pull request #${pull.number} head updated`,
        payload: {
          pullNumber: pull.number,
          headSha: pull.headSha,
          pullUrl: pull.url,
        },
        occurredAt: at,
      });
    }
  });
  const upsertWorkspace = db.transaction((input: NewWorkspace): WorkspaceRecord => {
    const at = now();
    const existing = workspaceRow.get(input.runId);
    const baseSha = input.baseSha !== undefined ? input.baseSha : (existing?.base_sha ?? null);
    const headSha = input.headSha !== undefined ? input.headSha : (existing?.head_sha ?? null);
    const pushedSha =
      input.pushedSha !== undefined ? input.pushedSha : (existing?.pushed_sha ?? null);
    const retainUntil =
      input.retainUntil !== undefined ? input.retainUntil : (existing?.retain_until ?? null);
    upsertWorkspaceStmt.run(
      input.runId,
      input.branchName,
      input.workspacePath,
      baseSha,
      headSha,
      pushedSha,
      input.state,
      retainUntil,
      at,
      at,
    );
    return toWorkspace(workspaceRow.get(input.runId) as WorkspaceRow);
  });
  const updateWorkspace = db.transaction((runId: string, patch: WorkspacePatch): void => {
    const row = workspaceRow.get(runId);
    if (!row) return;
    const next = { ...toWorkspace(row), ...patch };
    writeWorkspace.run(
      next.baseSha,
      next.headSha,
      next.pushedSha,
      next.state,
      next.retainUntil,
      now(),
      runId,
    );
  });

  return {
    createRun(run: NewRun): string {
      const id = randomUUID();
      const { planner, implementer, reviewer, merger } = run;
      const inserted = insertRun.run({
        ...run,
        id,
        customInstructions: run.customInstructions ?? null,
        ownerDeviceId: run.ownerDeviceId ?? null,
        ownerDeviceName: run.ownerDeviceName ?? null,
        plannerModel: planner.model,
        plannerEffort: planner.reasoningEffort,
        implementerModel: implementer.model,
        implementerEffort: implementer.reasoningEffort,
        reviewerModel: reviewer.model,
        reviewerEffort: reviewer.reasoningEffort,
        reviewerSameFamily: Number(reviewer.sameFamily),
        mergerModel: merger.model,
        mergerEffort: merger.reasoningEffort,
        conflictMaxAttempts: RUN_LIMITS.maxConflictAttempts,
        conflictStageMs: RUN_LIMITS.conflictStageMs,
        at: now(),
      });
      if (inserted.changes === 0) throw new ApiFailure('RUN_ALREADY_ACTIVE');
      return id;
    },
    run: load,
    markSnapshotSynced(runId: string, remoteBlobSha: string, syncedVersion?: number): void {
      markSnapshotSyncedStmt.run(remoteBlobSha, syncedVersion ?? null, runId);
    },
    listRunsPendingBackfill(): Array<
      Pick<RunRecord, 'id' | 'requesterId' | 'connectionId' | 'snapshotVersion'>
    > {
      return runsPendingBackfillStmt.all().map((row) => ({
        id: row.id,
        requesterId: row.requester_id,
        connectionId: row.connection_id,
        snapshotVersion: row.snapshot_version,
      }));
    },
    collidingActiveRun(
      repoId: string,
      workItemKey: string,
      excludeRunId: string,
    ): RunRecord | undefined {
      const row = collidingActive.get(repoId, workItemKey, excludeRunId);
      return row && toRun(row);
    },
    activeRunForIssue(repoId: string, workItemKey: string): RunRecord | undefined {
      const row = activeForIssue.get(repoId, workItemKey);
      return row && toRun(row);
    },
    runs(requesterId: string, filter: { connectionId?: string; active: boolean }): RunRecord[] {
      return listed
        .all({
          requesterId,
          connectionId: filter.connectionId ?? null,
          active: Number(filter.active),
        })
        .map(toRun);
    },
    known: (): number => lastRow.get()!,
    addedSince: (requesterId: string, known: number): string[] => added.all(requesterId, known),
    nextDue(at: number): RunRecord | undefined {
      const row = due.get(at, at);
      return row && toRun(row);
    },
    /** Runs with a plan or verdict in an older format, or held because their plan could not be read. */
    runsToUpgrade(): string[] {
      return oldRecordRuns.all().map(({ id }) => id);
    },
    schedule(runId: string, at: number): void {
      scheduleRun.run(at, runId);
    },
    transition,
    block,
    resume,
    advanceGeneration(runId: string, generation: number): void {
      advance.run(generation, now(), runId, generation);
    },
    setPlanningBase,
    setPull: setPullTxn,
    setPullDraft(runId: string, draft: boolean): void {
      const value = Number(draft);
      writePullDraft.run(value, now(), runId, value);
    },
    addActivity,
    activity(runId: string, limit: number): ActivityRecord[] {
      return activityRows.all(runId, limit).map(toActivity);
    },
    latestNotes(runId: string): Map<string, ActivityRecord> {
      return new Map(
        latestNoteRows.all(runId, runId).map((row) => [row.piece_id as string, toActivity(row)]),
      );
    },
    workspace(runId: string): WorkspaceRecord | undefined {
      const row = workspaceRow.get(runId);
      return row && toWorkspace(row);
    },
    upsertWorkspace: upsertWorkspace.immediate,
    updateWorkspace: updateWorkspace.immediate,
    expiredWorkspaces(at: number): WorkspaceRecord[] {
      return expiredWorkspaceRows.all(at).map(toWorkspace);
    },
    provisioningWorkspaces(): WorkspaceRecord[] {
      return provisioningWorkspaceRows.all().map(toWorkspace);
    },
  };
}
