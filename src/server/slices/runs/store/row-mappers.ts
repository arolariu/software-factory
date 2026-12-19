import type SQLite from 'better-sqlite3';
import type { RunDefaultsDto } from '../../../../shared/slices/runs/schemas.js';
import type {
  ActivityCategory,
  ActivityEventInput,
  ActivityEventRecord,
  ActivityKind,
  ActivityLevel,
  ActivityRecord,
  ActivityStatus,
  ConflictAttemptRecord,
  ConflictStageOutcome,
  ConflictStageRecord,
  EffectRecord,
  InsightsMaterial,
  InsightsPosition,
  InsightsScope,
  LocalFailureCategory,
  LocalPassKind,
  LocalSessionEventKind,
  LocalSessionEventRecord,
  LocalTurnRecord,
  LocalTurnStatus,
  LocalTurnStatusTransition,
  NewRunCostCheckpoint,
  PieceDecisionRecord,
  PieceRecord,
  PieceState,
  Plan,
  ReviewControl,
  RevisionRecord,
  RoundRecord,
  RunCostCheckpoint,
  RunRecord,
  RunState,
  RunSyncMode,
  RuntimeSource,
  ScopeHold,
  SessionRecord,
  SessionRole,
  Verdict,
  WorkMode,
  WorkspaceRecord,
  WorkspaceState,
} from '../types.js';
import { MAX_AGENT_LABEL_CHARS, MAX_AGENT_LIST_JSON_CHARS } from './constants.js';

export interface RunStoreActivityBus {
  publish(event: ActivityEventRecord): void;
  notifyFinalized(runId: string, state: string): void;
}

export type RequestKind = 'start' | 'plan_decision' | 'action' | 'stop' | 'takeover';
export interface Receipt { runId: string; operationId: string }
export interface ClosedPr { number: number; url: string }
export type NewRun = Omit<
  RunRecord,
  'id' | 'state' | 'resumeState' | 'attentionCode' | 'attentionNote' | 'pendingFeedback'
  | 'planCorrectionUsed' | 'pull' | 'nextPollAt' | 'createdAt' | 'updatedAt' | 'customInstructions'
  | 'conflictLimits' | 'syncMode' | 'ownerDeviceId' | 'ownerDeviceName' | 'ownershipEpoch'
  | 'snapshotVersion' | 'syncedSnapshotVersion' | 'legacyFreeTextRedacted' | 'remoteBlobSha'
  | 'activityFinalizedAt'
