import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { ApiDto } from '../../shared/api/schemas.js';
import { ApiFailure } from '../http/problems.js';
import { buildLifecycleActivityEvent } from '../runs/activity/lifecycle.js';
import { fitActivityPayload, MAX_ACTIVITY_PAYLOAD_JSON_CHARS } from '../runs/activity/redact.js';
import {
  ACTIVITY_CATEGORIES, levelToNumber, numberToLevel,
  runLimits, terminalRunStates, type ActivityCategory, type ActivityEventInput, type ActivityEventQuery, type ActivityEventRecord,
  type ActivityKind, type ActivityLevel, type ActivityLevelCounts, type ActivityRecord, type ActivityStatus,
  type EffectRecord, type NewActivityEvent, type PieceRecord, type PieceState,
  type Plan, type ConflictAttemptRecord, type ConflictStageRecord, type ConflictStageOutcome, type PullRef, type RevisionRecord,
  type RoundRecord, type RunRecord, type RunState, type RunSyncMode, type RuntimeSource, type SessionRecord, type SessionRole, type Verdict,
  type WorkMode, type NewRunCostCheckpoint, type RunCostCheckpoint, type WorkspaceRecord, type WorkspaceState,
  type LocalPassKind, type LocalTurnRecord, type LocalTurnStatus, type LocalFailureCategory,
  type LocalTurnStatusTransition, type LocalSessionEventKind, type LocalSessionEventRecord,
} from '../runs/types.js';

export interface RunStoreActivityBus {
  publish(event: ActivityEventRecord): void;
  notifyFinalized(runId: string, state: string): void;
}

export type RequestKind = 'start' | 'plan_decision' | 'action' | 'stop' | 'takeover';
export interface Receipt { runId: string; operationId: string }
export interface ClosedPr { number: number; url: string }
export type NewRun = Omit<RunRecord, 'id' | 'state' | 'resumeState' | 'attentionCode' | 'attentionNote' | 'pendingFeedback'
  | 'planCorrectionUsed' | 'pull' | 'nextPollAt' | 'createdAt' | 'updatedAt' | 'customInstructions' | 'conflictLimits'
  | 'syncMode' | 'ownerDeviceId' | 'ownerDeviceName' | 'ownershipEpoch' | 'snapshotVersion' | 'syncedSnapshotVersion'
  | 'legacyFreeTextRedacted' | 'remoteBlobSha' | 'activityFinalizedAt'> & {
  customInstructions?: string | null;
  ownerDeviceId?: string | null;
  ownerDeviceName?: string | null;
};
export type HydratedPiece = PieceRecord & { closedPrs?: ClosedPr[] };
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
  ownerDeviceId: string;
  ownerDeviceName: string;
  expectedEpoch: number;
  ownershipEpoch: number;
  snapshotVersion: number;
  copilotAccountId: string;
  connectionGeneration: number;
  remoteBlobSha: string;
  intent: 'resume' | 'stop';
  clearGuidance?: boolean;
  factoryManagedTransfer?: boolean;
  reconciled?: boolean;
}
export interface RunTakeoverIntent {
  runId: string;
  requesterId: string;
  requestId: string;
  fingerprint: string;
  expectedEpoch: number;
  targetEpoch: number;
  expectedBlobSha: string | null;
  targetBlobSha: string;
  copilotAccountId: string;
  connectionGeneration: number;
  intent: 'resume' | 'stop';
  clearGuidance: boolean;
  factoryManagedTransfer: boolean;
  createdAt: number;
  updatedAt: number;
}
export type RunPatch = Partial<Pick<RunRecord, 'attentionCode' | 'attentionNote' | 'pendingFeedback' | 'planCorrectionUsed'>>;
export type PiecePatch = Partial<Omit<PieceRecord, 'runId' | 'pieceId' | 'ordinal' | 'title' | 'scope' | 'acceptanceChecks' | 'dependsOn' | 'updatedAt'>>;
export type SessionPatch = Partial<Pick<SessionRecord, 'model' | 'modelSource' | 'sessionId' | 'sessionUrl' | 'pendingTurnId' | 'providerState' | 'observedAt'
  | 'readMarker' | 'turnEndedAt' | 'active' | 'usageSource' | 'usage'>>;
export type NewSession = Pick<SessionRecord, 'runId' | 'pieceId' | 'role' | 'workMode' | 'model' | 'reasoningEffort' | 'sessionId' | 'headSha' | 'pendingTurnId' | 'modelSource'>;
export type RoundPatch = Partial<Pick<RoundRecord, 'state' | 'counted' | 'verdict' | 'commentId' | 'followUpRef'
  | 'apiReviewStatus' | 'apiReviewHeadSha' | 'apiReviewProviderRef' | 'apiReviewRequestedAt' | 'apiReviewCompletedAt'
  | 'apiReviewReason' | 'apiReviewFindingCount'>>;
export type NewConflictAttempt = Pick<ConflictAttemptRecord, 'runId' | 'trigger' | 'guidance' | 'mergerModel'
  | 'expectedBaseSha' | 'expectedHeadSha'>;
export type ConflictAttemptPatch = Partial<Pick<ConflictAttemptRecord, 'observedModel' | 'state' | 'outcome'
  | 'problemCode' | 'problemNote' | 'expectedBaseSha' | 'expectedHeadSha'>>;
export type NewWorkspace = {
  runId: string; branchName: string; workspacePath: string; baseSha?: string | null; headSha?: string | null;
  pushedSha?: string | null; state: WorkspaceState; retainUntil?: number | null;
};
export type WorkspacePatch = Partial<Pick<WorkspaceRecord, 'baseSha' | 'headSha' | 'pushedSha' | 'state' | 'retainUntil'>>;
export type NewLocalTurn = Pick<LocalTurnRecord, 'sessionRowId' | 'runId' | 'passKind' | 'baseSha'> & {
  promptSummary?: string | null;
  agentPackage?: string | null;
  agentName?: string | null;
  agentSkills?: readonly string[];
  agentScripts?: readonly string[];
};
export type LocalTurnPatch = Partial<Pick<LocalTurnRecord, 'resultSha' | 'status' | 'errorCode' | 'errorNote'
  | 'failureCategory' | 'errorDetail' | 'exitCode' | 'exitSignal' | 'retryCount' | 'toolCallCount'
  | 'failedToolCount' | 'promptSummary' | 'lastOutputExcerpt' | 'statusHistory'
  | 'agentPackage' | 'agentName'
  | 'startedAt' | 'endedAt' | 'heartbeatAt'>> & {
  agentSkills?: readonly string[];
  agentScripts?: readonly string[];
};
export type NewLocalSessionEvent = {
  runId: string;
  sessionRowId: string;
  kind: LocalSessionEventKind;
  payload: Record<string, unknown>;
  occurredAt?: number;
};
// The API body itself, so a validated body saves as is; the run_defaults CHECK admits only the two work modes.
export type RunDefaults = ApiDto<'runDefaults'>;

type RunRow = {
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
type RevisionRow = {
  run_id: string; revision: number; plan_json: string; head_sha: string | null; outside_files: number | null;
  decision: RevisionRecord['decision']; feedback: string | null; decided_at: number | null; created_at: number;
};
type PieceRow = {
  run_id: string; piece_id: string; ordinal: number; title: string; scope: string; acceptance_checks: string; depends_on: string;
  state: PieceState; blocker: PieceRecord['blocker']; issue_number: number | null; issue_id: string | null; issue_url: string | null;
  pr_number: number | null; pr_url: string | null; head_sha: string | null; head_ref: string | null; rounds_used: number;
  open_findings: number | null; checks: PieceRecord['checks']; checks_passed: number | null; checks_total: number | null;
  checks_wait_started_at: number | null; assigned_at: number | null; attempts: number;
  retry_guidance: string | null; updated_at: number;
};
type SessionRow = {
  id: string; run_id: string; piece_id: string | null; role: SessionRole; work_mode: WorkMode; model: string;
  model_source: 'configured' | 'provider' | null;
  reasoning_effort: string | null; session_id: string | null; session_url: string | null; head_sha: string | null;
  pending_turn_id: string | null; provider_state: SessionRecord['providerState']; observed_at: number | null;
  read_marker: number | null; turn_ended_at: number | null; active: number;
  usage_source: SessionRecord['usageSource']; ai_credits: number | null; premium_requests: number | null;
  created_at: number; updated_at: number;
};
type RoundRow = {
  run_id: string; piece_id: string; attempt: number; head_sha: string; reviewer_session: string; state: RoundRecord['state'];
  counted: number; verdict_json: string | null; comment_id: string | null; follow_up_ref: string | null;
  api_review_status: RoundRecord['apiReviewStatus']; api_review_head_sha: string | null;
  api_review_provider_ref: string | null; api_review_requested_at: number | null; api_review_completed_at: number | null;
  api_review_reason: string | null; api_review_finding_count: number | null;
  created_at: number; updated_at: number;
};
type ActivityRow = { id: number; run_id: string; piece_id: string | null; kind: ActivityKind; label: string; occurred_at: number };
type CostCheckpointRow = {
  run_id: string; stage: RunCostCheckpoint['stage']; run_session_id: string; source: RunCostCheckpoint['source']; source_id: string;
  ai_credits: number | null; premium_requests: number | null; source_ai_credits: number | null;
  source_premium_requests: number | null; observation_marker: number; created_at: number; updated_at: number;
};
type ConflictStageRow = {
  run_id: string; outcome: ConflictStageOutcome; attempts: number; max_attempts: number; expected_base_sha: string | null;
  expected_head_sha: string; test_merge_base_sha: string | null; test_merge_sha: string | null; started_at: number;
  deadline_at: number; problem_code: string | null; updated_at: number; manual_recheck: number;
};
type ConflictAttemptRow = {
  run_id: string; attempt: number; trigger: ConflictAttemptRecord['trigger']; guidance: string | null; merger_model: string;
  observed_model: string | null; expected_base_sha: string | null; expected_head_sha: string;
  state: ConflictAttemptRecord['state']; outcome: ConflictAttemptRecord['outcome']; problem_code: string | null;
  problem_note: string | null; created_at: number; updated_at: number;
};
type WorkspaceRow = {
  run_id: string; branch_name: string; workspace_path: string; base_sha: string | null; head_sha: string | null;
  pushed_sha: string | null; state: WorkspaceState; retain_until: number | null; created_at: number; updated_at: number;
};
type LocalTurnRow = {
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
type LocalSessionEventRow = {
  seq: number; run_id: string; session_row_id: string; kind: LocalSessionEventKind; payload_json: string; occurred_at: number;
};
type ActivityEventRow = {
  seq: number;
  run_id: string;
  piece_id: string | null;
  session_row_id: string | null;
  runtime_source: RuntimeSource;
  event_id: string;
  source_version: string | null;
  parent_event_id: string | null;
  sdk_type: string;
  category: ActivityCategory;
  level: ActivityLevel;
  status: ActivityStatus;
  title: string;
  payload_json: string;
  occurred_at: number;
};
type TakeoverIntentRow = {
  run_id: string; requester_id: string; request_id: string; fingerprint: string;
  expected_epoch: number; target_epoch: number; expected_blob_sha: string | null; target_blob_sha: string;
  copilot_account_id: string; connection_generation: number; intent: 'resume' | 'stop';
  clear_guidance: number; factory_managed_transfer: number; created_at: number; updated_at: number;
};
type ListQuery = { requesterId: string; connectionId: string | null; active: number; createdAt: number | null; id: string | null; limit: number };

export type InsightsPosition = { connectionId: string; repoId: string; id: string };
export type InsightsScope = { requesterId: string; connectionIds: readonly string[]; repoId?: string; start: number; end: number;
  after?: InsightsPosition };
export type InsightsMaterial = {
  run: Pick<RunRecord, 'id' | 'repoId' | 'connectionId' | 'repoOwner' | 'repoName' | 'workItemKey' | 'title' | 'issueUrl' | 'workMode' | 'state' | 'updatedAt'>;
  sessions: SessionRecord[];
  costs: RunCostCheckpoint[];
};

export const insightsMaterialSql = (repoFilter: boolean, after = false) => `
  SELECT s.*, r.repo_id AS insight_repo_id, r.connection_id AS insight_connection_id,
    r.repo_owner AS insight_repo_owner, r.repo_name AS insight_repo_name, r.work_item_key AS insight_work_item_key,
    r.title AS insight_title, r.issue_url AS insight_issue_url, r.work_mode AS insight_work_mode,
    r.state AS insight_state, r.updated_at AS insight_updated_at,
    CASE WHEN c.run_id IS NULL THEN NULL ELSE json_object(
      'run_id',c.run_id,'stage',c.stage,'run_session_id',c.run_session_id,'source',c.source,'source_id',c.source_id,
      'ai_credits',c.ai_credits,'premium_requests',c.premium_requests,'source_ai_credits',c.source_ai_credits,
      'source_premium_requests',c.source_premium_requests,'observation_marker',c.observation_marker,
      'created_at',c.created_at,'updated_at',c.updated_at) END AS insight_cost
  FROM runs r INDEXED BY runs_insights_scope
  CROSS JOIN run_sessions s INDEXED BY run_sessions_insights_order
  LEFT JOIN run_cost_checkpoints c INDEXED BY run_cost_checkpoints_by_session ON c.run_id=s.run_id AND c.run_session_id=s.id
  WHERE r.requester_id=@requesterId AND r.connection_id=@connectionId
    ${repoFilter ? 'AND r.repo_id=@repoId' : ''}
    ${after ? (repoFilter ? 'AND r.id > @afterId' : 'AND (r.repo_id,r.id) > (@afterRepo,@afterId)') : ''}
    AND s.run_id=r.id
    -- Keep the window probe on the run, before joining its full history.
    AND EXISTS (SELECT 1 FROM run_sessions candidate INDEXED BY run_sessions_insights_scope
      WHERE candidate.run_id=r.id AND coalesce(candidate.observed_at,candidate.updated_at)>=@start
        AND coalesce(candidate.observed_at,candidate.updated_at)<=@end LIMIT 1 OFFSET 0)
  ORDER BY r.connection_id,r.repo_id,r.id`;

type InsightsRow = SessionRow & {
  insight_repo_id: string; insight_connection_id: string; insight_repo_owner: string; insight_repo_name: string;
  insight_work_item_key: string; insight_title: string; insight_issue_url: string; insight_work_mode: WorkMode;
  insight_state: RunState; insight_updated_at: number; insight_cost: string | null;
};
const orderedInsightsMaterial = (material: InsightsMaterial): InsightsMaterial => {
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  material.costs.sort((a, b) => a.observationMarker - b.observationMarker || a.createdAt - b.createdAt ||
    compare(a.stage, b.stage) || compare(a.source, b.source) || compare(a.sourceId, b.sourceId));
  return material;
};

const nonterminal = "state NOT IN ('completed','rejected','stopped','failed')";
const terminal: readonly RunState[] = terminalRunStates;
const blocked: readonly RunState[] = ['needs_attention', 'needs_auth', 'needs_recovery'];
const resumableStates: readonly RunState[] = [
  'planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge',
  'resolving_conflicts', 'ready_for_review', 'stopping',
];
const stateLabel = (state: RunState) => `${state.charAt(0).toUpperCase()}${state.slice(1).replaceAll('_', ' ')}`;
const clip = (text: string, length: number) => Array.from(text).slice(0, length).join('');
const clipAgentLabel = (value: string | null | undefined): string | null => {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : clip(trimmed, 64);
};
const serializeAgentList = (items: readonly string[] | undefined, basenameOnly = false): string => {
  if (!items || items.length === 0) return '[]';
  const normalized: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    const entry = basenameOnly
      ? trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1).trim()
      : trimmed;
    if (entry.length === 0) continue;
    normalized.push(entry);
    if (JSON.stringify(normalized).length > 4096) {
      normalized.pop();
      break;
    }
  }
  return JSON.stringify(normalized);
};

