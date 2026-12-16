import type { ApiDto } from '../../shared/api/schemas.js';
import type { LocalAuthor } from './factory-managed/context.js';
import type { GitAuth } from './factory-managed/git-exec.js';
import type { PullRequestHostPort } from './factory-managed/host-port.js';

export {
  ACTIVITY_LEVEL_NAMES,
  ACTIVITY_CATEGORIES,
  ACTIVITY_STATUSES,
  RUNTIME_SOURCES,
  levelToNumber,
  numberToLevel,
  type ActivityLevel,
  type ActivityLevelName,
  type ActivityCategory,
  type ActivityStatus,
  type RuntimeSource,
  type ActivityEventInput,
  type NewActivityEvent,
  type ActivityEventRecord,
  type ActivityEventQuery,
  type ActivityLevelCounts,
  type ActivityIngestPort,
} from './activity/types.js';

export const runLimits = {
  maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2,
  maxConflictAttempts: 3, conflictStageMs: 1_800_000,
} as const;
export const workModes = ['github_managed', 'factory_managed', 'byoc'] as const;
export type WorkMode = (typeof workModes)[number];
export type RunSyncMode = 'owned' | 'mirrored';
export const runStates = ['planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge', 'resolving_conflicts',
  'ready_for_review', 'completed', 'needs_attention', 'needs_auth', 'needs_recovery', 'stopping', 'rejected', 'stopped',
  'failed'] as const;
export type RunState = (typeof runStates)[number];
export const terminalRunStates = ['completed', 'rejected', 'stopped', 'failed'] as const satisfies readonly RunState[];
export const pieceStates = ['pending', 'filed', 'blocked', 'implementing', 'in_review', 'revising', 'ready', 'merged',
  'closed', 'failed', 'needs_recovery', 'skipped'] as const;
export type PieceState = (typeof pieceStates)[number];
export const pieceBlockers = ['implementer_failed', 'agent_waiting', 'reviewer_failed', 'effect_uncertain',
  'prerequisite_closed', 'workflow_approval', 'deployment_approval'] as const;
export type PieceBlocker = (typeof pieceBlockers)[number];
export type SessionRole = 'planner' | 'implementer' | 'reviewer' | 'resolver';
export const effectKinds = ['create_session', 'resume_session', 'create_issue', 'link_sub_issue', 'add_dependency',
  'post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run', 'request_copilot_review',
  'mark_ready', 'merge_pull', 'push_branch', 'create_pull', 'update_pull_body'] as const;
export type EffectKind = (typeof effectKinds)[number];
export type EffectState = 'reserved' | 'in_flight' | 'confirmed' | 'uncertain' | 'failed';
export const workspaceStates = ['provisioning', 'ready', 'busy', 'retained', 'cleaned'] as const;
export type WorkspaceState = (typeof workspaceStates)[number];
export interface WorkspaceRecord {
  runId: string;
  branchName: string;
  workspacePath: string;
  baseSha: string | null;
  headSha: string | null;
  pushedSha: string | null;
  state: WorkspaceState;
  retainUntil: number | null;
  createdAt: number;
  updatedAt: number;
}
export const localPassKinds = ['planner_initial', 'planner_revise', 'planner_fix', 'planner_replan',
  'implement_piece', 'review_piece', 'fix_piece', 'resolve_conflicts', 'fix_visual_evidence'] as const;