> & {
  customInstructions?: string | null;
  ownerDeviceId?: string | null;
  ownerDeviceName?: string | null;
};
export type HydratedPiece = PieceRecord & { closedPrs?: ClosedPr[]; reviewControl?: ReviewControl };
export type HydratedEffect = Omit<EffectRecord, 'runId' | 'connectionGeneration'> & {
  runId?: string;
  connectionGeneration?: number;
};
export type HydratedActivity = Omit<ActivityRecord, 'id' | 'runId'> & { runId?: string };
export interface HydratedRunBundle {
  run: Omit<RunRecord, 'syncMode' | 'syncedSnapshotVersion' | 'legacyFreeTextRedacted' | 'activityFinalizedAt'> & {
    syncMode?: RunSyncMode;
    syncedSnapshotVersion?: number;
    legacyFreeTextRedacted?: boolean;
    activityFinalizedAt?: number | null;
  };
  revisions: RevisionRecord[];
  pieces: HydratedPiece[];
  phaseHold?: ScopeHold;
  pieceDecisions?: PieceDecisionRecord[];
  sessions: SessionRecord[];
  reviewRounds: RoundRecord[];
  costCheckpoints: RunCostCheckpoint[];
  conflictStage: ConflictStageRecord | null;
  conflictAttempts: ConflictAttemptRecord[];
  effects: HydratedEffect[];
  activity: HydratedActivity[];
}
export type HydrateRunResult = 'inserted' | 'updated' | 'stepped_down' | 'ignored' | 'invalid';
export interface ClaimTakeoverPatch {
  ownerDeviceId: string; ownerDeviceName: string; expectedEpoch: number; ownershipEpoch: number;
  snapshotVersion: number; copilotAccountId: string; connectionGeneration: number; remoteBlobSha: string;
  intent: 'resume' | 'stop'; clearGuidance?: boolean; factoryManagedTransfer?: boolean; reconciled?: boolean;
}
export interface RunTakeoverIntent {
  runId: string; requesterId: string; requestId: string; fingerprint: string;
  expectedEpoch: number; targetEpoch: number; expectedBlobSha: string | null; targetBlobSha: string;
  copilotAccountId: string; connectionGeneration: number; intent: 'resume' | 'stop';
  clearGuidance: boolean; factoryManagedTransfer: boolean; createdAt: number; updatedAt: number;
}
export type RunPatch = Partial<Pick<RunRecord, 'attentionCode' | 'attentionNote' | 'pendingFeedback' | 'planCorrectionUsed'>>;
export type PiecePatch = Partial<Omit<PieceRecord, 'runId' | 'pieceId' | 'ordinal' | 'title' | 'scope' | 'acceptanceChecks' | 'dependsOn' | 'updatedAt'>>;
export type SessionPatch = Partial<Pick<
  SessionRecord,
  'model' | 'modelSource' | 'sessionId' | 'sessionUrl' | 'pendingTurnId' | 'providerState' | 'observedAt'
  | 'readMarker' | 'turnEndedAt' | 'active' | 'usageSource' | 'usage'
>>;
export type NewSession = Pick<
  SessionRecord,
  'runId' | 'pieceId' | 'role' | 'workMode' | 'model' | 'reasoningEffort' | 'sessionId' | 'headSha' | 'pendingTurnId' | 'modelSource'
> & { startsPiece?: boolean };
export type RoundPatch = Partial<Pick<
  RoundRecord,
  'state' | 'counted' | 'verdict' | 'commentId' | 'followUpRef' | 'apiReviewStatus' | 'apiReviewHeadSha'
  | 'apiReviewProviderRef' | 'apiReviewRequestedAt' | 'apiReviewCompletedAt' | 'apiReviewReason' | 'apiReviewFindingCount'
>>;
export type NewConflictAttempt = Pick<
  ConflictAttemptRecord,
  'runId' | 'trigger' | 'guidance' | 'mergerModel' | 'expectedBaseSha' | 'expectedHeadSha'
>;
export type ConflictAttemptPatch = Partial<Pick<
  ConflictAttemptRecord,
  'observedModel' | 'state' | 'outcome' | 'problemCode' | 'problemNote' | 'expectedBaseSha' | 'expectedHeadSha'
>>;
export type NewWorkspace = {
  runId: string; branchName: string; workspacePath: string; baseSha?: string | null; headSha?: string | null;
  pushedSha?: string | null; state: WorkspaceState; retainUntil?: number | null;
};
export type WorkspacePatch = Partial<Pick<WorkspaceRecord, 'baseSha' | 'headSha' | 'pushedSha' | 'state' | 'retainUntil'>>;
export type NewLocalTurn = Pick<LocalTurnRecord, 'sessionRowId' | 'runId' | 'passKind' | 'baseSha'> & {
  promptSummary?: string | null; agentPackage?: string | null; agentName?: string | null;
  agentSkills?: readonly string[]; agentScripts?: readonly string[];
};
export type LocalTurnPatch = Partial<Pick<
  LocalTurnRecord,
  'resultSha' | 'status' | 'errorCode' | 'errorNote' | 'failureCategory' | 'errorDetail' | 'exitCode' | 'exitSignal'
  | 'retryCount' | 'toolCallCount' | 'failedToolCount' | 'promptSummary' | 'lastOutputExcerpt' | 'statusHistory'
  | 'agentPackage' | 'agentName' | 'startedAt' | 'endedAt' | 'heartbeatAt'