const toRun = (row: RunRow): RunRecord => ({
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
  remoteBlobSha: row.remote_blob_sha,
  activityFinalizedAt: row.activity_finalized_at,
});
const toRevision = (row: RevisionRow): RevisionRecord => ({
  runId: row.run_id, revision: row.revision, plan: JSON.parse(row.plan_json) as Plan, headSha: row.head_sha,
  outsideFiles: row.outside_files, decision: row.decision, feedback: row.feedback, decidedAt: row.decided_at,
  createdAt: row.created_at,
});
const toPiece = (row: PieceRow): PieceRecord => ({
  runId: row.run_id, pieceId: row.piece_id, ordinal: row.ordinal, title: row.title, scope: row.scope,
  acceptanceChecks: JSON.parse(row.acceptance_checks) as string[], dependsOn: JSON.parse(row.depends_on) as string[],
  state: row.state, blocker: row.blocker, issueNumber: row.issue_number, issueId: row.issue_id, issueUrl: row.issue_url,
  prNumber: row.pr_number, prUrl: row.pr_url, headSha: row.head_sha, headRef: row.head_ref, roundsUsed: row.rounds_used,
  openFindings: row.open_findings, checks: row.checks, checksPassed: row.checks_passed, checksTotal: row.checks_total,
  checksWaitStartedAt: row.checks_wait_started_at, assignedAt: row.assigned_at, attempts: row.attempts,
  retryGuidance: row.retry_guidance, updatedAt: row.updated_at,
});
const toSession = (row: SessionRow): SessionRecord => ({
  id: row.id, runId: row.run_id, pieceId: row.piece_id, role: row.role, workMode: row.work_mode, model: row.model,
  ...(row.model_source === null ? {} : { modelSource: row.model_source }),
  reasoningEffort: row.reasoning_effort, sessionId: row.session_id, sessionUrl: row.session_url, headSha: row.head_sha,
  pendingTurnId: row.pending_turn_id, providerState: row.provider_state, observedAt: row.observed_at,
  readMarker: row.read_marker, turnEndedAt: row.turn_ended_at, active: row.active === 1, usageSource: row.usage_source,
  usage: row.usage_source === null ? null : { aiCredits: row.ai_credits, premiumRequests: row.premium_requests },
  createdAt: row.created_at, updatedAt: row.updated_at,
});
const toRound = (row: RoundRow): RoundRecord => ({
  runId: row.run_id, pieceId: row.piece_id, attempt: row.attempt, headSha: row.head_sha, reviewerSession: row.reviewer_session,
  state: row.state, counted: row.counted === 1,
  verdict: row.verdict_json === null ? null : JSON.parse(row.verdict_json) as Verdict,
  commentId: row.comment_id, followUpRef: row.follow_up_ref, apiReviewStatus: row.api_review_status,
  apiReviewHeadSha: row.api_review_head_sha, apiReviewProviderRef: row.api_review_provider_ref,
  apiReviewRequestedAt: row.api_review_requested_at, apiReviewCompletedAt: row.api_review_completed_at,
  apiReviewReason: row.api_review_reason, apiReviewFindingCount: row.api_review_finding_count,
  createdAt: row.created_at, updatedAt: row.updated_at,
});
const toActivity = (row: ActivityRow): ActivityRecord => ({
  id: row.id, runId: row.run_id, pieceId: row.piece_id, kind: row.kind, label: row.label, occurredAt: row.occurred_at,
});
const toConflictStage = (row: ConflictStageRow): ConflictStageRecord => ({
  runId: row.run_id, outcome: row.outcome, attempts: row.attempts, maxAttempts: row.max_attempts,
  expectedBaseSha: row.expected_base_sha, expectedHeadSha: row.expected_head_sha, startedAt: row.started_at,
  testMergeBaseSha: row.test_merge_base_sha, testMergeSha: row.test_merge_sha, deadlineAt: row.deadline_at,
  problemCode: row.problem_code, manualRecheck: row.manual_recheck === 1, updatedAt: row.updated_at,
});
const toConflictAttempt = (row: ConflictAttemptRow): ConflictAttemptRecord => ({
  runId: row.run_id, attempt: row.attempt, trigger: row.trigger, guidance: row.guidance, mergerModel: row.merger_model,
  observedModel: row.observed_model, expectedBaseSha: row.expected_base_sha, expectedHeadSha: row.expected_head_sha,
  state: row.state, outcome: row.outcome, problemCode: row.problem_code, problemNote: row.problem_note,
  createdAt: row.created_at, updatedAt: row.updated_at,
});
const toTakeoverIntent = (row: TakeoverIntentRow): RunTakeoverIntent => ({
  runId: row.run_id, requesterId: row.requester_id, requestId: row.request_id, fingerprint: row.fingerprint,
  expectedEpoch: row.expected_epoch, targetEpoch: row.target_epoch, expectedBlobSha: row.expected_blob_sha,
  targetBlobSha: row.target_blob_sha, copilotAccountId: row.copilot_account_id,
  connectionGeneration: row.connection_generation, intent: row.intent,
  clearGuidance: row.clear_guidance === 1, factoryManagedTransfer: row.factory_managed_transfer === 1,
  createdAt: row.created_at, updatedAt: row.updated_at,
});
const toCostCheckpoint = (row: CostCheckpointRow): RunCostCheckpoint => ({
  runId: row.run_id, stage: row.stage, runSessionId: row.run_session_id, source: row.source, sourceId: row.source_id,
  usage: { aiCredits: row.ai_credits, premiumRequests: row.premium_requests },
  sourceCoverage: row.source_ai_credits === null && row.source_premium_requests === null
    ? null
    : { aiCredits: row.source_ai_credits, premiumRequests: row.source_premium_requests },
  observationMarker: row.observation_marker, createdAt: row.created_at, updatedAt: row.updated_at,
});
const toWorkspace = (row: WorkspaceRow): WorkspaceRecord => ({
  runId: row.run_id, branchName: row.branch_name, workspacePath: row.workspace_path, baseSha: row.base_sha,
  headSha: row.head_sha, pushedSha: row.pushed_sha, state: row.state, retainUntil: row.retain_until,
  createdAt: row.created_at, updatedAt: row.updated_at,
});
const toLocalTurn = (row: LocalTurnRow): LocalTurnRecord => ({
  sessionRowId: row.session_row_id, runId: row.run_id, passKind: row.pass_kind, baseSha: row.base_sha,
  resultSha: row.result_sha, status: row.status, errorCode: row.error_code, errorNote: row.error_note,
  failureCategory: row.failure_category, errorDetail: row.error_detail,
  exitCode: row.exit_code, exitSignal: row.exit_signal, retryCount: row.retry_count,
  toolCallCount: row.tool_call_count, failedToolCount: row.failed_tool_count,
  promptSummary: row.prompt_summary, lastOutputExcerpt: row.last_output_excerpt,
  statusHistory: JSON.parse(row.status_history_json) as LocalTurnStatusTransition[],
  agentPackage: row.agent_package,
  agentName: row.agent_name,
  agentSkills: JSON.parse(row.agent_skills_json) as string[],
  agentScripts: JSON.parse(row.agent_scripts_json) as string[],
  startedAt: row.started_at, endedAt: row.ended_at, heartbeatAt: row.heartbeat_at,
  createdAt: row.created_at, updatedAt: row.updated_at,
});
const toLocalSessionEvent = (row: LocalSessionEventRow): LocalSessionEventRecord => ({
  seq: row.seq, runId: row.run_id, sessionRowId: row.session_row_id, kind: row.kind,
  payload: JSON.parse(row.payload_json) as Record<string, unknown>,
  occurredAt: row.occurred_at,
});
const ALLOWED_ACTIVITY_CATEGORIES: ReadonlySet<string> = new Set(ACTIVITY_CATEGORIES);
const toActivityEvent = (row: ActivityEventRow): ActivityEventRecord => ({
  seq: row.seq,
  runId: row.run_id,
  pieceId: row.piece_id,
  sessionRowId: row.session_row_id,
  runtimeSource: row.runtime_source,
  eventId: row.event_id,
  sourceVersion: row.source_version,
  parentEventId: row.parent_event_id,
  sdkType: row.sdk_type,
  category: row.category,
  level: row.level,
  status: row.status,
  title: row.title,
  payload: JSON.parse(row.payload_json) as Record<string, unknown>,
  occurredAt: row.occurred_at,
});

/** Immediately reschedules `needs_attention` runs held on `VISUAL_EVIDENCE_INVALID` when the visual-evidence gate is disabled. */
export function rescheduleVisualEvidenceHeldRuns(db: SQLite.Database, at: number): void {
  db.prepare(
    "UPDATE runs SET next_poll_at=? WHERE state='needs_attention' AND attention_code='VISUAL_EVIDENCE_INVALID'",
  ).run(at);
}