export type LocalPassKind = (typeof localPassKinds)[number];
export const localTurnStatuses = ['queued', 'running', 'completed', 'failed', 'aborted', 'timed_out'] as const;
export type LocalTurnStatus = (typeof localTurnStatuses)[number];
export const localFailureCategories = [
  'startup', 'auth', 'timeout', 'stalled', 'process_exit',
  'tool_error', 'permission_denied', 'validation', 'interrupted', 'unknown',
] as const;
export type LocalFailureCategory = (typeof localFailureCategories)[number];
export interface LocalTurnStatusTransition {
  status: string;
  at: number;
  note?: string;
}
export const localSessionEventKinds = [
  'status', 'prompt', 'assistant_message', 'tool_start', 'tool_result',
  'permission', 'retry', 'error', 'usage', 'truncated',
] as const;
export type LocalSessionEventKind = (typeof localSessionEventKinds)[number];
export interface LocalSessionEventRecord {
  seq: number;
  runId: string;
  sessionRowId: string;
  kind: LocalSessionEventKind;
  payload: Record<string, unknown>;
  occurredAt: number;
}
export interface LocalTurnRecord {
  sessionRowId: string;
  runId: string;
  passKind: LocalPassKind;
  baseSha: string;
  resultSha: string | null;
  status: LocalTurnStatus;
  errorCode: string | null;
  errorNote: string | null;
  failureCategory: LocalFailureCategory | null;
  errorDetail: string | null;
  exitCode: number | null;
  exitSignal: string | null;
  retryCount: number;
  toolCallCount: number;
  failedToolCount: number;
  promptSummary: string | null;
  lastOutputExcerpt: string | null;
  statusHistory: LocalTurnStatusTransition[];
  agentPackage: string | null;
  agentName: string | null;
  agentSkills: string[];
  agentScripts: string[];
  startedAt: number | null;
  endedAt: number | null;
  heartbeatAt: number | null;
  createdAt: number;
  updatedAt: number;
}
export type AgentTaskState = 'queued' | 'in_progress' | 'completed' | 'failed' | 'idle' | 'waiting_for_user' | 'timed_out' | 'cancelled';
export type ChecksState = 'awaiting_approval' | 'none' | 'pending' | 'passed' | 'failed';
export type ActivityKind = 'state' | 'effect' | 'turn_started' | 'turn_ended' | 'tool' | 'note';

export interface PlanRisk { risk: string; mitigation: string }
export interface PlanPiece {
  id: string;
  title: string;
  scope: string;
  targetPaths?: string[];
  acceptanceChecks: string[];
  verification?: string[];
  dependsOn: string[];
  visualEvidenceRequired?: boolean;
}
export interface Plan {
  schemaVersion?: 2;
  issueNumber?: number;
  summary: string;
  goal?: string;
  nonGoals?: string[];
  constraints?: string[];
  risks?: PlanRisk[];
  pieces: PlanPiece[];
}
export interface CriterionCheck { index: number; status: 'pass' | 'fail'; evidence: string }
export interface Finding {
  severity: 'high' | 'medium' | 'low';
  criterionIndex?: number;
  path: string;
  line?: number;
  summary: string;
  suggestion: string;
}
export interface Verdict {
  schemaVersion?: 2;
  pieceId?: string;
  round?: number;
  headSha?: string;
  verdict: 'approve' | 'changes_requested';
  criteriaChecks?: CriterionCheck[];
  findings: Finding[];
}
export interface ModelChoice { model: string; reasoningEffort: string | null }
export interface SessionUsage { aiCredits: number | null; premiumRequests: number | null }
export type RunCostStage = 'planning' | 'implementation' | 'review' | 'merge_conflict_solving';
export type RunCostSource = 'tasks_api' | 'sdk';
export interface RunCostCheckpoint {
  runId: string;
  stage: RunCostStage;
  runSessionId: string;
  source: RunCostSource;
  sourceId: string;
  usage: SessionUsage;
  sourceCoverage: SessionUsage | null;
  observationMarker: number;
  createdAt: number;
  updatedAt: number;
}
export type NewRunCostCheckpoint = Omit<RunCostCheckpoint, 'createdAt' | 'updatedAt'>;
export interface PullRef { number: number; url: string; headSha: string; draft?: boolean }