>> & { agentSkills?: readonly string[]; agentScripts?: readonly string[] };
export type NewLocalSessionEvent = {
  runId: string; sessionRowId: string; kind: LocalSessionEventKind; payload: Record<string, unknown>; occurredAt?: number;
};
export type RunDefaults = RunDefaultsDto;
export type { InsightsMaterial, InsightsPosition, InsightsScope, NewRunCostCheckpoint };

export type RunRow = {
  id: string; requester_id: string; connection_id: string; repo_id: string; identity_id: string; connection_generation: number;
  copilot_account_id: string; repo_owner: string; repo_name: string; provider_repo_id: string; default_branch: string;
  requester_login: string; requester_github_id: string; work_item_key: string; parent_issue_number: number; title: string;
  issue_url: string; work_mode: WorkMode; runner_id: string | null; custom_instructions: string | null;
  planner_model: string; planner_effort: string | null; implementer_model: string;
  implementer_effort: string | null; reviewer_model: string; reviewer_effort: string | null; reviewer_same_family: number;
  merger_model: string | null; merger_effort: string | null;
  conflict_max_attempts: number; conflict_stage_ms: number;
  state: RunState; resume_state: RunState | null; attention_code: string | null; attention_note: string | null;
  pending_feedback: string | null; plan_correction_used: number; pull_number: number | null; pull_url: string | null;
  pull_head_sha: string | null; pull_draft: number | null; next_poll_at: number; created_at: number; updated_at: number;
  sync_mode: RunSyncMode; owner_device_id: string | null; owner_device_name: string | null;
  ownership_epoch: number; snapshot_version: number; synced_snapshot_version: number;
  legacy_free_text_redacted: number; remote_blob_sha: string | null;
  activity_finalized_at: number | null;
};
export type RevisionRow = {
  run_id: string; revision: number; plan_json: string; head_sha: string | null; outside_files: number | null;
  decision: RevisionRecord['decision']; feedback: string | null; decided_at: number | null; created_at: number;
};
export type PieceRow = {
  run_id: string; piece_id: string; ordinal: number; title: string; scope: string; acceptance_checks: string; depends_on: string;
  state: PieceState; blocker: PieceRecord['blocker']; issue_number: number | null; issue_id: string | null; issue_url: string | null;
  pr_number: number | null; pr_url: string | null; head_sha: string | null; head_ref: string | null; rounds_used: number;
  open_findings: number | null; checks: PieceRecord['checks']; checks_passed: number | null; checks_total: number | null;
  checks_wait_started_at: number | null; assigned_at: number | null; attempts: number;
  retry_guidance: string | null; updated_at: number;
};
export type SessionRow = {
  id: string; run_id: string; piece_id: string | null; role: SessionRole; work_mode: WorkMode; model: string;
  model_source: 'configured' | 'provider' | null;
  reasoning_effort: string | null; session_id: string | null; session_url: string | null; head_sha: string | null;
  pending_turn_id: string | null; provider_state: SessionRecord['providerState']; observed_at: number | null;
  read_marker: number | null; turn_ended_at: number | null; active: number;
  usage_source: SessionRecord['usageSource']; ai_credits: number | null; premium_requests: number | null;
  created_at: number; updated_at: number;
};
export type RoundRow = {
  run_id: string; piece_id: string; attempt: number; head_sha: string; reviewer_session: string; state: RoundRecord['state'];
  counted: number; verdict_json: string | null; comment_id: string | null; follow_up_ref: string | null;
  api_review_status: RoundRecord['apiReviewStatus']; api_review_head_sha: string | null;
  api_review_provider_ref: string | null; api_review_requested_at: number | null; api_review_completed_at: number | null;
  api_review_reason: string | null; api_review_finding_count: number | null;
  created_at: number; updated_at: number;
};
export type ScopeHoldRow = {
  hold_id: string; pass: ScopeHold['pass']; session_row_id: string | null; piece_id: string | null; attempt: number | null;
  base_sha: string | null; start_sha: string | null; observed_head_sha: string; branch_name: string | null;
  pull_number: number | null; cause: string; paths_json: string;
};
export type ReviewControlRow = {
  version: number; piece_start_sha: string | null; automatic_closed: number; owner_cycles: number;
  last_unchanged_fix_attempt: number | null; decision_json: string | null;
};
export type PieceDecisionRow = {
  run_id: string; piece_id: string; decision_id: string; request_id: string; version: number; ownership_epoch: number;
  review_attempt: number; reviewed_sha: string; branch_head_sha: string; evidence_digest: string; reason: string;
  action: PieceDecisionRecord['action']; decided_at: number;
};
export type ActivityRow = { id: number; run_id: string; piece_id: string | null; kind: ActivityKind; label: string; occurred_at: number };
export type CostCheckpointRow = {
  run_id: string; stage: RunCostCheckpoint['stage']; run_session_id: string; source: RunCostCheckpoint['source']; source_id: string;
  ai_credits: number | null; premium_requests: number | null; source_ai_credits: number | null;
  source_premium_requests: number | null; observation_marker: number; created_at: number; updated_at: number;
};
export type ConflictStageRow = {
  run_id: string; outcome: ConflictStageOutcome; attempts: number; max_attempts: number; expected_base_sha: string | null;
  expected_head_sha: string; test_merge_base_sha: string | null; test_merge_sha: string | null; started_at: number;
  deadline_at: number; problem_code: string | null; updated_at: number; manual_recheck: number;
};
export type ConflictAttemptRow = {
  run_id: string; attempt: number; trigger: ConflictAttemptRecord['trigger']; guidance: string | null; merger_model: string;
  observed_model: string | null; expected_base_sha: string | null; expected_head_sha: string;
  state: ConflictAttemptRecord['state']; outcome: ConflictAttemptRecord['outcome']; problem_code: string | null;
  problem_note: string | null; created_at: number; updated_at: number;
};
export type WorkspaceRow = {
  run_id: string; branch_name: string; workspace_path: string; base_sha: string | null; head_sha: string | null;
  pushed_sha: string | null; state: WorkspaceState; retain_until: number | null; created_at: number; updated_at: number;
};
export type LocalTurnRow = {
  session_row_id: string; run_id: string; pass_kind: LocalPassKind; base_sha: string; result_sha: string | null;
  status: LocalTurnStatus; error_code: string | null; error_note: string | null;
  failure_category: LocalFailureCategory | null; error_detail: string | null;
  exit_code: number | null; exit_signal: string | null; retry_count: number;
  tool_call_count: number; failed_tool_count: number;
  prompt_summary: string | null; last_output_excerpt: string | null; status_history_json: string;
  agent_package: string | null; agent_name: string | null;
  agent_skills_json: string; agent_scripts_json: string;
  started_at: number | null; ended_at: number | null; heartbeat_at: number | null; created_at: number; updated_at: number;
};
export type LocalSessionEventRow = {
  seq: number; run_id: string; session_row_id: string; kind: LocalSessionEventKind; payload_json: string; occurred_at: number;
};
export type ActivityEventRow = {
  seq: number; run_id: string; piece_id: string | null; session_row_id: string | null; runtime_source: RuntimeSource;
  event_id: string; source_version: string | null; parent_event_id: string | null; sdk_type: string;
  category: ActivityCategory; level: ActivityLevel; status: ActivityStatus; title: string; payload_json: string; occurred_at: number;
};
export type TakeoverIntentRow = {
  run_id: string; requester_id: string; request_id: string; fingerprint: string;
  expected_epoch: number; target_epoch: number; expected_blob_sha: string | null; target_blob_sha: string;
  copilot_account_id: string; connection_generation: number; intent: 'resume' | 'stop';
  clear_guidance: number; factory_managed_transfer: number; created_at: number; updated_at: number;
};
export type ListQuery = {
  requesterId: string; connectionId: string | null; active: number; createdAt: number | null; id: string | null; limit: number;
};
export type InsightsRow = SessionRow & {
  insight_repo_id: string; insight_connection_id: string; insight_repo_owner: string; insight_repo_name: string;
  insight_work_item_key: string; insight_title: string; insight_issue_url: string; insight_work_mode: WorkMode;
  insight_state: RunState; insight_updated_at: number; insight_cost: string | null;
};