// This store neither authorizes nor performs effects. Patches merge over the stored record, and the store alone keeps
// resume_state: entering a blocked state remembers the state to return to, and leaving one forgets it.
export function createRunStore(db: SQLite.Database, now: () => number = Date.now) {
  const insightsRows = [false, true].map((repoFilter) => [false, true].map((after) => db.prepare<{
    requesterId: string; connectionId: string; repoId?: string; start: number; end: number;
    afterRepo?: string; afterId?: string;
  }, InsightsRow>(insightsMaterialSql(repoFilter, after))));
  const changes = db.prepare<[], { changes: number }>('SELECT total_changes() AS changes');
  const insightsEpoch = randomUUID();
  const requestRow = db.prepare<[string, string], { kind: RequestKind; fingerprint: string; run_id: string; operation_id: string }>(
    'SELECT kind,fingerprint,run_id,operation_id FROM run_requests WHERE requester_id=? AND request_id=?');
  const insertRequest = db.prepare(`INSERT INTO run_requests (requester_id,request_id,kind,fingerprint,run_id,operation_id,created_at)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(requester_id,request_id) DO NOTHING`);
  const insertRun = db.prepare(`INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,
      copilot_account_id,repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
      parent_issue_number,title,issue_url,work_mode,runner_id,custom_instructions,planner_model,planner_effort,implementer_model,implementer_effort,reviewer_model,
      reviewer_effort,reviewer_same_family,merger_model,merger_effort,conflict_max_attempts,conflict_stage_ms,state,next_poll_at,created_at,updated_at,
      sync_mode,owner_device_id,owner_device_name,ownership_epoch,snapshot_version,synced_snapshot_version,legacy_free_text_redacted,remote_blob_sha)
    VALUES (@id,@requesterId,@connectionId,@repoId,@identityId,@connectionGeneration,@copilotAccountId,@repoOwner,@repoName,
      @providerRepoId,@defaultBranch,@requesterLogin,@requesterGithubId,@workItemKey,@parentIssueNumber,@title,@issueUrl,@workMode,@runnerId,
      @customInstructions,@plannerModel,@plannerEffort,@implementerModel,@implementerEffort,@reviewerModel,@reviewerEffort,@reviewerSameFamily,@mergerModel,@mergerEffort,
      @conflictMaxAttempts,@conflictStageMs,'planning',@at,@at,@at,
      'owned',@ownerDeviceId,@ownerDeviceName,1,1,0,0,NULL)
    ON CONFLICT DO NOTHING`);
  const updateRunRunnerIdStmt = db.prepare<[string, number, string]>(
    "UPDATE runs SET runner_id=?,updated_at=? WHERE id=? AND work_mode='byoc'",
  );
  const runById = db.prepare<[string], RunRow>('SELECT * FROM runs WHERE id=?');
  const activeForIssue = db.prepare<[string, string], RunRow>(`SELECT * FROM runs WHERE repo_id=? AND work_item_key=? AND ${nonterminal}
    ORDER BY CASE WHEN sync_mode='owned' AND state<>'stopping' THEN 0 WHEN sync_mode='owned' THEN 1 ELSE 2 END, created_at DESC, id LIMIT 1`);
  const collidingActive = db.prepare<[string, string, string], RunRow>(`SELECT * FROM runs
    WHERE repo_id=? AND work_item_key=? AND id<>? AND state NOT IN ('stopping','completed','rejected','stopped','failed')
    ORDER BY CASE WHEN sync_mode='owned' THEN 0 ELSE 1 END, created_at ASC, id ASC LIMIT 1`);
  const listed = db.prepare<ListQuery, RunRow>(`SELECT * FROM runs WHERE requester_id=@requesterId
      AND (@connectionId IS NULL OR connection_id=@connectionId) AND (@active=0 OR ${nonterminal})
      AND (@createdAt IS NULL OR created_at<@createdAt OR (created_at=@createdAt AND id>@id))
    ORDER BY created_at DESC,id LIMIT @limit`);
  // A run in needs_recovery while planning waits on a planner session, the only effect on the whole run that planning makes.
  // The engine bounds that wait, so the run keeps polling; one held on a filing write waits for Recheck. Runs with a draft
  // pull request (or GitHub-managed runs) also poll while awaiting approval so watch sees a merge or close of the pull request.
  // Mirrored runs are never polled.
  const due = db.prepare<[number, number], RunRow>(`SELECT * FROM runs WHERE sync_mode='owned' AND ${nonterminal}
      AND (
        ((state<>'awaiting_approval' OR work_mode='github_managed' OR pull_number IS NOT NULL)
          AND (state<>'needs_attention' OR attention_code IN
            ('PIECES_BLOCKED','PLANNER_WAITING','RUNS_DISABLED','VISUAL_EVIDENCE_INVALID'))
          AND (state<>'needs_recovery' OR (resume_state='planning' AND (attention_code IS NULL OR attention_code<>'RUNNER_LOST')))
          AND next_poll_at<=?)
        OR id IN (SELECT run_id FROM run_conflict_stages WHERE outcome='running' AND deadline_at<=?)
      )
    ORDER BY next_poll_at,created_at,id LIMIT 1`);
  const scheduleRun = db.prepare('UPDATE runs SET next_poll_at=? WHERE id=?');
  const incompatibleRuns = db.prepare<[], RunRow>(
    `SELECT * FROM runs WHERE sync_mode='owned' AND state='needs_attention' AND attention_code='PLAN_INCOMPATIBLE' ORDER BY created_at,id`,
  );
  const bumpSnapshotVersionStmt = db.prepare<[string], { snapshot_version: number }>(
    "UPDATE runs SET snapshot_version=snapshot_version+1 WHERE id=? AND sync_mode='owned' RETURNING snapshot_version",
  );
  const touchOwnedSnapshotVersion = db.prepare<[string]>(
    "UPDATE runs SET snapshot_version=snapshot_version+1 WHERE id=? AND sync_mode='owned'",
  );
  const markSnapshotSyncedStmt = db.prepare<[string, number | null, string]>(
    "UPDATE runs SET remote_blob_sha=?,synced_snapshot_version=MAX(synced_snapshot_version,COALESCE(?,snapshot_version)) WHERE id=? AND sync_mode='owned'",
  );
  const runsPendingBackfillStmt = db.prepare<[], {
    id: string; requester_id: string; connection_id: string; snapshot_version: number;
  }>("SELECT id,requester_id,connection_id,snapshot_version FROM runs WHERE sync_mode='owned' AND work_mode<>'byoc' AND (remote_blob_sha IS NULL OR snapshot_version>synced_snapshot_version) ORDER BY created_at ASC,id ASC");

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
  const clearRunActivity = db.prepare('DELETE FROM run_activity WHERE run_id=?');
  const clearRunEffects = db.prepare('DELETE FROM run_effects WHERE run_id=?');
  const clearRunConflictAttempts = db.prepare('DELETE FROM run_conflict_attempts WHERE run_id=?');
  const clearRunConflictStages = db.prepare('DELETE FROM run_conflict_stages WHERE run_id=?');
  const clearRunCostCheckpoints = db.prepare('DELETE FROM run_cost_checkpoints WHERE run_id=?');
  const clearRunReviewRounds = db.prepare('DELETE FROM run_review_rounds WHERE run_id=?');
  const clearRunSessions = db.prepare('DELETE FROM run_sessions WHERE run_id=?');
  const clearRunPieces = db.prepare('DELETE FROM run_pieces WHERE run_id=?');
  const clearRunRevisions = db.prepare('DELETE FROM run_plan_revisions WHERE run_id=?');
  const insertHydratedRevision = db.prepare(`INSERT INTO run_plan_revisions
    (run_id,revision,plan_json,head_sha,outside_files,decision,feedback,decided_at,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const insertHydratedPiece = db.prepare(`INSERT INTO run_pieces
    (run_id,piece_id,ordinal,title,scope,acceptance_checks,depends_on,state,blocker,issue_number,issue_id,issue_url,
      pr_number,pr_url,head_sha,head_ref,rounds_used,open_findings,checks,checks_passed,checks_total,checks_wait_started_at,
      assigned_at,attempts,closed_prs,retry_guidance,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertHydratedSession = db.prepare(`INSERT INTO run_sessions
    (id,run_id,piece_id,role,work_mode,model,model_source,reasoning_effort,session_id,session_url,head_sha,pending_turn_id,
      provider_state,observed_at,read_marker,turn_ended_at,active,usage_source,ai_credits,premium_requests,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertHydratedRound = db.prepare(`INSERT INTO run_review_rounds
    (run_id,piece_id,attempt,head_sha,reviewer_session,state,counted,verdict_json,comment_id,follow_up_ref,
      api_review_status,api_review_head_sha,api_review_provider_ref,api_review_requested_at,api_review_completed_at,
      api_review_reason,api_review_finding_count,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertHydratedCostCheckpoint = db.prepare(`INSERT INTO run_cost_checkpoints
    (run_id,stage,run_session_id,source,source_id,ai_credits,premium_requests,source_ai_credits,source_premium_requests,
      observation_marker,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertHydratedEffect = db.prepare(`INSERT INTO run_effects
    (id,run_id,piece_id,kind,subject,state,provider_ref,problem_code,connection_generation,attempts,reserved_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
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
      copilot_account_id=?,connection_generation=?,remote_blob_sha=?,
      next_poll_at=?,updated_at=?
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
  const takeoverIntentRow = db.prepare<[string], TakeoverIntentRow>(
    'SELECT * FROM run_takeover_intents WHERE run_id=?',
  );
  const takeoverIntentRows = db.prepare<[], TakeoverIntentRow>(
    'SELECT * FROM run_takeover_intents ORDER BY created_at,run_id',
  );
  const upsertTakeoverIntentStmt = db.prepare(`INSERT INTO run_takeover_intents
    (run_id,requester_id,request_id,fingerprint,expected_epoch,target_epoch,expected_blob_sha,target_blob_sha,
      copilot_account_id,connection_generation,intent,clear_guidance,factory_managed_transfer,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(run_id) DO UPDATE SET
      requester_id=excluded.requester_id,request_id=excluded.request_id,fingerprint=excluded.fingerprint,
      expected_epoch=excluded.expected_epoch,target_epoch=excluded.target_epoch,
      expected_blob_sha=excluded.expected_blob_sha,target_blob_sha=excluded.target_blob_sha,
      copilot_account_id=excluded.copilot_account_id,connection_generation=excluded.connection_generation,
      intent=excluded.intent,clear_guidance=excluded.clear_guidance,
      factory_managed_transfer=excluded.factory_managed_transfer,updated_at=excluded.updated_at`);
  const deleteTakeoverIntentStmt = db.prepare('DELETE FROM run_takeover_intents WHERE run_id=?');
  const writeRun = db.prepare(`UPDATE runs SET state=?,resume_state=?,attention_code=?,attention_note=?,pending_feedback=?,
    plan_correction_used=?,updated_at=?,
    snapshot_version=CASE WHEN sync_mode='owned' THEN snapshot_version+1 ELSE snapshot_version END
    WHERE id=?`);
  const advance = db.prepare('UPDATE runs SET connection_generation=?,updated_at=? WHERE id=? AND connection_generation<?');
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
  const revisionRows = db.prepare<[string], RevisionRow>('SELECT * FROM run_plan_revisions WHERE run_id=? ORDER BY revision');
  const lastRevision = db.prepare<[string], { last: number | null }>('SELECT max(revision) AS last FROM run_plan_revisions WHERE run_id=?');
  const insertRevision = db.prepare(`INSERT INTO run_plan_revisions (run_id,revision,plan_json,head_sha,outside_files,created_at)
    VALUES (?,?,?,?,?,?)`);
  const clearPlanning = db.prepare(
    `UPDATE runs SET pending_feedback=NULL,plan_correction_used=0,updated_at=?,
      snapshot_version=CASE WHEN sync_mode='owned' THEN snapshot_version+1 ELSE snapshot_version END
      WHERE id=?`,
  );
  const decide = db.prepare(`UPDATE run_plan_revisions SET decision=?,feedback=?,decided_at=?
    WHERE run_id=? AND revision=? AND decision IS NULL AND NOT EXISTS (SELECT 1 FROM run_plan_revisions approved
      WHERE approved.run_id=run_plan_revisions.run_id AND approved.decision='approve')`);
  const insertPiece = db.prepare(`INSERT INTO run_pieces (run_id,piece_id,ordinal,title,scope,acceptance_checks,depends_on,state,updated_at)
    VALUES (?,?,?,?,?,?,?,'pending',?)`);
  const pieceRows = db.prepare<[string], PieceRow>('SELECT * FROM run_pieces WHERE run_id=? ORDER BY ordinal');
  const pieceRow = db.prepare<[string, string], PieceRow>('SELECT * FROM run_pieces WHERE run_id=? AND piece_id=?');
  const writePiece = db.prepare(`UPDATE run_pieces SET state=?,blocker=?,issue_number=?,issue_id=?,issue_url=?,pr_number=?,pr_url=?,
    head_sha=?,head_ref=?,rounds_used=?,open_findings=?,checks=?,checks_passed=?,checks_total=?,checks_wait_started_at=?,
    assigned_at=?,attempts=?,retry_guidance=?,updated_at=? WHERE run_id=? AND piece_id=?`);
  const sessionRows = db.prepare<[string], SessionRow>('SELECT * FROM run_sessions WHERE run_id=? ORDER BY created_at,rowid');
  const hydrationBounds = db.prepare<[], { minimum: number | null; maximum: number | null }>(
    `SELECT min(s.rowid) AS minimum,max(s.rowid) AS maximum FROM run_sessions s
      JOIN runs r ON r.id=s.run_id
      WHERE r.sync_mode='owned' AND s.session_id IS NOT NULL AND s.session_id<>''`);
  const missingCost = `NOT EXISTS (SELECT 1 FROM run_cost_checkpoints c WHERE c.run_id=s.run_id
    AND c.run_session_id=s.id AND c.source_id=s.session_id AND (c.ai_credits IS NOT NULL OR c.premium_requests IS NOT NULL))`;
  const hydrationQuery = (condition: string) => db.prepare<[number, number, number], SessionRow>(`SELECT s.* FROM run_sessions s
    JOIN runs r ON r.id=s.run_id
    WHERE r.sync_mode='owned' AND s.rowid>=? AND s.rowid<? AND s.session_id IS NOT NULL AND s.session_id<>'' AND (${condition})
      AND NOT EXISTS (SELECT 1 FROM run_sessions later WHERE later.run_id=s.run_id AND later.session_id=s.session_id
        AND (later.created_at>s.created_at OR (later.created_at=s.created_at AND later.rowid>s.rowid)))
    ORDER BY s.rowid LIMIT ?`);
  const hydrationMissing = hydrationQuery(missingCost);
  const hydrationActive = hydrationQuery(`NOT (${missingCost}) AND s.active=1`);
  const hydrationRest = hydrationQuery(`NOT (${missingCost}) AND s.active=0`);
  const sessionRow = db.prepare<[string], SessionRow>('SELECT * FROM run_sessions WHERE id=?');
  const activeSessionRow = db.prepare<[string, SessionRole, string | null], SessionRow>(`SELECT * FROM run_sessions
    WHERE run_id=? AND role=? AND piece_id IS ? AND active=1 ORDER BY created_at DESC,rowid DESC LIMIT 1`);
  const insertSession = db.prepare<unknown[], SessionRow>(`INSERT INTO run_sessions (id,run_id,piece_id,role,work_mode,model,
    reasoning_effort,session_id,head_sha,pending_turn_id,model_source,active,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?,?)
    ON CONFLICT DO NOTHING RETURNING *`);
  const writeSession = db.prepare(`UPDATE run_sessions SET model=?,model_source=?,session_id=?,session_url=?,pending_turn_id=?,provider_state=?,
    observed_at=?,read_marker=?,turn_ended_at=?,active=?,usage_source=?,ai_credits=?,premium_requests=?,updated_at=? WHERE id=?`);
  const roundRows = db.prepare<[string, string], RoundRow>('SELECT * FROM run_review_rounds WHERE run_id=? AND piece_id=? ORDER BY attempt');
  const roundRow = db.prepare<[string, string, number], RoundRow>(
    'SELECT * FROM run_review_rounds WHERE run_id=? AND piece_id=? AND attempt=?');
  const insertRound = db.prepare<Pick<RoundRecord, 'runId' | 'pieceId' | 'headSha' | 'reviewerSession'> & { at: number }, RoundRow>(`
    INSERT INTO run_review_rounds (run_id,piece_id,attempt,head_sha,reviewer_session,state,counted,created_at,updated_at)
    SELECT @runId,@pieceId,coalesce(max(attempt),0)+1,@headSha,@reviewerSession,'reviewing',0,@at,@at
      FROM run_review_rounds WHERE run_id=@runId AND piece_id=@pieceId
    RETURNING *`);
  const writeRound = db.prepare(`UPDATE run_review_rounds SET state=?,counted=?,verdict_json=?,comment_id=?,follow_up_ref=?,
    api_review_status=?,api_review_head_sha=?,api_review_provider_ref=?,api_review_requested_at=?,api_review_completed_at=?,
    api_review_reason=?,api_review_finding_count=?,updated_at=?
    WHERE run_id=? AND piece_id=? AND attempt=?`);
  const insertActivity = db.prepare('INSERT INTO run_activity (run_id,piece_id,kind,label,occurred_at) VALUES (?,?,?,?,?)');
  const activityRows = db.prepare<[string, number], ActivityRow>('SELECT * FROM run_activity WHERE run_id=? ORDER BY id DESC LIMIT ?');
  const latestNoteRows = db.prepare<[string, string], ActivityRow>(`SELECT * FROM run_activity WHERE run_id=? AND id IN
    (SELECT max(id) FROM run_activity WHERE run_id=? AND kind='note' AND piece_id IS NOT NULL GROUP BY piece_id)`);
  const defaultsRow = db.prepare<[string], {
    work_mode: WorkMode | null; planner_model: string | null; implementer_model: string | null; reviewer_model: string | null;
    merger_model: string | null;
  }>('SELECT work_mode,planner_model,implementer_model,reviewer_model,merger_model FROM run_defaults WHERE user_id=?');
  const upsertDefaults = db.prepare(`INSERT INTO run_defaults (user_id,work_mode,planner_model,implementer_model,reviewer_model,merger_model,updated_at)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET work_mode=excluded.work_mode,planner_model=excluded.planner_model,
      implementer_model=excluded.implementer_model,reviewer_model=excluded.reviewer_model,merger_model=excluded.merger_model,
      updated_at=excluded.updated_at`);
  const repositoryRuns = db.prepare<[string], RunRow>(`SELECT * FROM runs WHERE repo_id=? AND ${nonterminal} ORDER BY created_at,id`);
  const repositoryPieces = db.prepare<[string], PieceRow>(`SELECT p.* FROM run_pieces p JOIN runs r ON r.id=p.run_id
    WHERE r.repo_id=? AND r.${nonterminal} ORDER BY r.created_at,r.id,p.ordinal`);
  const repositoryPulls = db.prepare<[string], { pull_number: number }>(
    'SELECT pull_number FROM runs WHERE repo_id=? AND pull_number IS NOT NULL ORDER BY pull_number');
  const requestByOperation = db.prepare<[string], { requester_id: string; kind: RequestKind; run_id: string }>(
    'SELECT requester_id,kind,run_id FROM run_requests WHERE operation_id=?');
  const appendClosed = db.prepare(`UPDATE run_pieces SET closed_prs=json_insert(closed_prs,'$[#]',json(?)),updated_at=?
    WHERE run_id=? AND piece_id=? AND NOT EXISTS (SELECT 1 FROM json_each(closed_prs) WHERE json_extract(value,'$.number')=?)`);
  const closedPrRows = db.prepare<[string], { piece_id: string; closed_prs: string }>(
    "SELECT piece_id,closed_prs FROM run_pieces WHERE run_id=? AND closed_prs<>'[]' ORDER BY ordinal");
  const conflictStageRow = db.prepare<[string], ConflictStageRow>('SELECT * FROM run_conflict_stages WHERE run_id=?');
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
  const costCheckpointRows = db.prepare<[string], CostCheckpointRow>(
    'SELECT * FROM run_cost_checkpoints WHERE run_id=? ORDER BY observation_marker,created_at,run_session_id,stage,source,source_id',
  );
  const matchingRunSession = db.prepare<[string, string], { id: string }>(
    'SELECT id FROM run_sessions WHERE id=? AND run_id=?',
  );
  const upsertCostCheckpoint = db.prepare(`INSERT INTO run_cost_checkpoints
    (run_id,stage,run_session_id,source,source_id,ai_credits,premium_requests,source_ai_credits,source_premium_requests,
    observation_marker,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(run_id,stage,run_session_id,source,source_id) DO UPDATE SET
    ai_credits=max(coalesce(excluded.ai_credits,run_cost_checkpoints.ai_credits),coalesce(run_cost_checkpoints.ai_credits,excluded.ai_credits)),
    premium_requests=max(coalesce(excluded.premium_requests,run_cost_checkpoints.premium_requests),
      coalesce(run_cost_checkpoints.premium_requests,excluded.premium_requests)),
    source_ai_credits=max(coalesce(excluded.source_ai_credits,run_cost_checkpoints.source_ai_credits),
      coalesce(run_cost_checkpoints.source_ai_credits,excluded.source_ai_credits)),
    source_premium_requests=max(coalesce(excluded.source_premium_requests,run_cost_checkpoints.source_premium_requests),
      coalesce(run_cost_checkpoints.source_premium_requests,excluded.source_premium_requests)),
    observation_marker=excluded.observation_marker,
    updated_at=excluded.updated_at
    WHERE excluded.observation_marker>run_cost_checkpoints.observation_marker`);
  const fillCostCheckpoint = db.prepare(`UPDATE run_cost_checkpoints SET
    ai_credits=coalesce(ai_credits,?),premium_requests=coalesce(premium_requests,?),updated_at=?
    WHERE run_id=? AND stage=? AND run_session_id=? AND source=? AND source_id=? AND observation_marker=?`);
  const workspaceRow = db.prepare<[string], WorkspaceRow>('SELECT * FROM run_workspaces WHERE run_id=?');
  const upsertWorkspaceStmt = db.prepare(`INSERT INTO run_workspaces
    (run_id,branch_name,workspace_path,base_sha,head_sha,pushed_sha,state,retain_until,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(run_id) DO UPDATE SET
      branch_name=excluded.branch_name,workspace_path=excluded.workspace_path,
      base_sha=excluded.base_sha,head_sha=excluded.head_sha,pushed_sha=excluded.pushed_sha,
      state=excluded.state,retain_until=excluded.retain_until,updated_at=excluded.updated_at`);
  const writeWorkspace = db.prepare(`UPDATE run_workspaces SET
    base_sha=?,head_sha=?,pushed_sha=?,state=?,retain_until=?,updated_at=? WHERE run_id=?`);
  const expiredWorkspaceRows = db.prepare<[number], WorkspaceRow>(
    "SELECT * FROM run_workspaces WHERE state='retained' AND retain_until IS NOT NULL AND retain_until<=? ORDER BY retain_until ASC,created_at ASC,run_id ASC",
  );
  const provisioningWorkspaceRows = db.prepare<[], WorkspaceRow>(
    "SELECT * FROM run_workspaces WHERE state='provisioning' ORDER BY created_at ASC,run_id ASC",
  );
  const insertLocalTurn = db.prepare<unknown[], LocalTurnRow>(`INSERT INTO run_local_turns
    (session_row_id,run_id,pass_kind,base_sha,status,prompt_summary,status_history_json,
     agent_package,agent_name,agent_skills_json,agent_scripts_json,created_at,updated_at)
    VALUES (?,?,?,?,'queued',?,?,?,?,?,?,?,?) RETURNING *`);
  const localTurnRow = db.prepare<[string], LocalTurnRow>('SELECT * FROM run_local_turns WHERE session_row_id=?');
  const localTurnsByRunRows = db.prepare<[string], LocalTurnRow>(
    'SELECT * FROM run_local_turns WHERE run_id=? ORDER BY created_at ASC,rowid ASC',
  );
  const activeLocalTurnRows = db.prepare<[], LocalTurnRow>(
    "SELECT * FROM run_local_turns WHERE status IN ('queued','running') ORDER BY created_at ASC,rowid ASC",
  );
  const activeLocalTurnRowsByRun = db.prepare<[string], LocalTurnRow>(
    "SELECT * FROM run_local_turns WHERE run_id=? AND status IN ('queued','running') ORDER BY created_at ASC,rowid ASC",
  );
  const writeLocalTurn = db.prepare(`UPDATE run_local_turns SET
    result_sha=?,status=?,error_code=?,error_note=?,failure_category=?,error_detail=?,exit_code=?,exit_signal=?,
    retry_count=?,tool_call_count=?,failed_tool_count=?,prompt_summary=?,last_output_excerpt=?,status_history_json=?,
    agent_package=?,agent_name=?,agent_skills_json=?,agent_scripts_json=?,
    started_at=?,ended_at=?,heartbeat_at=?,updated_at=?
    WHERE session_row_id=?`);
  const insertLocalSessionEvent = db.prepare<[string, string, LocalSessionEventKind, string, number], LocalSessionEventRow>(
    `INSERT INTO run_local_session_events (run_id,session_row_id,kind,payload_json,occurred_at)
      VALUES (?,?,?,?,?) RETURNING *`,
  );
  const countLocalSessionEventsRow = db.prepare<[string], { total: number }>(
    'SELECT COUNT(*) AS total FROM run_local_session_events WHERE session_row_id=?',
  );
  const countRunFindingsRow = db.prepare<[string, string], { total: number }>(
    `SELECT (
      (SELECT COUNT(*) FROM run_local_session_events WHERE run_id=? AND kind='status' AND json_extract(payload_json, '$.toolName')='report_finding')
      + (SELECT COUNT(*) FROM run_activity_events WHERE run_id=? AND sdk_type='supervisor.status' AND json_extract(payload_json, '$.toolName')='report_finding')
    ) AS total`,
  );
  const localSessionEventsByRun = db.prepare<[string, number, number], LocalSessionEventRow>(
    'SELECT * FROM run_local_session_events WHERE run_id=? AND seq>? ORDER BY seq ASC LIMIT ?',
  );
  const localSessionEventsBySession = db.prepare<[string, string, number, number], LocalSessionEventRow>(
    'SELECT * FROM run_local_session_events WHERE run_id=? AND session_row_id=? AND seq>? ORDER BY seq ASC LIMIT ?',
  );
  const localSessionEventsTailByRun = db.prepare<[string, number, number], LocalSessionEventRow>(
    'SELECT * FROM run_local_session_events WHERE run_id=? AND seq<? ORDER BY seq DESC LIMIT ?',
  );
  const localSessionEventsTailBySession = db.prepare<[string, string, number, number], LocalSessionEventRow>(
    'SELECT * FROM run_local_session_events WHERE run_id=? AND session_row_id=? AND seq<? ORDER BY seq DESC LIMIT ?',
  );
  const purgeExpiredLocalSessionEventsStmt = db.prepare<[number]>(
    "DELETE FROM run_local_session_events WHERE run_id IN (SELECT id FROM runs WHERE state IN ('completed', 'rejected', 'stopped', 'failed') AND updated_at<=?)",
  );
  const insertActivityEvent = db.prepare<unknown[], ActivityEventRow>(`
    INSERT INTO run_activity_events (
      run_id, piece_id, session_row_id, runtime_source, event_id, source_version,
      parent_event_id, sdk_type, category, level, status, title, payload_json, occurred_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT (run_id, source_version) WHERE source_version IS NOT NULL DO NOTHING
    RETURNING *
  `);
  const countMatchingActivityStmt = db.prepare<[string, number, ActivityKind, string | null, string], { total: number }>(`
    SELECT COUNT(*) AS total FROM run_activity
    WHERE run_id=? AND occurred_at=? AND kind=? AND piece_id IS ? AND label=?
  `);
  const countActivityEventsByEventIdStmt = db.prepare<[string, string], { total: number }>(
    'SELECT COUNT(*) AS total FROM run_activity_events WHERE run_id=? AND event_id=?',
  );
  const countActivityEventsBySdkTypeStmt = db.prepare<[string, string], { total: number }>(
    'SELECT COUNT(*) AS total FROM run_activity_events WHERE run_id=? AND sdk_type=?',
  );
  const localSdkCoverageWatermarkStmt = db.prepare<[string, string], { max_at: number | null }>(`
    SELECT MAX(max_at) AS max_at FROM (
      SELECT MAX(occurred_at) AS max_at
      FROM run_activity_events
      WHERE run_id = ? AND runtime_source IN ('factory_managed', 'byoc')
      UNION ALL
      SELECT MAX(updated_at) AS max_at
      FROM run_local_turns
      WHERE run_id = ?
    )
  `);
  const countActivityEventsBySessionEventStmt = db.prepare<[string, string, string], { total: number }>(
    'SELECT COUNT(*) AS total FROM run_activity_events WHERE run_id=? AND session_row_id=? AND event_id=?',
  );
  const markActivityFinalizedStmt = db.prepare<[number, string]>(
    'UPDATE runs SET activity_finalized_at=? WHERE id=? AND activity_finalized_at IS NULL',
  );
  const pendingActivityFinalizationRows = db.prepare<[number], RunRow>(`
    SELECT * FROM runs
    WHERE activity_finalized_at IS NULL
      AND state IN ('completed', 'rejected', 'stopped', 'failed')
    ORDER BY updated_at ASC, id ASC
    LIMIT ?
  `);
  const pruneOldActivityEventsStmt = db.prepare<[number]>(`
    DELETE FROM run_activity_events
    WHERE level >= 4
      AND run_id IN (
        SELECT id FROM runs
        WHERE state IN ('completed', 'rejected', 'stopped', 'failed')
          AND updated_at <= ?
      )
  `);
  const pruneOldActivityEventsTxn = db.transaction((olderThanMs: number): number => (
    pruneOldActivityEventsStmt.run(olderThanMs).changes
    + purgeExpiredLocalSessionEventsStmt.run(olderThanMs).changes
  ));

  let activityBus: RunStoreActivityBus | null = null;
  let txDepth = 0;
  let pendingAfterCommit: Array<() => void> = [];

  function afterCommit(fn: () => void): void {
    if (txDepth > 0) {
      pendingAfterCommit.push(fn);
    } else {
      fn();
    }
  }

  function runInTx<Args extends unknown[], R>(work: (...args: Args) => R): (...args: Args) => R {
    const txn = db.transaction(work);
    return (...args: Args): R => {
      txDepth += 1;
      let committed = false;
      try {
        const result = txn.immediate(...args);
        committed = true;
        return result;
      } finally {
        txDepth -= 1;
        if (txDepth === 0) {
          const callbacks = pendingAfterCommit;
          pendingAfterCommit = [];
          if (committed) {
            for (const callback of callbacks) {
              callback();
            }
          }
        }
      }
    };
  }

  function persistProjectedActivity(input: ActivityEventInput): ActivityEventRecord | null {
    const at = input.occurredAt ?? now();
    const row = insertActivityEvent.get(
      input.runId,
      input.pieceId ?? null,
      input.sessionRowId ?? null,
      input.runtimeSource,
      input.eventId,
      input.sourceVersion ?? null,
      input.parentEventId ?? null,
      input.sdkType,
      input.category,
      input.level,
      input.status,
      clip(input.title, 300),
      JSON.stringify(fitActivityPayload(input.payload, MAX_ACTIVITY_PAYLOAD_JSON_CHARS)),
      at,
    );
    if (!row) return null;
    const record = toActivityEvent(row);
    afterCommit(() => activityBus?.publish(record));
    return record;
  }

  function load(runId: string): RunRecord | undefined {
    const row = runById.get(runId);
    return row && toRun(row);
  }
  function insertActivityRow(runId: string, kind: ActivityKind, label: string, pieceId: string | null = null): void {
    const clipped = clip(label, 200);
    const at = now();
    const shouldProject = kind === 'state' || kind === 'effect' || kind === 'note';
    const occurrence = shouldProject
      ? countMatchingActivityStmt.get(runId, at, kind, pieceId, clipped)!.total
      : 0;
    insertActivity.run(runId, pieceId, kind, clipped, at);
    if (shouldProject) {
      persistProjectedActivity(
        buildLifecycleActivityEvent(runId, { occurredAt: at, kind, pieceId, label: clipped }, occurrence),
      );
    }
  }
  const addActivity = runInTx((runId: string, kind: ActivityKind, label: string, pieceId: string | null = null): void => {
    insertActivityRow(runId, kind, label, pieceId);
    touchOwnedSnapshotVersion.run(runId);
  });
  function move(current: RunRecord, to: RunState, patch: RunPatch) {
    const next = { ...current, ...patch };
    const resumeState = !blocked.includes(to) ? null : blocked.includes(current.state) ? current.resumeState : current.state;
    writeRun.run(to, resumeState, next.attentionCode, next.attentionNote, next.pendingFeedback, Number(next.planCorrectionUsed),
      now(), current.id);
    if (to !== current.state) insertActivityRow(current.id, 'state', stateLabel(to));
  }

  const transition = runInTx((runId: string, from: readonly RunState[], to: RunState, patch: RunPatch = {}) => {
    const current = load(runId);
    if (!current || !from.includes(current.state)) return false;
    move(current, to, patch);
    return true;
  });
  const block = runInTx((runId: string, to: 'needs_attention' | 'needs_auth' | 'needs_recovery', code: string,
    note: string | null = null) => {
    const current = load(runId);
    if (current && !terminal.includes(current.state)) move(current, to, { attentionCode: code, attentionNote: note });
  });
  const resume = runInTx((runId: string): RunState | undefined => {
    const current = load(runId);
    if (!current?.resumeState) return undefined;
    const to = current.resumeState;
    move(current, to, { attentionCode: null, attentionNote: null });
    return to;
  });
  const appendRevision = db.transaction((runId: string, plan: Plan, read?: { headSha: string; outsideFiles: number }) => {
    const revision = (lastRevision.get(runId)?.last ?? 0) + 1;
    if (revision > runLimits.maxPlanRevisions) throw new ApiFailure('PLAN_DECISION_CLOSED');
    const at = now();
    insertRevision.run(runId, revision, JSON.stringify(plan), read?.headSha ?? null, read?.outsideFiles ?? null, at);
    clearPlanning.run(at, runId);
    return revision;
  });
  const decideRevisionTxn = db.transaction((runId: string, revision: number, decision: 'approve' | 'request_changes' | 'reject',
    feedback: string | null): void => {
    if (decide.run(decision, feedback, now(), runId, revision).changes === 0) throw new ApiFailure('PLAN_DECISION_CLOSED');
    touchOwnedSnapshotVersion.run(runId);
  });
  const createPieces = db.transaction((runId: string, plan: Plan) => {
    const at = now();
    plan.pieces.forEach((piece, index) => insertPiece.run(runId, piece.id, index + 1, piece.title, piece.scope,
      JSON.stringify(piece.acceptanceChecks), JSON.stringify(piece.dependsOn), at));
    if (plan.pieces.length > 0) touchOwnedSnapshotVersion.run(runId);
  });
  const updatePiece = runInTx((runId: string, pieceId: string, patch: PiecePatch, expected?: readonly PieceState[]) => {
    const row = pieceRow.get(runId, pieceId);
    if (!row || (expected && !expected.includes(row.state))) return false;
    const prev = toPiece(row);
    const next = { ...prev, ...patch };
    const at = now();
    writePiece.run(next.state, next.blocker, next.issueNumber, next.issueId, next.issueUrl, next.prNumber, next.prUrl, next.headSha,
      next.headRef, next.roundsUsed, next.openFindings, next.checks, next.checksPassed, next.checksTotal, next.checksWaitStartedAt,
      next.assignedAt, next.attempts, next.retryGuidance, at, runId, pieceId);
    const changed = next.state !== prev.state || next.blocker !== prev.blocker || next.issueNumber !== prev.issueNumber
      || next.issueId !== prev.issueId || next.issueUrl !== prev.issueUrl || next.prNumber !== prev.prNumber
      || next.prUrl !== prev.prUrl || next.headSha !== prev.headSha || next.headRef !== prev.headRef
      || next.roundsUsed !== prev.roundsUsed || next.openFindings !== prev.openFindings || next.checks !== prev.checks
      || next.checksPassed !== prev.checksPassed || next.checksTotal !== prev.checksTotal
      || next.checksWaitStartedAt !== prev.checksWaitStartedAt || next.assignedAt !== prev.assignedAt
      || next.attempts !== prev.attempts || next.retryGuidance !== prev.retryGuidance;
    if (changed) touchOwnedSnapshotVersion.run(runId);
    const checksChanged =
      next.checks !== null &&
      (next.checks !== prev.checks ||
        next.checksPassed !== prev.checksPassed ||
        next.checksTotal !== prev.checksTotal ||
        next.headSha !== prev.headSha);
    if (checksChanged) {
      const run = load(runId);
      if (run && run.syncMode === 'owned') {
        const eventId = `engine:checks:${pieceId}:${next.headSha ?? 'none'}`.slice(0, 256);
        const transitionOrdinal = countActivityEventsByEventIdStmt.get(runId, eventId)!.total + 1;
        const sourceVersion =
          `${eventId}:t${transitionOrdinal}:${next.checks}:${next.checksPassed ?? 'null'}:${next.checksTotal ?? 'null'}`.slice(
            0,
            256,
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
  });
  const addSessionTxn = db.transaction((session: NewSession): SessionRecord => {
    const at = now();
    const row = insertSession.get(randomUUID(), session.runId, session.pieceId, session.role, session.workMode, session.model,
      session.reasoningEffort, session.sessionId, session.headSha, session.pendingTurnId, session.modelSource ?? null, at, at);
    if (!row) throw new ApiFailure('PIECE_BUSY');
    touchOwnedSnapshotVersion.run(session.runId);
    return toSession(row);
  });
  const updateSession = db.transaction((id: string, patch: SessionPatch) => {
    const row = sessionRow.get(id);
    if (!row) return;
    const prev = toSession(row);
    const next = { ...prev, ...patch };
    const usage = next.usage ?? { aiCredits: null, premiumRequests: null };
    writeSession.run(next.model, next.modelSource ?? null, next.sessionId, next.sessionUrl, next.pendingTurnId, next.providerState, next.observedAt, next.readMarker,
      next.turnEndedAt, Number(next.active), next.usageSource, usage.aiCredits, usage.premiumRequests, now(), id);
    const prevUsage = prev.usage ?? { aiCredits: null, premiumRequests: null };
    const changed = next.model !== prev.model || (next.modelSource ?? null) !== (prev.modelSource ?? null)
      || next.sessionId !== prev.sessionId || next.sessionUrl !== prev.sessionUrl
      || next.pendingTurnId !== prev.pendingTurnId || next.providerState !== prev.providerState
      || next.readMarker !== prev.readMarker || next.turnEndedAt !== prev.turnEndedAt
      || next.active !== prev.active || next.usageSource !== prev.usageSource
      || usage.aiCredits !== prevUsage.aiCredits || usage.premiumRequests !== prevUsage.premiumRequests;
    if (changed) touchOwnedSnapshotVersion.run(row.run_id);
  });
  const addRoundTxn = db.transaction((round: Pick<RoundRecord, 'runId' | 'pieceId' | 'headSha' | 'reviewerSession'>): RoundRecord => {
    const { runId, pieceId, headSha, reviewerSession } = round;
    const inserted = insertRound.get({ runId, pieceId, headSha, reviewerSession, at: now() }) as RoundRow;
    touchOwnedSnapshotVersion.run(runId);
    return toRound(inserted);
  });
  const updateRound = runInTx((runId: string, pieceId: string, attempt: number, patch: RoundPatch) => {
    const row = roundRow.get(runId, pieceId, attempt);
    if (!row) return;
    const prev = toRound(row);
    const next = { ...prev, ...patch };
    const nextVerdictJson = next.verdict === null ? null : JSON.stringify(next.verdict);
    const at = now();
    writeRound.run(next.state, Number(next.counted), nextVerdictJson, next.commentId,
      next.followUpRef, next.apiReviewStatus, next.apiReviewHeadSha, next.apiReviewProviderRef, next.apiReviewRequestedAt,
      next.apiReviewCompletedAt, next.apiReviewReason, next.apiReviewFindingCount, at, runId, pieceId, attempt);
    const changed = next.state !== prev.state || next.counted !== prev.counted || nextVerdictJson !== row.verdict_json
      || next.commentId !== prev.commentId || next.followUpRef !== prev.followUpRef
      || next.apiReviewStatus !== prev.apiReviewStatus || next.apiReviewHeadSha !== prev.apiReviewHeadSha
      || next.apiReviewProviderRef !== prev.apiReviewProviderRef || next.apiReviewRequestedAt !== prev.apiReviewRequestedAt
      || next.apiReviewCompletedAt !== prev.apiReviewCompletedAt || next.apiReviewReason !== prev.apiReviewReason
      || next.apiReviewFindingCount !== prev.apiReviewFindingCount;
    if (changed) touchOwnedSnapshotVersion.run(runId);
    if (next.verdict !== null && nextVerdictJson !== row.verdict_json) {
      const run = load(runId);
      if (run && run.syncMode === 'owned') {
        const eventId = `engine:review:${pieceId}:${attempt}`.slice(0, 256);
        const transitionOrdinal = countActivityEventsByEventIdStmt.get(runId, eventId)!.total + 1;
        const sourceVersion = `${eventId}:t${transitionOrdinal}:${next.verdict.verdict}`.slice(0, 256);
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
  });
  const startConflictStageTxn = db.transaction((runId: string, expectedHeadSha: string): ConflictStageRecord => {
    const at = now();
    const run = load(runId) as RunRecord;
    const inserted = insertConflictStage.run(runId, 'running', 0, run.conflictLimits.maxAttempts, null, expectedHeadSha, null, null,
      at, at + run.conflictLimits.timeoutMs, null, 0, at);
    if (inserted.changes === 1) touchOwnedSnapshotVersion.run(runId);
    return toConflictStage(conflictStageRow.get(runId) as ConflictStageRow);
  });
  const updateConflictStage = db.transaction((runId: string, patch: Partial<Omit<ConflictStageRecord, 'runId' | 'updatedAt'>>) => {
    const row = conflictStageRow.get(runId);
    if (!row) return;
    const prev = toConflictStage(row);
    const next = { ...prev, ...patch };
    writeConflictStage.run(next.outcome, next.attempts, next.maxAttempts, next.expectedBaseSha, next.expectedHeadSha,
      next.testMergeBaseSha, next.testMergeSha, next.startedAt, next.deadlineAt, next.problemCode,
      Number(next.manualRecheck), now(), runId);
    const changed = next.outcome !== prev.outcome || next.attempts !== prev.attempts || next.maxAttempts !== prev.maxAttempts
      || next.expectedBaseSha !== prev.expectedBaseSha || next.expectedHeadSha !== prev.expectedHeadSha
      || next.testMergeBaseSha !== prev.testMergeBaseSha || next.testMergeSha !== prev.testMergeSha
      || next.startedAt !== prev.startedAt || next.deadlineAt !== prev.deadlineAt
      || next.problemCode !== prev.problemCode || next.manualRecheck !== prev.manualRecheck;
    if (changed) touchOwnedSnapshotVersion.run(runId);
  });
  const resetConflictStage = db.transaction((runId: string, expectedHeadSha: string, manualRecheck = true) => {
    const row = conflictStageRow.get(runId);
    if (!row) {
      const run = load(runId) as RunRecord;
      insertConflictStage.run(runId, 'running', 0, run.conflictLimits.maxAttempts, null, expectedHeadSha, null, null,
        now(), now() + run.conflictLimits.timeoutMs, null, Number(manualRecheck), now());
      touchOwnedSnapshotVersion.run(runId);
      return;
    }
    const at = now();
    writeConflictStage.run('running', row.attempts, row.max_attempts, null, expectedHeadSha, null, null, at,
      at + (row.deadline_at - row.started_at), null, Number(manualRecheck), at, runId);
    touchOwnedSnapshotVersion.run(runId);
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
    touchOwnedSnapshotVersion.run(input.runId);
    return toConflictAttempt(conflictAttemptRow.get(input.runId, attempt) as ConflictAttemptRow);
  });
  const updateConflictAttempt = db.transaction((runId: string, attempt: number, patch: ConflictAttemptPatch): void => {
    const row = conflictAttemptRow.get(runId, attempt);
    if (!row) return;
    const prev = toConflictAttempt(row);
    const next = { ...prev, ...patch };
    writeConflictAttempt.run(next.observedModel, next.expectedBaseSha, next.expectedHeadSha, next.state, next.outcome,
      next.problemCode, next.problemNote, now(), runId, attempt);
    const changed = next.observedModel !== prev.observedModel || next.expectedBaseSha !== prev.expectedBaseSha
      || next.expectedHeadSha !== prev.expectedHeadSha || next.state !== prev.state || next.outcome !== prev.outcome
      || next.problemCode !== prev.problemCode || next.problemNote !== prev.problemNote;
    if (changed) touchOwnedSnapshotVersion.run(runId);
  });
  const upsertCostCheckpointTxn = db.transaction((checkpoint: NewRunCostCheckpoint): boolean => {
    const marker = checkpoint.observationMarker;
    if (!Number.isSafeInteger(marker) || marker < 0) throw new TypeError('INVALID_COST_OBSERVATION_MARKER');
    for (const value of [
      checkpoint.usage.aiCredits, checkpoint.usage.premiumRequests,
      checkpoint.sourceCoverage?.aiCredits, checkpoint.sourceCoverage?.premiumRequests,
    ]) {
      if (value !== null && value !== undefined && (!Number.isFinite(value) || value < 0)) {
        throw new TypeError('INVALID_COST_USAGE');
      }
    }
    if (!matchingRunSession.get(checkpoint.runSessionId, checkpoint.runId)) {
      throw new TypeError('COST_CHECKPOINT_SESSION_MISMATCH');
    }
    const at = now();
    const coverage = checkpoint.sourceCoverage;
    const updated = upsertCostCheckpoint.run(
      checkpoint.runId, checkpoint.stage, checkpoint.runSessionId, checkpoint.source, checkpoint.sourceId,
      checkpoint.usage.aiCredits, checkpoint.usage.premiumRequests, coverage?.aiCredits ?? null,
      coverage?.premiumRequests ?? null, marker, at, at,
    ).changes === 1;
    if (updated) touchOwnedSnapshotVersion.run(checkpoint.runId);
    return updated;
  });
  const fillMissingCostCheckpointTxn = db.transaction((checkpoint: RunCostCheckpoint, usage: RunCostCheckpoint['usage']): boolean => {
    for (const value of [usage.aiCredits, usage.premiumRequests]) {
      if (value !== null && (!Number.isFinite(value) || value < 0)) throw new TypeError('INVALID_COST_USAGE');
    }
    const updated = fillCostCheckpoint.run(usage.aiCredits, usage.premiumRequests, now(), checkpoint.runId, checkpoint.stage,
      checkpoint.runSessionId, checkpoint.source, checkpoint.sourceId, checkpoint.observationMarker).changes === 1;
    if (updated) touchOwnedSnapshotVersion.run(checkpoint.runId);
    return updated;
  });
  const appendClosedPrTxn = db.transaction((runId: string, pieceId: string, pr: ClosedPr): void => {
    if (appendClosed.run(JSON.stringify({ number: pr.number, url: pr.url }), now(), runId, pieceId, pr.number).changes > 0) {
      touchOwnedSnapshotVersion.run(runId);
    }
  });

  function writeHydratedBundle(bundle: HydratedRunBundle, existing: boolean): void {
    const { run } = bundle;
    const params = {
      id: run.id,
      requesterId: run.requesterId,
      connectionId: run.connectionId,
      repoId: run.repoId,
      identityId: run.identityId,
      connectionGeneration: run.connectionGeneration,
      copilotAccountId: run.copilotAccountId,
      repoOwner: run.repoOwner,
      repoName: run.repoName,
      providerRepoId: run.providerRepoId,
      defaultBranch: run.defaultBranch,
      requesterLogin: run.requesterLogin,
      requesterGithubId: run.requesterGithubId,
      workItemKey: run.workItemKey,
      parentIssueNumber: run.parentIssueNumber,
      title: run.title,
      issueUrl: run.issueUrl,
      workMode: run.workMode,
      customInstructions: run.customInstructions,
      plannerModel: run.planner.model,
      plannerEffort: run.planner.reasoningEffort,
      implementerModel: run.implementer.model,
      implementerEffort: run.implementer.reasoningEffort,
      reviewerModel: run.reviewer.model,
      reviewerEffort: run.reviewer.reasoningEffort,
      reviewerSameFamily: Number(run.reviewer.sameFamily),
      mergerModel: run.merger.model,
      mergerEffort: run.merger.reasoningEffort,
      conflictMaxAttempts: run.conflictLimits.maxAttempts,
      conflictStageMs: run.conflictLimits.timeoutMs,
      state: run.state,
      resumeState: run.resumeState,
      attentionCode: run.attentionCode,
      attentionNote: run.attentionNote,
      pendingFeedback: run.pendingFeedback,
      planCorrectionUsed: Number(run.planCorrectionUsed),
      pullNumber: run.pull?.number ?? null,
      pullUrl: run.pull?.url ?? null,
      pullHeadSha: run.pull?.headSha ?? null,
      pullDraft: run.pull?.draft === undefined ? null : Number(run.pull.draft),
      nextPollAt: run.nextPollAt,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      ownerDeviceId: run.ownerDeviceId,
      ownerDeviceName: run.ownerDeviceName,
      runnerId: run.runnerId ?? null,
      ownershipEpoch: run.ownershipEpoch,
      snapshotVersion: run.snapshotVersion,
      remoteBlobSha: run.remoteBlobSha,
    };
    if (existing) {
      updateHydratedRun.run(params);
      clearRunActivity.run(run.id);
      clearRunEffects.run(run.id);
      clearRunConflictAttempts.run(run.id);
      clearRunConflictStages.run(run.id);
      clearRunCostCheckpoints.run(run.id);
      clearRunReviewRounds.run(run.id);
      clearRunSessions.run(run.id);
      clearRunPieces.run(run.id);
      clearRunRevisions.run(run.id);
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
      const clipped = clip(item.label, 200);
      insertActivity.run(run.id, item.pieceId, item.kind, clipped, item.occurredAt);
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
    if (terminal.includes(run.state)) {
      const marked = markActivityFinalizedStmt.run(run.updatedAt, run.id).changes === 1;
      if (marked) {
        afterCommit(() => activityBus?.notifyFinalized(run.id, run.state));
      }
    }
  }

  function applyHydratedRun(input: HydratedRunBundle): HydrateRunResult {
    const local = load(input.run.id);
    if (!local) {
      writeHydratedBundle(input, false);
      return 'inserted';
    }
    if (
      local.repoId !== input.run.repoId
      || local.requesterId !== input.run.requesterId
      || local.providerRepoId !== input.run.providerRepoId
    ) {
      return 'invalid';
    }
    if (local.syncMode === 'owned') {
      if (input.run.ownershipEpoch > local.ownershipEpoch) {
        writeHydratedBundle(input, true);
        insertActivityRow(input.run.id, 'note', `Run taken over by ${input.run.ownerDeviceName ?? 'another device'}`);
        return 'stepped_down';
      }
      return 'ignored';
    }
    const isNewer = input.run.ownershipEpoch > local.ownershipEpoch ||
      (input.run.ownershipEpoch === local.ownershipEpoch && input.run.snapshotVersion > local.snapshotVersion);
    if (!isNewer) return 'ignored';
    writeHydratedBundle(input, true);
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
    const at = now();
    if (patch.reconciled) {
      if (current.syncMode !== 'mirrored' || current.ownershipEpoch !== patch.ownershipEpoch) {
        throw new ApiFailure('RUN_STATE_CHANGED');
      }
      try {
        const updated = claimTakeoverReconciledStmt.run(
          patch.ownerDeviceId, patch.ownerDeviceName, patch.ownershipEpoch, patch.snapshotVersion,
          patch.snapshotVersion,
          patch.copilotAccountId, patch.connectionGeneration, patch.remoteBlobSha,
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
    } else if (patch.factoryManagedTransfer) {
      nextState = 'needs_attention';
      nextAttentionCode = 'LOCAL_SESSION_TRANSFERRED';
      nextAttentionNote = null;
      nextResumeState = resumableStates.includes(current.state) ? current.state : current.resumeState;
    }

    const nextCustomInstructions = patch.clearGuidance ? null : current.customInstructions;
    const nextPendingFeedback = patch.clearGuidance ? null : current.pendingFeedback;

    try {
      const updated = claimTakeoverRunStmt.run(
        patch.ownerDeviceId, patch.ownerDeviceName, patch.ownershipEpoch, patch.snapshotVersion,
        patch.snapshotVersion,
        patch.copilotAccountId, patch.connectionGeneration, patch.remoteBlobSha,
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

    if (patch.factoryManagedTransfer) {
      const remaining = sessionRows.all(runId);
      const remainingActiveImplementer = new Set(
        remaining.filter((s) => s.active === 1 && s.role === 'implementer' && s.piece_id !== null).map((s) => s.piece_id as string),
      );
      const remainingActiveReviewer = new Set(
        remaining.filter((s) => s.active === 1 && s.role === 'reviewer' && s.piece_id !== null).map((s) => s.piece_id as string),
      );
      for (const piece of pieceRows.all(runId)) {
        if (piece.blocker !== null && piece.blocker !== 'agent_waiting') continue;
        let nextBlocker: PieceRecord['blocker'] = null;
        if (piece.state === 'in_review' && (deactivatedReviewerPieces.has(piece.piece_id) || !remainingActiveReviewer.has(piece.piece_id))) {
          nextBlocker = 'reviewer_failed';
        } else if (
          (piece.state === 'implementing' || piece.state === 'revising')
          && (deactivatedImplementerPieces.has(piece.piece_id) || !remainingActiveImplementer.has(piece.piece_id))
        ) {
          nextBlocker = 'implementer_failed';
        } else if (deactivatedImplementerPieces.has(piece.piece_id)) {
          nextBlocker = 'implementer_failed';
        } else if (deactivatedReviewerPieces.has(piece.piece_id)) {
          nextBlocker = 'reviewer_failed';
        }
        if (nextBlocker !== null) {
          setPieceBlockerStmt.run(nextBlocker, at, runId, piece.piece_id);
        }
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
  const upsertWorkspace = db.transaction((input: NewWorkspace): WorkspaceRecord => {
    const at = now();
    const existing = workspaceRow.get(input.runId);
    const baseSha = input.baseSha !== undefined ? input.baseSha : (existing?.base_sha ?? null);
    const headSha = input.headSha !== undefined ? input.headSha : (existing?.head_sha ?? null);
    const pushedSha = input.pushedSha !== undefined ? input.pushedSha : (existing?.pushed_sha ?? null);
    const retainUntil = input.retainUntil !== undefined ? input.retainUntil : (existing?.retain_until ?? null);
    upsertWorkspaceStmt.run(
      input.runId, input.branchName, input.workspacePath, baseSha, headSha, pushedSha,
      input.state, retainUntil, at, at,
    );
    return toWorkspace(workspaceRow.get(input.runId) as WorkspaceRow);
  });
  const updateWorkspace = db.transaction((runId: string, patch: WorkspacePatch): void => {
    const row = workspaceRow.get(runId);
    if (!row) return;
    const next = { ...toWorkspace(row), ...patch };
    writeWorkspace.run(next.baseSha, next.headSha, next.pushedSha, next.state, next.retainUntil, now(), runId);
  });
  const updateLocalTurn = db.transaction((sessionRowId: string, patch: LocalTurnPatch): void => {
    const row = localTurnRow.get(sessionRowId);
    if (!row) return;
    const next = { ...toLocalTurn(row), ...patch };
    const clippedHistory = next.statusHistory.slice(-32);
    writeLocalTurn.run(
      next.resultSha, next.status, next.errorCode,
      next.errorNote === null ? null : clip(next.errorNote, 2000),
      next.failureCategory,
      next.errorDetail === null ? null : clip(next.errorDetail, 2000),
      next.exitCode,
      next.exitSignal === null ? null : clip(next.exitSignal, 32),
      next.retryCount, next.toolCallCount, next.failedToolCount,
      next.promptSummary === null ? null : clip(next.promptSummary, 500),
      next.lastOutputExcerpt === null ? null : clip(next.lastOutputExcerpt, 1000),
      JSON.stringify(clippedHistory),
      clipAgentLabel(next.agentPackage),
      clipAgentLabel(next.agentName),
      serializeAgentList(next.agentSkills),
      serializeAgentList(next.agentScripts, true),
      next.startedAt, next.endedAt, next.heartbeatAt, now(), sessionRowId,
    );
  });

  const setPullTxn = runInTx((runId: string, pull: PullRef): void => {
    const prev = load(runId);
    const draft = pull.draft === undefined ? null : Number(pull.draft);
    const at = now();
    writePull.run(pull.number, pull.url, pull.headSha, draft, at, pull.number, pull.url, pull.headSha, draft, runId);
    if (prev && prev.syncMode === 'owned' && prev.pull?.headSha !== pull.headSha) {
      const transitionOrdinal = countActivityEventsBySdkTypeStmt.get(runId, 'engine.pull_head_changed')!.total + 1;
      const pullKey = `engine:pull:${pull.number}:${pull.headSha}:t${transitionOrdinal}`.slice(0, 256);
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

  return {
    atomic<T>(work: () => T): T { return runInTx(work)(); },
    afterCommit,
    setActivityBus(bus: RunStoreActivityBus | null): void {
      activityBus = bus;
    },
    countActivityEventsByEventId(runId: string, eventId: string): number {
      return countActivityEventsByEventIdStmt.get(runId, eventId)!.total;
    },
    countActivityEventsBySessionEvent(runId: string, sessionRowId: string, eventId: string): number {
      return countActivityEventsBySessionEventStmt.get(runId, sessionRowId, eventId)!.total;
    },
    receipt(requesterId: string, requestId: string, kind: RequestKind, fingerprint: string): Receipt | undefined {
      const row = requestRow.get(requesterId, requestId);
      if (!row) return undefined;
      if (row.kind !== kind || row.fingerprint !== fingerprint) throw new ApiFailure('REQUEST_ID_REUSED');
      return { runId: row.run_id, operationId: row.operation_id };
    },
    recordRequest(requesterId: string, requestId: string, kind: RequestKind, fingerprint: string, runId: string): Receipt {
      const operationId = randomUUID();
      if (insertRequest.run(requesterId, requestId, kind, fingerprint, runId, operationId, now()).changes === 0) {
        throw new ApiFailure('REQUEST_ID_REUSED');
      }
      return { runId, operationId };
    },
    createRun(run: NewRun): string {
      const id = randomUUID();
      const { planner, implementer, reviewer, merger } = run;
      const inserted = insertRun.run({
        ...run, id, runnerId: run.runnerId ?? null, customInstructions: run.customInstructions ?? null,
        ownerDeviceId: run.ownerDeviceId ?? null, ownerDeviceName: run.ownerDeviceName ?? null,
        plannerModel: planner.model, plannerEffort: planner.reasoningEffort, implementerModel: implementer.model,
        implementerEffort: implementer.reasoningEffort, reviewerModel: reviewer.model, reviewerEffort: reviewer.reasoningEffort,
        reviewerSameFamily: Number(reviewer.sameFamily), mergerModel: merger.model, mergerEffort: merger.reasoningEffort,
        conflictMaxAttempts: runLimits.maxConflictAttempts,
        conflictStageMs: runLimits.conflictStageMs, at: now(),
      });
      if (inserted.changes === 0) throw new ApiFailure('RUN_ALREADY_ACTIVE');
      return id;
    },
    updateRunnerId(runId: string, runnerId: string): boolean {
      const changed = updateRunRunnerIdStmt.run(runnerId, now(), runId).changes > 0;
      if (changed) touchOwnedSnapshotVersion.run(runId);
      return changed;
    },
    run: load,
    bumpSnapshotVersion(runId: string): number {
      return bumpSnapshotVersionStmt.get(runId)?.snapshot_version ?? 0;
    },
    markSnapshotSynced(runId: string, remoteBlobSha: string, syncedVersion?: number): void {
      markSnapshotSyncedStmt.run(remoteBlobSha, syncedVersion ?? null, runId);
    },
    listRunsPendingBackfill(): Array<Pick<RunRecord, 'id' | 'requesterId' | 'connectionId' | 'snapshotVersion'>> {
      return runsPendingBackfillStmt.all().map((row) => ({
        id: row.id, requesterId: row.requester_id, connectionId: row.connection_id, snapshotVersion: row.snapshot_version,
      }));
    },
    hydrateMirroredRun: hydrateMirroredRunTxn,
    claimTakeover: claimTakeoverTxn,
    getTakeoverIntent(runId: string): RunTakeoverIntent | undefined {
      const row = takeoverIntentRow.get(runId);
      return row && toTakeoverIntent(row);
    },
    saveTakeoverIntent(intent: Omit<RunTakeoverIntent, 'createdAt' | 'updatedAt'>): RunTakeoverIntent {
      const at = now();
      upsertTakeoverIntentStmt.run(
        intent.runId, intent.requesterId, intent.requestId, intent.fingerprint,
        intent.expectedEpoch, intent.targetEpoch, intent.expectedBlobSha, intent.targetBlobSha,
        intent.copilotAccountId, intent.connectionGeneration, intent.intent,
        Number(intent.clearGuidance), Number(intent.factoryManagedTransfer), at, at,
      );
      return toTakeoverIntent(takeoverIntentRow.get(intent.runId) as TakeoverIntentRow);
    },
    deleteTakeoverIntent(runId: string): void {
      deleteTakeoverIntentStmt.run(runId);
    },
    listTakeoverIntents(): RunTakeoverIntent[] {
      return takeoverIntentRows.all().map(toTakeoverIntent);
    },
    stepDownToMirrored: stepDownToMirroredTxn,
    collidingActiveRun(repoId: string, workItemKey: string, excludeRunId: string): RunRecord | undefined {
      const row = collidingActive.get(repoId, workItemKey, excludeRunId);
      return row && toRun(row);
    },
    costHydrationCandidates(limit: number, random: () => number = Math.random): SessionRecord[] {
      if (!Number.isSafeInteger(limit) || limit <= 0) return [];
      const { minimum, maximum } = hydrationBounds.get()!;
      if (minimum === null || maximum === null) return [];
      const pivot = minimum + Math.floor(random() * (maximum - minimum + 1));
      const rows: SessionRow[] = [];
      for (const query of [hydrationMissing, hydrationActive, hydrationRest]) {
        if (rows.length >= limit) break;
        rows.push(...query.all(pivot, maximum + 1, limit - rows.length));
        if (rows.length < limit) rows.push(...query.all(minimum, pivot, limit - rows.length));
      }
      return rows.map(toSession);
    },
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
    upsertCostCheckpoint: upsertCostCheckpointTxn.immediate,
    fillMissingCostCheckpoint: fillMissingCostCheckpointTxn.immediate,
    costCheckpoints(runId: string): RunCostCheckpoint[] {
      return costCheckpointRows.all(runId).map(toCostCheckpoint);
    },
    insightsRevision(): string {
      return `${insightsEpoch}:${db.pragma('data_version', { simple: true })}:${changes.get()!.changes}`;
    },
    *insightsMaterials(scope: InsightsScope): Generator<InsightsMaterial> {
      if (scope.connectionIds.length === 0) return;
      let material: InsightsMaterial | undefined;
      let sessionId: string | undefined;
      const { after, connectionIds, ...filters } = scope;
      const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
      for (const connectionId of [...new Set(connectionIds)].sort(compare)) {
        const connectionOrder = after ? compare(connectionId, after.connectionId) : 1;
        if (connectionOrder < 0) continue;
        const repoOrder = after && scope.repoId !== undefined ? compare(scope.repoId, after.repoId) : 0;
        if (connectionOrder === 0 && repoOrder < 0) continue;
        const useAfter = !!after && connectionOrder === 0 && (scope.repoId === undefined || repoOrder === 0);
        const params = { ...filters, connectionId, ...(useAfter && { afterRepo: after.repoId, afterId: after.id }) };
        for (const row of insightsRows[scope.repoId === undefined ? 0 : 1]![useAfter ? 1 : 0]!.iterate(params)) {
          if (material?.run.id !== row.run_id) {
            if (material) yield orderedInsightsMaterial(material);
            material = {
              run: {
                id: row.run_id, repoId: row.insight_repo_id, connectionId: row.insight_connection_id,
                repoOwner: row.insight_repo_owner, repoName: row.insight_repo_name, workItemKey: row.insight_work_item_key,
                title: row.insight_title, issueUrl: row.insight_issue_url, workMode: row.insight_work_mode,
                state: row.insight_state, updatedAt: row.insight_updated_at,
              },
              sessions: [], costs: [],
            };
            sessionId = undefined;
          }
          if (sessionId !== row.id) {
            material.sessions.push(toSession(row));
            sessionId = row.id;
          }
          if (row.insight_cost !== null) material.costs.push(toCostCheckpoint(JSON.parse(row.insight_cost) as CostCheckpointRow));
        }
      }
      if (material) yield orderedInsightsMaterial(material);
    },
    activeRunForIssue(repoId: string, workItemKey: string): RunRecord | undefined {
      const row = activeForIssue.get(repoId, workItemKey);
      return row && toRun(row);
    },
    runs(requesterId: string, filter: { connectionId?: string; active: boolean }, after: { createdAt: number; id: string } | null,
      limit: number): RunRecord[] {
      return listed.all({
        requesterId, connectionId: filter.connectionId ?? null, active: Number(filter.active),
        createdAt: after?.createdAt ?? null, id: after?.id ?? null, limit,
      }).map(toRun);
    },
    nextDue(at: number): RunRecord | undefined {
      const row = due.get(at, at);
      return row && toRun(row);
    },
    incompatiblePlanRuns(): RunRecord[] { return incompatibleRuns.all().map(toRun); },
    schedule(runId: string, at: number): void { scheduleRun.run(at, runId); },
    transition,
    block,
    resume,
    advanceGeneration(runId: string, generation: number): void { advance.run(generation, now(), runId, generation); },
    setPull: setPullTxn,
    setPullDraft(runId: string, draft: boolean): void {
      const value = Number(draft);
      writePullDraft.run(value, now(), runId, value);
    },
    revisions(runId: string): RevisionRecord[] { return revisionRows.all(runId).map(toRevision); },
    appendRevision: appendRevision.immediate,
    decideRevision: decideRevisionTxn.immediate,
    createPieces: createPieces.immediate,
    pieces(runId: string): PieceRecord[] { return pieceRows.all(runId).map(toPiece); },
    updatePiece,
    sessions(runId: string): SessionRecord[] { return sessionRows.all(runId).map(toSession); },
    activeSession(runId: string, role: SessionRole, pieceId: string | null): SessionRecord | undefined {
      const row = activeSessionRow.get(runId, role, pieceId);
      return row && toSession(row);
    },
    addSession: addSessionTxn.immediate,
    updateSession: updateSession.immediate,
    rounds(runId: string, pieceId: string): RoundRecord[] { return roundRows.all(runId, pieceId).map(toRound); },
    addRound: addRoundTxn.immediate,
    updateRound,
    addActivity,
    activity(runId: string, limit: number): ActivityRecord[] { return activityRows.all(runId, limit).map(toActivity); },
    // The latest note recorded for each of the run's pieces, by piece ID.
    latestNotes(runId: string): Map<string, ActivityRecord> {
      return new Map(latestNoteRows.all(runId, runId).map((row) => [row.piece_id as string, toActivity(row)]));
    },
    runDefaults(userId: string): RunDefaults | undefined {
      const row = defaultsRow.get(userId);
      return row && {
        workMode: row.work_mode, plannerModel: row.planner_model, implementerModel: row.implementer_model, reviewerModel: row.reviewer_model,
        mergerModel: row.merger_model,
      };
    },
    saveRunDefaults(userId: string, defaults: RunDefaults): void {
      const mergerModel = defaults.mergerModel === undefined
        ? defaultsRow.get(userId)?.merger_model ?? null : defaults.mergerModel;
      upsertDefaults.run(userId, defaults.workMode, defaults.plannerModel, defaults.implementerModel, defaults.reviewerModel,
        mergerModel, now());
    },
    // The nonterminal runs in a repository and their pieces, whoever started them, oldest run first.
    activeRunsIn(repoId: string): RunRecord[] { return repositoryRuns.all(repoId).map(toRun); },
    activePiecesIn(repoId: string): PieceRecord[] { return repositoryPieces.all(repoId).map(toPiece); },
    // The numbers of the pull requests recorded on a repository's runs, in any state.
    recordedPulls(repoId: string): number[] { return repositoryPulls.all(repoId).map(({ pull_number }) => pull_number); },
    // The request a run command's operation ID was issued for.
    operation(operationId: string): { requesterId: string; kind: RequestKind; runId: string } | undefined {
      const row = requestByOperation.get(operationId);
      return row && { requesterId: row.requester_id, kind: row.kind, runId: row.run_id };
    },
    // A pull request closed without merging stays in its piece's history, oldest first, and once: one the requester reopened and
    // closed again is already there.
    appendClosedPr: appendClosedPrTxn.immediate,
    closedPrs(runId: string): Map<string, ClosedPr[]> {
      return new Map(closedPrRows.all(runId).map((row) => [row.piece_id, JSON.parse(row.closed_prs) as ClosedPr[]]));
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
    addLocalTurn(input: NewLocalTurn): LocalTurnRecord {
      const at = now();
      const summary = input.promptSummary == null ? null : clip(input.promptSummary, 500);
      const historyJson = JSON.stringify([{ status: 'queued', at }]);
      return toLocalTurn(
        insertLocalTurn.get(
          input.sessionRowId, input.runId, input.passKind, input.baseSha, summary, historyJson,
          clipAgentLabel(input.agentPackage), clipAgentLabel(input.agentName),
          serializeAgentList(input.agentSkills), serializeAgentList(input.agentScripts, true),
          at, at,
        ) as LocalTurnRow,
      );
    },
    localTurn(sessionRowId: string): LocalTurnRecord | undefined {
      const row = localTurnRow.get(sessionRowId);
      return row && toLocalTurn(row);
    },
    localTurnsForRun(runId: string): LocalTurnRecord[] {
      return localTurnsByRunRows.all(runId).map(toLocalTurn);
    },
    activeLocalTurns(runId?: string): LocalTurnRecord[] {
      return (runId === undefined ? activeLocalTurnRows.all() : activeLocalTurnRowsByRun.all(runId)).map(toLocalTurn);
    },
    updateLocalTurn: updateLocalTurn.immediate,
    appendLocalSessionEvent(input: NewLocalSessionEvent): LocalSessionEventRecord {
      const at = input.occurredAt ?? now();
      const json = JSON.stringify(input.payload);
      return toLocalSessionEvent(
        insertLocalSessionEvent.get(input.runId, input.sessionRowId, input.kind, json, at) as LocalSessionEventRow,
      );
    },
    countLocalSessionEvents(sessionRowId: string): number {
      return countLocalSessionEventsRow.get(sessionRowId)?.total ?? 0;
    },
    localSessionEvents(
      runId: string,
      options?: { sessionRowId?: string; afterSeq?: number; beforeSeq?: number; tail?: boolean; limit?: number },
    ): LocalSessionEventRecord[] {
      const limit = Math.min(501, Math.max(1, options?.limit ?? 200));
      if (options?.tail || options?.beforeSeq !== undefined) {
        const beforeSeq = options.beforeSeq ?? Number.MAX_SAFE_INTEGER;
        const descRows = options.sessionRowId === undefined
          ? localSessionEventsTailByRun.all(runId, beforeSeq, limit)
          : localSessionEventsTailBySession.all(runId, options.sessionRowId, beforeSeq, limit);
        return descRows.reverse().map(toLocalSessionEvent);
      }
      const afterSeq = options?.afterSeq ?? 0;
      const rows = options?.sessionRowId === undefined
        ? localSessionEventsByRun.all(runId, afterSeq, limit)
        : localSessionEventsBySession.all(runId, options.sessionRowId, afterSeq, limit);
      return rows.map(toLocalSessionEvent);
    },
    purgeExpiredLocalSessionEvents(cutoffAt: number): number {
      return purgeExpiredLocalSessionEventsStmt.run(cutoffAt).changes;
    },
    appendActivityEvent(input: NewActivityEvent): ActivityEventRecord | null {
      const at = input.occurredAt ?? now();
      const row = insertActivityEvent.get(
        input.runId,
        input.pieceId ?? null,
        input.sessionRowId ?? null,
        input.runtimeSource,
        input.eventId,
        input.sourceVersion ?? null,
        input.parentEventId ?? null,
        input.sdkType,
        input.category,
        input.level,
        input.status,
        clip(input.title, 300),
        JSON.stringify(input.payload),
        at,
      );
      return row ? toActivityEvent(row) : null;
    },
    activityEvents(runId: string, query: ActivityEventQuery = {}): ActivityEventRecord[] {
      const limit = Math.min(501, Math.max(1, query.limit ?? 200));
      const clauses = ['run_id = ?'];
      const params: unknown[] = [runId];
      if (query.minLevel !== undefined) {
        const numeric = typeof query.minLevel === 'string' ? levelToNumber(query.minLevel) : query.minLevel;
        clauses.push('level <= ?');
        params.push(numeric);
      }
      if (query.categories !== undefined && query.categories.length > 0) {
        const allowed = query.categories.filter((category) => ALLOWED_ACTIVITY_CATEGORIES.has(category));
        if (allowed.length === 0) return [];
        clauses.push(`category IN (${allowed.map(() => '?').join(',')})`);
        params.push(...allowed);
      }
      if (query.sessionRowId !== undefined) {
        clauses.push('session_row_id = ?');
        params.push(query.sessionRowId);
      }
      if (query.pieceId !== undefined) {
        clauses.push('piece_id = ?');
        params.push(query.pieceId);
      }
      if (query.afterSeq !== undefined) {
        clauses.push('seq > ?');
        params.push(query.afterSeq);
      }
      if (query.beforeSeq !== undefined) {
        clauses.push('seq < ?');
        params.push(query.beforeSeq);
      }
      const descending = query.tail === true || (query.beforeSeq !== undefined && query.afterSeq === undefined);
      const sql = `SELECT * FROM run_activity_events WHERE ${clauses.join(' AND ')} ORDER BY seq ${descending ? 'DESC' : 'ASC'} LIMIT ?`;
      params.push(limit);
      const rows = db.prepare<unknown[], ActivityEventRow>(sql).all(...params);
      return (descending ? rows.reverse() : rows).map(toActivityEvent);
    },
    activityLevelCounts(runId: string, scope?: { sessionRowId?: string; pieceId?: string }): ActivityLevelCounts {
      const clauses = ['run_id = ?'];
      const params: unknown[] = [runId];
      if (scope?.sessionRowId !== undefined) {
        clauses.push('session_row_id = ?');
        params.push(scope.sessionRowId);
      }
      if (scope?.pieceId !== undefined) {
        clauses.push('piece_id = ?');
        params.push(scope.pieceId);
      }
      const counts: ActivityLevelCounts = { error: 0, warn: 0, info: 0, debug: 0, trace: 0 };
      const rows = db.prepare<unknown[], { level: ActivityLevel; total: number }>(
        `SELECT level, COUNT(*) AS total FROM run_activity_events WHERE ${clauses.join(' AND ')} GROUP BY level`,
      ).all(...params);
      for (const row of rows) counts[numberToLevel(row.level)] = row.total;
      return counts;
    },
    activityLevelCountsSnapshot(
      runId: string,
      scope?: { sessionRowId?: string; pieceId?: string },
    ): { seq: number; levelCounts: ActivityLevelCounts } {
      const clauses = ['run_id = ?'];
      const params: unknown[] = [runId];
      if (scope?.sessionRowId !== undefined) {
        clauses.push('session_row_id = ?');
        params.push(scope.sessionRowId);
      }
      if (scope?.pieceId !== undefined) {
        clauses.push('piece_id = ?');
        params.push(scope.pieceId);
      }
      const levelCounts: ActivityLevelCounts = { error: 0, warn: 0, info: 0, debug: 0, trace: 0 };
      let maxSeq = 0;
      const rows = db.prepare<unknown[], { level: ActivityLevel; total: number; max_seq: number | null }>(
        `SELECT level, COUNT(*) AS total, MAX(seq) AS max_seq FROM run_activity_events WHERE ${clauses.join(' AND ')} GROUP BY level`,
      ).all(...params);
      for (const row of rows) {
        levelCounts[numberToLevel(row.level)] = row.total;
        if (row.max_seq !== null && row.max_seq > maxSeq) maxSeq = row.max_seq;
      }
      return { seq: maxSeq, levelCounts };
    },
    markActivityFinalized(runId: string, at?: number): boolean {
      return markActivityFinalizedStmt.run(at ?? now(), runId).changes === 1;
    },
    runsPendingActivityFinalization(limit = 50): RunRecord[] {
      if (!Number.isSafeInteger(limit) || limit <= 0) return [];
      return pendingActivityFinalizationRows.all(limit).map(toRun);
    },
    pruneOldActivityEvents: pruneOldActivityEventsTxn.immediate,
    countRunFindings(runId: string): number {
      return countRunFindingsRow.get(runId, runId)?.total ?? 0;
    },
  };
}
export const localSessionEventRetentionMs = 30 * 86_400_000;
export type RunStore = ReturnType<typeof createRunStore>;