// pull is a GitHub-managed run's one pull request, at the head last recorded for it; null until the planner's is found.
export interface RunRecord {
  id: string; requesterId: string; connectionId: string; repoId: string; identityId: string; connectionGeneration: number;
  copilotAccountId: string; repoOwner: string; repoName: string; providerRepoId: string; defaultBranch: string;
  requesterLogin: string; requesterGithubId: string; workItemKey: string; parentIssueNumber: number; title: string;
  issueUrl: string; workMode: WorkMode; runnerId?: string | null; customInstructions: string | null;
  planner: ModelChoice; implementer: ModelChoice; reviewer: ModelChoice & { sameFamily: boolean }; merger: ModelChoice;
  conflictLimits: { maxAttempts: number; timeoutMs: number };
  state: RunState; resumeState: RunState | null; attentionCode: string | null; attentionNote: string | null;
  pendingFeedback: string | null; planCorrectionUsed: boolean; pull: PullRef | null; nextPollAt: number; createdAt: number;
  updatedAt: number;
  syncMode: RunSyncMode; ownerDeviceId: string | null; ownerDeviceName: string | null;
  ownershipEpoch: number; snapshotVersion: number; syncedSnapshotVersion: number;
  legacyFreeTextRedacted: boolean; remoteBlobSha: string | null;
  activityFinalizedAt: number | null;
}
// A revision read from the run's pull request keeps the head commit it was read at and how many files outside the plan
// documents the pull request changed then; a factory-managed revision has neither.
export interface RevisionRecord {
  runId: string; revision: number; plan: Plan; headSha: string | null; outsideFiles: number | null;
  decision: 'approve' | 'request_changes' | 'reject' | null; feedback: string | null; decidedAt: number | null; createdAt: number;
}
export interface PieceRecord {
  runId: string; pieceId: string; ordinal: number; title: string; scope: string; acceptanceChecks: string[];
  dependsOn: string[]; state: PieceState; blocker: PieceBlocker | null; issueNumber: number | null; issueId: string | null;
  issueUrl: string | null; prNumber: number | null; prUrl: string | null; headSha: string | null; headRef: string | null;
  roundsUsed: number; openFindings: number | null; checks: ChecksState | null; checksPassed: number | null;
  checksTotal: number | null; checksWaitStartedAt: number | null; assignedAt: number | null; attempts: number;
  retryGuidance: string | null; updatedAt: number;
}
// readMarker is the session task's updatedAt when a read last found its pending turn pending; turnEndedAt is when the factory
// first saw that turn end. Both belong to the pending turn and are cleared when the session is sent a new one.
export interface SessionRecord {
  id: string; runId: string; pieceId: string | null; role: SessionRole; workMode: WorkMode; model: string;
  modelSource?: 'configured' | 'provider';
  reasoningEffort: string | null; sessionId: string | null; sessionUrl: string | null; headSha: string | null;
  pendingTurnId: string | null; providerState: AgentTaskState | null; observedAt: number | null; readMarker: number | null;
  turnEndedAt: number | null; active: boolean; usageSource: RunCostSource | null; usage: SessionUsage | null;
  createdAt: number; updatedAt: number;
}
export interface RoundRecord {
  runId: string; pieceId: string; attempt: number; headSha: string; reviewerSession: string;
  state: 'reviewing' | 'posted' | 'followed_up' | 'concluded' | 'discarded' | 'failed'; counted: boolean;
  verdict: Verdict | null; commentId: string | null; followUpRef: string | null; createdAt: number; updatedAt: number;
  apiReviewStatus: 'pending' | 'completed' | 'skipped' | null; apiReviewHeadSha: string | null;
  apiReviewProviderRef: string | null; apiReviewRequestedAt: number | null; apiReviewCompletedAt: number | null;
  apiReviewReason: string | null; apiReviewFindingCount: number | null;
}
export interface EffectRecord {
  id: string; runId: string; pieceId: string | null; kind: EffectKind; subject: string; state: EffectState;
  providerRef: string | null; problemCode: string | null; connectionGeneration: number; attempts: number;
  reservedAt: number; updatedAt: number;
}
export interface ActivityRecord { id: number; runId: string; pieceId: string | null; kind: ActivityKind; label: string; occurredAt: number }
export type ConflictStageOutcome = 'skipped' | 'running' | 'resolved' | 'failed';
export interface ConflictStageRecord {
  runId: string; outcome: ConflictStageOutcome; attempts: number; maxAttempts: number; expectedBaseSha: string | null;
  expectedHeadSha: string; testMergeBaseSha: string | null; testMergeSha: string | null; startedAt: number;
  deadlineAt: number; problemCode: string | null; updatedAt: number; manualRecheck: boolean;
}
export interface ConflictAttemptRecord {
  runId: string; attempt: number; trigger: 'automatic' | 'owner'; guidance: string | null; mergerModel: string;
  observedModel: string | null; expectedBaseSha: string | null; expectedHeadSha: string; state: 'requested' | 'running' | 'completed';
  outcome: 'resolved' | 'failed' | null; problemCode: string | null; problemNote: string | null;
  createdAt: number; updatedAt: number;
}