/** Shared transactional and activity-projection context passed to decomposed `store/*` query modules. */
export interface RunStoreContext {
  readonly db: SQLite.Database;
  readonly now: () => number;
  runInTx<Args extends unknown[], R>(work: (...args: Args) => R): (...args: Args) => R;
  afterCommit(fn: () => void): void;
  getActivityBus(): RunStoreActivityBus | null;
  load(runId: string): RunRecord | undefined;
  touchOwnedSnapshotVersion(runId: string): void;
  insertActivityRow(runId: string, kind: ActivityKind, label: string, pieceId?: string | null): void;
  persistProjectedActivity(input: ActivityEventInput): ActivityEventRecord | null;
  countActivityEventsByEventId(runId: string, eventId: string): number;
  countActivityEventsBySdkType(runId: string, sdkType: string): number;
  insertRawActivityRow(runId: string, pieceId: string | null, kind: ActivityKind, label: string, occurredAt: number): void;
}

/** Formats a snake_case `RunState` into a human-readable sentence-case activity label. */
export const stateLabel = (state: RunState): string =>
  `${state.charAt(0).toUpperCase()}${state.slice(1).replaceAll('_', ' ')}`;

/** Clips `text` to `length` Unicode code points. */
export const clip = (text: string, length: number): string => Array.from(text).slice(0, length).join('');

/** Trims and bounds a nullable agent package or agent name label. */
export const clipAgentLabel = (value: string | null | undefined): string | null => {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : clip(trimmed, MAX_AGENT_LABEL_CHARS);
};

/** Serializes bounded skill or script name lists into JSON within `MAX_AGENT_LIST_JSON_CHARS`. */
export const serializeAgentList = (items: readonly string[] | undefined, basenameOnly = false): string => {
  if (!items || items.length === 0) return '[]';
  const normalized: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    const entry = basenameOnly
      ? trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1).trim()
      : trimmed;
    if (entry.length === 0) continue;
    normalized.push(entry);
    if (JSON.stringify(normalized).length > MAX_AGENT_LIST_JSON_CHARS) {
      normalized.pop();
      break;
    }
  }
  return JSON.stringify(normalized);
};

/** Deterministically orders cost checkpoints inside an `InsightsMaterial` bundle. */
export const orderedInsightsMaterial = (material: InsightsMaterial): InsightsMaterial => {
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  material.costs.sort(
    (a, b) =>
      a.observationMarker - b.observationMarker ||
      a.createdAt - b.createdAt ||
      compare(a.stage, b.stage) ||
      compare(a.source, b.source) ||
      compare(a.sourceId, b.sourceId),
  );
  return material;
};