export interface IssueRef { number: number; id: string; url: string }
export interface IssueInfo extends IssueRef { state: 'open' | 'closed'; title: string; body: string; assigneeLogins: string[]; labels?: string[] }
export type MergeMethod = 'squash' | 'merge' | 'rebase';
export interface PullInfo {
  number: number; url: string; headSha: string; headRef: string; headRepoId: string; baseRef: string;
  state: 'open' | 'closed'; merged: boolean; draft: boolean; authorLogin: string | null;
  baseSha?: string; mergeCommitSha?: string | null;
  title?: string; body?: string; labels?: string[]; mergeable?: boolean | null; mergeableState?: string | null;
  additions?: number | null; deletions?: number | null; changedFiles?: number | null;
}
export interface PullFile { path: string; previousPath: string | null }
export type FileScan =
  | { status: 'text'; text: string }
  | { status: 'missing' }
  | { status: 'unavailable' };
export interface RequiredCheck { context: string; appId: number | null }
export interface CheckRun {
  name: string; status: string; conclusion: string | null; url: string | null; appId?: number | null;
}
export interface CommitStatus { context: string; state: 'error' | 'failure' | 'pending' | 'success'; url: string | null }
export interface WorkflowRunInfo {
  id: string; status: string; conclusion: string | null; event: string; headSha: string; pullNumbers: number[]; url: string | null;
}
export interface AgentTask {
  id: string; state: AgentTaskState; createdAt: number; updatedAt: number; creatorId: string | null; pullNumbers: number[];
  url: string | null; usage: SessionUsage | null; error: string | null;
  model?: string | null; hasSessionDetail?: boolean;
}
export interface ActivityEvent { kind: 'turn_started' | 'turn_ended' | 'tool'; label: string; at: number }
export type TurnRead =
  | { status: 'missing' }
  | { status: 'pending'; activity: ActivityEvent[] }
  | { status: 'ended'; text: string; activity: ActivityEvent[]; usage: SessionUsage | null };

export type CopilotReviewProblem = 'ACTOR_FLAGGED' | 'ACCESS_DENIED' | 'RATE_LIMITED' | 'NOT_ELIGIBLE'
  | 'NO_QUOTA' | 'UNAVAILABLE' | 'PROVIDER_ERROR' | 'MALFORMED';
export type CopilotReviewRequestResult =
  | { status: 'pending'; providerRef: string }
  | { status: 'already_pending'; providerRef: 'pending' }
  | { status: 'retry'; reason: 'RATE_LIMITED' | 'PROVIDER_ERROR'; retryAfter?: number }
  | { status: 'skipped'; reason: Exclude<CopilotReviewProblem, 'RATE_LIMITED' | 'PROVIDER_ERROR'> | 'PROVIDER_ERROR' };
export interface CopilotReviewFeedback {
  source: 'review_body' | 'inline_comment' | 'pull_comment';
  body: string;
  path?: string;
  line?: number;
}
export type CopilotReviewObservation =
  | { status: 'absent' | 'pending'; headSha: string; providerRef: string | null }
  | {
    status: 'completed'; headSha: string; providerRef: string; findings: Finding[];
    feedback: CopilotReviewFeedback[];
  }
  | { status: 'retry'; reason: 'RATE_LIMITED' | 'PROVIDER_ERROR'; retryAfter?: number }
  | { status: 'skipped'; reason: CopilotReviewProblem };