/** Maps a SQLite `runs` row into a domain {@link RunRecord}. */
export const toRun = (row: RunRow): RunRecord => ({
  id: row.id, requesterId: row.requester_id, connectionId: row.connection_id, repoId: row.repo_id, identityId: row.identity_id,
  connectionGeneration: row.connection_generation, copilotAccountId: row.copilot_account_id, repoOwner: row.repo_owner,
  repoName: row.repo_name, providerRepoId: row.provider_repo_id, defaultBranch: row.default_branch,
  requesterLogin: row.requester_login, requesterGithubId: row.requester_github_id, workItemKey: row.work_item_key,
  parentIssueNumber: row.parent_issue_number, title: row.title, issueUrl: row.issue_url, workMode: row.work_mode,
  runnerId: row.runner_id, customInstructions: row.custom_instructions,
  planner: { model: row.planner_model, reasoningEffort: row.planner_effort },
  implementer: { model: row.implementer_model, reasoningEffort: row.implementer_effort },
  reviewer: { model: row.reviewer_model, reasoningEffort: row.reviewer_effort, sameFamily: row.reviewer_same_family === 1 },
  merger: { model: row.merger_model ?? row.implementer_model, reasoningEffort: row.merger_effort },
  conflictLimits: { maxAttempts: row.conflict_max_attempts, timeoutMs: row.conflict_stage_ms },
  state: row.state, resumeState: row.resume_state, attentionCode: row.attention_code, attentionNote: row.attention_note,
  pendingFeedback: row.pending_feedback, planCorrectionUsed: row.plan_correction_used === 1,
  pull: row.pull_number === null ? null : {
    number: row.pull_number, url: row.pull_url as string, headSha: row.pull_head_sha as string,
    ...(row.pull_draft !== null && { draft: row.pull_draft === 1 }),
  },
  nextPollAt: row.next_poll_at, createdAt: row.created_at, updatedAt: row.updated_at,
  syncMode: row.sync_mode, ownerDeviceId: row.owner_device_id, ownerDeviceName: row.owner_device_name,
  ownershipEpoch: row.ownership_epoch, snapshotVersion: row.snapshot_version,
  syncedSnapshotVersion: row.synced_snapshot_version, legacyFreeTextRedacted: row.legacy_free_text_redacted === 1,
  remoteBlobSha: row.remote_blob_sha, activityFinalizedAt: row.activity_finalized_at,
});

/** Maps a SQLite `run_plan_revisions` row into a domain {@link RevisionRecord}. */
export const toRevision = (row: RevisionRow): RevisionRecord => ({
  runId: row.run_id, revision: row.revision, plan: JSON.parse(row.plan_json) as Plan, headSha: row.head_sha,
  outsideFiles: row.outside_files, decision: row.decision, feedback: row.feedback, decidedAt: row.decided_at, createdAt: row.created_at,
});

/** Maps a SQLite `run_pieces` row into a domain {@link PieceRecord}. */
export const toPiece = (row: PieceRow): PieceRecord => ({
  runId: row.run_id, pieceId: row.piece_id, ordinal: row.ordinal, title: row.title, scope: row.scope,
  acceptanceChecks: JSON.parse(row.acceptance_checks) as string[], dependsOn: JSON.parse(row.depends_on) as string[],
  state: row.state, blocker: row.blocker, issueNumber: row.issue_number, issueId: row.issue_id, issueUrl: row.issue_url,
  prNumber: row.pr_number, prUrl: row.pr_url, headSha: row.head_sha, headRef: row.head_ref, roundsUsed: row.rounds_used,
  openFindings: row.open_findings, checks: row.checks, checksPassed: row.checks_passed, checksTotal: row.checks_total,
  checksWaitStartedAt: row.checks_wait_started_at, assignedAt: row.assigned_at, attempts: row.attempts,
  retryGuidance: row.retry_guidance, updatedAt: row.updated_at,
});

/** Maps a SQLite `run_sessions` row into a domain {@link SessionRecord}. */
export const toSession = (row: SessionRow): SessionRecord => ({
  id: row.id, runId: row.run_id, pieceId: row.piece_id, role: row.role, workMode: row.work_mode, model: row.model,
  ...(row.model_source === null ? {} : { modelSource: row.model_source }),
  reasoningEffort: row.reasoning_effort, sessionId: row.session_id, sessionUrl: row.session_url, headSha: row.head_sha,
  pendingTurnId: row.pending_turn_id, providerState: row.provider_state, observedAt: row.observed_at,
  readMarker: row.read_marker, turnEndedAt: row.turn_ended_at, active: row.active === 1, usageSource: row.usage_source,
  usage: row.usage_source === null ? null : { aiCredits: row.ai_credits, premiumRequests: row.premium_requests },
  createdAt: row.created_at, updatedAt: row.updated_at,
});

/** Maps a SQLite `run_review_rounds` row into a domain {@link RoundRecord}. */
export const toRound = (row: RoundRow): RoundRecord => ({
  runId: row.run_id, pieceId: row.piece_id, attempt: row.attempt, headSha: row.head_sha, reviewerSession: row.reviewer_session,
  state: row.state, counted: row.counted === 1,
  verdict: row.verdict_json === null ? null : (JSON.parse(row.verdict_json) as Verdict),
  commentId: row.comment_id, followUpRef: row.follow_up_ref, apiReviewStatus: row.api_review_status,
  apiReviewHeadSha: row.api_review_head_sha, apiReviewProviderRef: row.api_review_provider_ref,
  apiReviewRequestedAt: row.api_review_requested_at, apiReviewCompletedAt: row.api_review_completed_at,
  apiReviewReason: row.api_review_reason, apiReviewFindingCount: row.api_review_finding_count,
  createdAt: row.created_at, updatedAt: row.updated_at,
});

export const toPieceDecisionRecord = (row: PieceDecisionRow): PieceDecisionRecord => ({
  runId: row.run_id, pieceId: row.piece_id, id: row.decision_id, requestId: row.request_id, version: row.version,
  ownershipEpoch: row.ownership_epoch, reviewAttempt: row.review_attempt, reviewedSha: row.reviewed_sha,
  branchHeadSha: row.branch_head_sha, evidenceDigest: row.evidence_digest, reason: row.reason,
  action: row.action, decidedAt: row.decided_at,
});

/** Maps a SQLite `run_activity` row into a domain {@link ActivityRecord}. */
export const toActivity = (row: ActivityRow): ActivityRecord => ({
  id: row.id, runId: row.run_id, pieceId: row.piece_id, kind: row.kind, label: row.label, occurredAt: row.occurred_at,
});

/** Maps a SQLite `run_conflict_stages` row into a domain {@link ConflictStageRecord}. */
export const toConflictStage = (row: ConflictStageRow): ConflictStageRecord => ({
  runId: row.run_id, outcome: row.outcome, attempts: row.attempts, maxAttempts: row.max_attempts,
  expectedBaseSha: row.expected_base_sha, expectedHeadSha: row.expected_head_sha, startedAt: row.started_at,
  testMergeBaseSha: row.test_merge_base_sha, testMergeSha: row.test_merge_sha, deadlineAt: row.deadline_at,
  problemCode: row.problem_code, manualRecheck: row.manual_recheck === 1, updatedAt: row.updated_at,
});

/** Maps a SQLite `run_conflict_attempts` row into a domain {@link ConflictAttemptRecord}. */
export const toConflictAttempt = (row: ConflictAttemptRow): ConflictAttemptRecord => ({
  runId: row.run_id, attempt: row.attempt, trigger: row.trigger, guidance: row.guidance, mergerModel: row.merger_model,
  observedModel: row.observed_model, expectedBaseSha: row.expected_base_sha, expectedHeadSha: row.expected_head_sha,
  state: row.state, outcome: row.outcome, problemCode: row.problem_code, problemNote: row.problem_note,
  createdAt: row.created_at, updatedAt: row.updated_at,
});

/** Maps a SQLite `run_takeover_intents` row into a domain {@link RunTakeoverIntent}. */
export const toTakeoverIntent = (row: TakeoverIntentRow): RunTakeoverIntent => ({
  runId: row.run_id, requesterId: row.requester_id, requestId: row.request_id, fingerprint: row.fingerprint,
  expectedEpoch: row.expected_epoch, targetEpoch: row.target_epoch, expectedBlobSha: row.expected_blob_sha,
  targetBlobSha: row.target_blob_sha, copilotAccountId: row.copilot_account_id,
  connectionGeneration: row.connection_generation, intent: row.intent,
  clearGuidance: row.clear_guidance === 1, factoryManagedTransfer: row.factory_managed_transfer === 1,
  createdAt: row.created_at, updatedAt: row.updated_at,
});