// Adapters throw ApiFailure (src/server/http/problems.ts); lookups return null on 404/410.
export interface GitHubPort {
  viewer(): Promise<{ login: string; id: string }>;
  repository(): Promise<{ id: string; defaultBranch: string; canPush: boolean }>;
  issue(issueNumber: number): Promise<IssueInfo | null>;
  requesterComments(issueNumber: number, login: string): Promise<string[]>;
  createIssue(input: { title: string; body: string }): Promise<IssueRef>;
  findIssueByMarker(marker: string, createdSince: number, creatorLogin: string): Promise<IssueRef | null>;
  addSubIssue(parentNumber: number, childId: string): Promise<void>;
  subIssueIds(parentNumber: number): Promise<string[]>;
  addBlockedBy(issueNumber: number, blockerId: string): Promise<void>;
  blockedByIds(issueNumber: number): Promise<string[]>;
  createComment(issueNumber: number, body: string): Promise<{ id: string }>;
  findCommentByMarker(issueNumber: number, marker: string, since?: number): Promise<{ id: string } | null>;
  assignCopilot(issueNumber: number, assignment: { baseBranch: string; instructions: string; model: string }): Promise<void>;
  unassignCopilot(issueNumber: number): Promise<void>;
  copilotAssignable(): Promise<boolean>;
  requestCopilotReview(input: { pullNumber: number }): Promise<CopilotReviewRequestResult>;
  observeCopilotReview(input: { pullNumber: number; headSha: string; providerRef: string | null }):
    Promise<CopilotReviewObservation>;
  pull(pullNumber: number): Promise<PullInfo | null>;
  createPull(input: { title: string; body: string; head: string; base: string; draft: boolean }): Promise<PullInfo>;
  updatePull(pullNumber: number, input: { body: string }): Promise<PullInfo>;
  findPullByHead(input: { head: string; base: string }): Promise<PullInfo | null>;
  pullFiles(pullNumber: number): Promise<{ files: PullFile[]; complete: boolean }>;
  previewPullFile(pull: PullInfo, fileId: string): Promise<ApiDto<'runPullFile'>>;
  closingIssueNumbers(pullNumber: number): Promise<number[]>;
  // Leaves a pull request that isn't a draft as it is.
  markReadyForReview(pullNumber: number): Promise<void>;
  mergePull(pullNumber: number, input: { method: MergeMethod; sha: string }): Promise<{ sha: string }>;
  // A file's text at a commit; null when the commit has no file at the path, and '' when GitHub doesn't inline its content.
  fileAt(path: string, ref: string): Promise<string | null>;
  fileForScan(path: string, ref: string): Promise<FileScan>;
  branch(ref: string): Promise<{ sha: string; requiredChecks?: readonly RequiredCheck[] } | null>;
  // The files changed from base to head. A listing that reaches GitHub's limit of 300 files is incomplete, and so is the empty
  // one given when GitHub can't compare the commits or leaves the file list out.
  compare(base: string, head: string): Promise<{ files: PullFile[]; complete: boolean }>;
  compareAncestry(base: string, head: string): Promise<'identical' | 'ahead' | 'behind' | 'diverged' | null>;
  hasCommit(sha: string): Promise<boolean>;
  checkRuns(sha: string): Promise<CheckRun[]>;
  statuses(sha: string): Promise<CommitStatus[]>;
  workflowRuns(sha: string): Promise<WorkflowRunInfo[]>;
  approveWorkflowRun(runId: string): Promise<void>;
  installationPermissions(): Promise<Readonly<Record<string, string>> | null>;
}
export interface AgentTasksPort {
  task(taskId: string): Promise<AgentTask | null>;
  tasksSince(creatorId: string, since: number): Promise<AgentTask[]>;
}
export interface SessionPort {
  start(input: { sessionId: string; branch: string; model: string; reasoningEffort: string | null; prompt: string; turnId: string },
    signal?: AbortSignal): Promise<{ sessionUrl: string | null }>;
  send(input: { sessionId: string; prompt: string; turnId: string }, signal?: AbortSignal): Promise<void>;
  readTurn(input: { sessionId: string; turnId: string }, signal?: AbortSignal): Promise<TurnRead>;
  readUsage?(sessionId: string, signal?: AbortSignal): Promise<SessionUsage | null>;
}
export interface RunPorts { github: GitHubPort; tasks: AgentTasksPort; sessions?: SessionPort }
export interface LocalRunAccessPorts {
  host: PullRequestHostPort;
  github: GitHubPort;
  gitAuth: () => Promise<GitAuth>;
  copilotToken: () => Promise<string>;
  remoteUrl: string;
  author: LocalAuthor;
}
export type AccessLostCode = 'ACCESS_LOST' | 'ACCOUNT_CHANGED' | 'REAUTH_REQUIRED' | 'GENERATION_ADVANCED' | 'TARGET_GONE'
  | 'CONNECTION_REMOVED';
export class RunAccessLost extends Error {
  readonly code: AccessLostCode;
  readonly generation: number | null;
  constructor(code: AccessLostCode, generation: number | null = null) {
    super(code);
    this.code = code;
    this.generation = generation;
  }
}
export interface RunAccess {
  open(run: RunRecord, signal?: AbortSignal): Promise<RunPorts>;
  openRepository?(run: RunRecord, signal?: AbortSignal): Promise<GitHubPort>;
  openLocal?(run: RunRecord, signal?: AbortSignal): Promise<LocalRunAccessPorts>;
}