/** Maps a SQLite `run_cost_checkpoints` row into a domain {@link RunCostCheckpoint}. */
export const toCostCheckpoint = (row: CostCheckpointRow): RunCostCheckpoint => ({
  runId: row.run_id, stage: row.stage, runSessionId: row.run_session_id, source: row.source, sourceId: row.source_id,
  usage: { aiCredits: row.ai_credits, premiumRequests: row.premium_requests },
  sourceCoverage: row.source_ai_credits === null && row.source_premium_requests === null
    ? null
    : { aiCredits: row.source_ai_credits, premiumRequests: row.source_premium_requests },
  observationMarker: row.observation_marker, createdAt: row.created_at, updatedAt: row.updated_at,
});

/** Maps a SQLite `run_workspaces` row into a domain {@link WorkspaceRecord}. */
export const toWorkspace = (row: WorkspaceRow): WorkspaceRecord => ({
  runId: row.run_id, branchName: row.branch_name, workspacePath: row.workspace_path, baseSha: row.base_sha,
  headSha: row.head_sha, pushedSha: row.pushed_sha, state: row.state, retainUntil: row.retain_until,
  createdAt: row.created_at, updatedAt: row.updated_at,
});

/** Maps a SQLite `run_local_turns` row into a domain {@link LocalTurnRecord}. */
export const toLocalTurn = (row: LocalTurnRow): LocalTurnRecord => ({
  sessionRowId: row.session_row_id, runId: row.run_id, passKind: row.pass_kind, baseSha: row.base_sha,
  resultSha: row.result_sha, status: row.status, errorCode: row.error_code, errorNote: row.error_note,
  failureCategory: row.failure_category, errorDetail: row.error_detail,
  exitCode: row.exit_code, exitSignal: row.exit_signal, retryCount: row.retry_count,
  toolCallCount: row.tool_call_count, failedToolCount: row.failed_tool_count,
  promptSummary: row.prompt_summary, lastOutputExcerpt: row.last_output_excerpt,
  statusHistory: JSON.parse(row.status_history_json) as LocalTurnStatusTransition[],
  agentPackage: row.agent_package, agentName: row.agent_name,
  agentSkills: JSON.parse(row.agent_skills_json) as string[],
  agentScripts: JSON.parse(row.agent_scripts_json) as string[],
  startedAt: row.started_at, endedAt: row.ended_at, heartbeatAt: row.heartbeat_at,
  createdAt: row.created_at, updatedAt: row.updated_at,
});

/** Maps a SQLite `run_local_session_events` row into a domain {@link LocalSessionEventRecord}. */
export const toLocalSessionEvent = (row: LocalSessionEventRow): LocalSessionEventRecord => ({
  seq: row.seq, runId: row.run_id, sessionRowId: row.session_row_id, kind: row.kind,
  payload: JSON.parse(row.payload_json) as Record<string, unknown>, occurredAt: row.occurred_at,
});

/** Maps a SQLite `run_activity_events` row into a domain {@link ActivityEventRecord}. */
export const toActivityEvent = (row: ActivityEventRow): ActivityEventRecord => ({
  seq: row.seq, runId: row.run_id, pieceId: row.piece_id, sessionRowId: row.session_row_id,
  runtimeSource: row.runtime_source, eventId: row.event_id, sourceVersion: row.source_version,
  parentEventId: row.parent_event_id, sdkType: row.sdk_type, category: row.category,
  level: row.level, status: row.status, title: row.title,
  payload: JSON.parse(row.payload_json) as Record<string, unknown>, occurredAt: row.occurred_at,
});
