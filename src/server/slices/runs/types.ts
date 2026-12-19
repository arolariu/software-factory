import type { RunPullFileDto } from '../../../shared/slices/runs/schemas.js';
import {
  EFFECT_KINDS,
  LOCAL_FAILURE_CATEGORIES,
  LOCAL_PASS_KINDS,
  LOCAL_SESSION_EVENT_KINDS,
  LOCAL_TURN_STATUSES,
  PIECE_BLOCKERS,
  PIECE_STATES,
  RUN_LIMITS,
  RUN_STATES,
  RUN_WORK_MODES,
  TERMINAL_RUN_STATES,
  WORKSPACE_STATES,
} from './constants.js';
import type { PassKind } from './instructions/phase-contract.js';
import type { LocalAuthor } from './runtimes/factory-managed/context.js';
import type { GitAuth } from './runtimes/factory-managed/git-exec.js';
import type { PullRequestHostPort } from './runtimes/factory-managed/host-port.js';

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
export type { RawSdkEvent, SdkEventNormalizer } from './activity/normalize.js';

/** Backward-compatible camelCase alias for {@link RUN_LIMITS}. */
export const runLimits = RUN_LIMITS;
/** Backward-compatible camelCase alias for {@link RUN_WORK_MODES}. */
export const workModes = RUN_WORK_MODES;
export type WorkMode = (typeof workModes)[number];
export type RunSyncMode = 'owned' | 'mirrored';
/** Backward-compatible camelCase alias for {@link RUN_STATES}. */
export const runStates = RUN_STATES;
export type RunState = (typeof runStates)[number];
/** Backward-compatible camelCase alias for {@link TERMINAL_RUN_STATES}. */
export const terminalRunStates: readonly RunState[] = TERMINAL_RUN_STATES;
/** Backward-compatible camelCase alias for {@link PIECE_STATES}. */
export const pieceStates = PIECE_STATES;
export type PieceState = (typeof pieceStates)[number];
/** Backward-compatible camelCase alias for {@link PIECE_BLOCKERS}. */
export const pieceBlockers = PIECE_BLOCKERS;
export type PieceBlocker = (typeof pieceBlockers)[number];
export type SessionRole = 'planner' | 'implementer' | 'reviewer' | 'resolver';
/** Backward-compatible camelCase alias for {@link EFFECT_KINDS}. */
export const effectKinds = EFFECT_KINDS;
export type EffectKind = (typeof effectKinds)[number];
export type EffectState = 'reserved' | 'in_flight' | 'confirmed' | 'uncertain' | 'failed';
/** Backward-compatible camelCase alias for {@link WORKSPACE_STATES}. */
export const workspaceStates = WORKSPACE_STATES;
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

/** Backward-compatible camelCase alias for {@link LOCAL_PASS_KINDS}. */
export const localPassKinds = LOCAL_PASS_KINDS;
export type LocalPassKind = (typeof localPassKinds)[number];
/** Backward-compatible camelCase alias for {@link LOCAL_TURN_STATUSES}. */
export const localTurnStatuses = LOCAL_TURN_STATUSES;
export type LocalTurnStatus = (typeof localTurnStatuses)[number];
/** Backward-compatible camelCase alias for {@link LOCAL_FAILURE_CATEGORIES}. */
export const localFailureCategories = LOCAL_FAILURE_CATEGORIES;
export type LocalFailureCategory = (typeof localFailureCategories)[number];

export interface LocalTurnStatusTransition {
  status: string;
  at: number;
  note?: string;
}

/** Backward-compatible camelCase alias for {@link LOCAL_SESSION_EVENT_KINDS}. */
export const localSessionEventKinds = LOCAL_SESSION_EVENT_KINDS;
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

export type AgentTaskState =
  | 'queued'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'idle'
  | 'waiting_for_user'
  | 'timed_out'
  | 'cancelled';
export type ChecksState = 'awaiting_approval' | 'none' | 'pending' | 'passed' | 'failed';
export type ActivityKind = 'state' | 'effect' | 'turn_started' | 'turn_ended' | 'tool' | 'note';

export interface PlanRisk {
  risk: string;
  mitigation: string;
}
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
export interface CriterionCheck {
  index: number;
  status: 'pass' | 'fail';
  evidence: string;
}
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
export interface ModelChoice {
  model: string;
  reasoningEffort: string | null;
}
export interface SessionUsage {
  aiCredits: number | null;
  premiumRequests: number | null;
}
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
export interface PullRef {
  number: number;
  url: string;
  headSha: string;
  draft?: boolean;
}

export interface RunRecord {
  id: string;
  requesterId: string;
  connectionId: string;
  repoId: string;
  identityId: string;
  connectionGeneration: number;
  copilotAccountId: string;
  repoOwner: string;
  repoName: string;
  providerRepoId: string;
  defaultBranch: string;
  requesterLogin: string;
  requesterGithubId: string;
  workItemKey: string;
  parentIssueNumber: number;
  title: string;
  issueUrl: string;
  workMode: WorkMode;
  runnerId?: string | null;
  customInstructions: string | null;
  planner: ModelChoice;
  implementer: ModelChoice;
  reviewer: ModelChoice & { sameFamily: boolean };
  merger: ModelChoice;
  conflictLimits: { maxAttempts: number; timeoutMs: number };
  state: RunState;
  resumeState: RunState | null;
  attentionCode: string | null;
  attentionNote: string | null;
  pendingFeedback: string | null;
  planCorrectionUsed: boolean;
  pull: PullRef | null;
  nextPollAt: number;
  createdAt: number;
  updatedAt: number;
  syncMode: RunSyncMode;
  ownerDeviceId: string | null;
  ownerDeviceName: string | null;
  ownershipEpoch: number;
  snapshotVersion: number;
  syncedSnapshotVersion: number;
  legacyFreeTextRedacted: boolean;
  remoteBlobSha: string | null;
  activityFinalizedAt: number | null;
}

export interface RevisionRecord {
  runId: string;
  revision: number;
  plan: Plan;
  headSha: string | null;
  outsideFiles: number | null;
  decision: 'approve' | 'request_changes' | 'reject' | null;
  feedback: string | null;
  decidedAt: number | null;
  createdAt: number;
}

export interface PieceRecord {
  runId: string;
  pieceId: string;
  ordinal: number;
  title: string;
  scope: string;
  acceptanceChecks: string[];
  dependsOn: string[];
  state: PieceState;
  blocker: PieceBlocker | null;
  issueNumber: number | null;
  issueId: string | null;
  issueUrl: string | null;
  prNumber: number | null;
  prUrl: string | null;
  headSha: string | null;
  headRef: string | null;
  roundsUsed: number;
  openFindings: number | null;
  checks: ChecksState | null;
  checksPassed: number | null;
  checksTotal: number | null;
  checksWaitStartedAt: number | null;
  assignedAt: number | null;
  attempts: number;
  retryGuidance: string | null;
  updatedAt: number;
}

export interface SessionRecord {
  id: string;
  runId: string;
  pieceId: string | null;
  role: SessionRole;
  workMode: WorkMode;
  model: string;
  modelSource?: 'configured' | 'provider';
  reasoningEffort: string | null;
  sessionId: string | null;
  sessionUrl: string | null;
  headSha: string | null;
  pendingTurnId: string | null;
  providerState: AgentTaskState | null;
  observedAt: number | null;
  readMarker: number | null;
  turnEndedAt: number | null;
  active: boolean;
  usageSource: RunCostSource | null;
  usage: SessionUsage | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoundRecord {
  runId: string;
  pieceId: string;
  attempt: number;
  headSha: string;
  reviewerSession: string;
  state: 'reviewing' | 'posted' | 'followed_up' | 'concluded' | 'discarded' | 'failed';
  counted: boolean;
  verdict: Verdict | null;
  commentId: string | null;
  followUpRef: string | null;
  createdAt: number;
  updatedAt: number;
  apiReviewStatus: 'pending' | 'completed' | 'skipped' | null;
  apiReviewHeadSha: string | null;
  apiReviewProviderRef: string | null;
  apiReviewRequestedAt: number | null;
  apiReviewCompletedAt: number | null;
  /** Skip or incomplete-evidence reason, or a FEEDBACK_ digest binding a completed review to its original feedback. */
  apiReviewReason: string | null;
  apiReviewFindingCount: number | null;
}

/** The original pass and comparison endpoints survive retirement of the session. */
export interface ScopeHold {
  id: string;
  pass: PassKind;
  sessionRowId: string | null;
  pieceId: string | null;
  attempt: number | null;
  baseSha: string | null;
  startSha: string | null;
  observedHeadSha: string;
  branchName: string | null;
  pullNumber: number | null;
  cause: string;
  paths: readonly string[];
}

export interface ReviewCheckEvidence {
  name: string;
  outcome: string;
  url: string | null;
  unrelated?: { beforeRef: string; afterRef: string };
}

export interface NativeReviewRef {
  pullNumber: number;
  headSha: string;
  providerRef: string;
  findingCount: number;
}

export interface PieceDecisionBinding {
  id: string;
  ownershipEpoch: number;
  reviewAttempt: number;
  reviewedSha: string;
  branchHeadSha: string;
  evidenceDigest: string;
  reason: string;
}

export interface PieceDecision extends PieceDecisionBinding {
  disposition: 'pending' | 'requested' | 'claimed' | 'accepted';
  /** The run session row, not the provider's session ID. */
  claimedSessionId: string | null;
  guidance: string | null;
  failingChecks: readonly ReviewCheckEvidence[];
  nativeReview: NativeReviewRef | null;
}

export interface ReviewControl {
  version: number;
  /** Unknown for work already in progress when recording began. */
  pieceStartSha: string | null;
  automaticClosed: boolean;
  ownerCycles: number;
  lastUnchangedFixAttempt: number | null;
  decision: PieceDecision | null;
}

export interface PieceDecisionRecord extends PieceDecisionBinding {
  runId: string;
  pieceId: string;
  /** Version of the control disclosed to the owner before the choice. */
  version: number;
  requestId: string;
  action: 'request_fix' | 'accept' | 'recheck';
  decidedAt: number;
}

export interface EffectRecord {
  id: string;
  runId: string;
  pieceId: string | null;
  kind: EffectKind;
  subject: string;
  state: EffectState;
  providerRef: string | null;
  problemCode: string | null;
  connectionGeneration: number;
  attempts: number;
  reservedAt: number;
  updatedAt: number;
}

export interface ActivityRecord {
  id: number;
  runId: string;
  pieceId: string | null;
  kind: ActivityKind;
  label: string;
  occurredAt: number;
}

export type ConflictStageOutcome = 'skipped' | 'running' | 'resolved' | 'failed';

export interface ConflictStageRecord {
  runId: string;
  outcome: ConflictStageOutcome;
  attempts: number;
  maxAttempts: number;
  expectedBaseSha: string | null;
  expectedHeadSha: string;
  testMergeBaseSha: string | null;
  testMergeSha: string | null;
  startedAt: number;
  deadlineAt: number;
  problemCode: string | null;
  updatedAt: number;
  manualRecheck: boolean;
}

export interface ConflictAttemptRecord {
  runId: string;
  attempt: number;
  trigger: 'automatic' | 'owner';
  guidance: string | null;
  mergerModel: string;
  observedModel: string | null;
  expectedBaseSha: string | null;
  expectedHeadSha: string;
  state: 'requested' | 'running' | 'completed';
  outcome: 'resolved' | 'failed' | null;
  problemCode: string | null;
  problemNote: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface IssueRef {
  number: number;
  id: string;
  url: string;
}
export interface IssueInfo extends IssueRef {
  state: 'open' | 'closed';
  title: string;
  body: string;
  assigneeLogins: string[];
  labels?: string[];
}
export type MergeMethod = 'squash' | 'merge' | 'rebase';
export interface PullInfo {
  number: number;
  url: string;
  headSha: string;
  headRef: string;
  headRepoId: string;
  baseRef: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  authorLogin: string | null;
  baseSha?: string;
  mergeCommitSha?: string | null;
  title?: string;
  body?: string;
  labels?: string[];
  mergeable?: boolean | null;
  mergeableState?: string | null;
  additions?: number | null;
  deletions?: number | null;
  changedFiles?: number | null;
}
export interface PullFile {
  path: string;
  previousPath: string | null;
}
export type FileScan =
  | { status: 'text'; text: string }
  | { status: 'missing' }
  | { status: 'unavailable' };
export interface RequiredCheck {
  context: string;
  appId: number | null;
}
export interface CheckRun {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
  appId?: number | null;
}
/** One annotation in a complete set for a specific failed check run. No diagnostic prose crosses the port. */
export interface FailureIdentity {
  checkRunId: number;
  appId: number;
  name: string;
  diagnosticDigest: string;
  /** A file-local condition the reader can independently verify. A location alone does not identify all inputs. */
  sourceRule?: 'trailing_whitespace' | 'missing_final_newline';
  path: string;
  location: { startLine: number; endLine: number; startColumn: number | null; endColumn: number | null };
}
export interface CommitStatus {
  id?: number;
  context: string;
  state: 'error' | 'failure' | 'pending' | 'success';
  url: string | null;
}
export interface WorkflowRunInfo {
  id: string;
  status: string;
  conclusion: string | null;
  event: string;
  headSha: string;
  pullNumbers: number[];
  url: string | null;
}
export interface AgentTask {
  id: string;
  state: AgentTaskState;
  createdAt: number;
  updatedAt: number;
  creatorId: string | null;
  pullNumbers: number[];
  url: string | null;
  usage: SessionUsage | null;
  error: string | null;
  model?: string | null;
  hasSessionDetail?: boolean;
}
export interface ActivityEvent {
  kind: 'turn_started' | 'turn_ended' | 'tool';
  label: string;
  at: number;
}
export type TurnRead =
  | { status: 'missing' }
  | { status: 'pending'; activity: ActivityEvent[] }
  | { status: 'ended'; text: string; activity: ActivityEvent[]; usage: SessionUsage | null };

export type CopilotReviewProblem =
  | 'ACTOR_FLAGGED'
  | 'ACCESS_DENIED'
  | 'RATE_LIMITED'
  | 'NOT_ELIGIBLE'
  | 'NO_QUOTA'
  | 'UNAVAILABLE'
  | 'PROVIDER_ERROR'
  | 'MALFORMED';
export type CopilotReviewRequestResult =
  | { status: 'pending'; providerRef: string }
  | { status: 'already_pending'; providerRef: 'pending' }
  | { status: 'retry'; reason: 'RATE_LIMITED' | 'PROVIDER_ERROR'; retryAfter?: number }
  | {
      status: 'skipped';
      reason: Exclude<CopilotReviewProblem, 'RATE_LIMITED' | 'PROVIDER_ERROR'> | 'PROVIDER_ERROR';
    };
export interface CopilotReviewFeedback {
  source: 'review_body' | 'inline_comment' | 'pull_comment';
  body: string;
  path?: string;
  line?: number;
}
export type CopilotReviewObservation =
  | { status: 'absent' | 'pending'; headSha: string; providerRef: string | null }
  | { status: 'incomplete'; headSha: string; providerRef: string; reason: 'REVIEW_FEEDBACK_TOO_LARGE' }
  | {
      status: 'completed';
      headSha: string;
      providerRef: string;
      findings: Finding[];
      feedback: CopilotReviewFeedback[];
    }
  | { status: 'retry'; reason: 'RATE_LIMITED' | 'PROVIDER_ERROR'; retryAfter?: number }
  | { status: 'skipped'; reason: CopilotReviewProblem };

/** Repository-scoped GitHub REST and GraphQL port driving issue, PR, check, review, and merge operations. */
export interface GitHubPort {
  reviewedMerge?: {
    pin(number: number, baseSha: string, headSha: string): Promise<void>;
    observe(number: number, baseSha: string, headSha: string): Promise<void>;
    merge(number: number, baseSha: string, headSha: string, requestId: string): Promise<{ sha: string }>;
  };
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
  observeCopilotReview(input: {
    pullNumber: number;
    headSha: string;
    providerRef: string | null;
  }): Promise<CopilotReviewObservation>;
  pull(pullNumber: number): Promise<PullInfo | null>;
  createPull(input: { title: string; body: string; head: string; base: string; draft: boolean }): Promise<PullInfo>;
  updatePull(pullNumber: number, input: { body: string }): Promise<PullInfo>;
  findPullByHead(input: { head: string; base: string }): Promise<PullInfo | null>;
  pullFiles(pullNumber: number): Promise<{ files: PullFile[]; complete: boolean }>;
  previewPullFile(pull: PullInfo, fileId: string): Promise<RunPullFileDto>;
  closingIssueNumbers(pullNumber: number): Promise<number[]>;
  markReadyForReview(pullNumber: number): Promise<void>;
  mergePull(pullNumber: number, input: { method: MergeMethod; sha: string }): Promise<{ sha: string }>;
  fileAt(path: string, ref: string): Promise<string | null>;
  fileForScan(path: string, ref: string): Promise<FileScan>;
  branch(ref: string): Promise<{ sha: string; requiredChecks?: readonly RequiredCheck[] } | null>;
  compare(base: string, head: string): Promise<{ files: PullFile[]; complete: boolean }>;
  compareAncestry(base: string, head: string): Promise<'identical' | 'ahead' | 'behind' | 'diverged' | null>;
  hasCommit(sha: string): Promise<boolean>;
  checkRuns(sha: string): Promise<CheckRun[]>;
  failureEvidence?(sha: string): Promise<readonly FailureIdentity[]>;
  statuses(sha: string): Promise<CommitStatus[]>;
  workflowRuns(sha: string): Promise<WorkflowRunInfo[]>;
  approveWorkflowRun(runId: string): Promise<void>;
  installationPermissions(): Promise<Readonly<Record<string, string>> | null>;
}

/** Read-only port observing GitHub Copilot cloud agent tasks associated with a repository. */
export interface AgentTasksPort {
  task(taskId: string): Promise<AgentTask | null>;
  tasksSince(creatorId: string, since: number): Promise<AgentTask[]>;
}

/** Optional SDK session port driving interactive multi-turn agent passes on a target branch. */
export interface SessionPort {
  start(
    input: {
      sessionId: string;
      branch: string;
      model: string;
      reasoningEffort: string | null;
      prompt: string;
      turnId: string;
    },
    signal?: AbortSignal,
  ): Promise<{ sessionUrl: string | null }>;
  send(input: { sessionId: string; prompt: string; turnId: string }, signal?: AbortSignal): Promise<void>;
  readTurn(input: { sessionId: string; turnId: string }, signal?: AbortSignal): Promise<TurnRead>;
  readUsage?(sessionId: string, signal?: AbortSignal): Promise<SessionUsage | null>;
}

export interface RunPorts {
  github: GitHubPort;
  tasks: AgentTasksPort;
  sessions?: SessionPort;
}

/** A host-approved repository transport. The agent never sees the original path. */
export interface LocalGitTransport {
  head(ref: string): Promise<string | null>;
  cloneInto(directory: string, ref: string, expectedSha: string): Promise<void>;
  refresh(directory: string, ref: string): Promise<string>;
  publishBranch(directory: string, ref: string, head: string): Promise<void>;
}
export type WorkspaceAccess = GitAuth | LocalGitTransport;

export interface LocalRunAccessPorts {
  host: PullRequestHostPort;
  github: GitHubPort;
  gitAuth: () => Promise<WorkspaceAccess>;
  copilotToken: () => Promise<string>;
  remoteUrl: string | null;
  author: LocalAuthor;
}

export type AccessLostCode =
  | 'ACCESS_LOST'
  | 'ACCOUNT_CHANGED'
  | 'REAUTH_REQUIRED'
  | 'GENERATION_ADVANCED'
  | 'TARGET_GONE'
  | 'CONNECTION_REMOVED';

/** Error raised when a run's repository or Copilot grant can no longer act under its bound identity/generation. */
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

/** Deterministic keyset cursor position for paginated Insights run scans. */
export interface InsightsPosition {
  connectionId: string;
  repoId: string;
  id: string;
}

/** Scoped window and keyset cursor parameters for {@link InsightsSourcePort.insightsMaterials}. */
export interface InsightsScope {
  requesterId: string;
  connectionIds: readonly string[];
  repoId?: string;
  start: number;
  end: number;
  after?: InsightsPosition;
}

/** Materialized run, session, and cost-checkpoint bundle projected into Insights analytics. */
export interface InsightsMaterial {
  run: Pick<
    RunRecord,
    | 'id'
    | 'repoId'
    | 'connectionId'
    | 'repoOwner'
    | 'repoName'
    | 'workItemKey'
    | 'title'
    | 'issueUrl'
    | 'workMode'
    | 'state'
    | 'updatedAt'
  >;
  sessions: SessionRecord[];
  costs: RunCostCheckpoint[];
}

/** Read-only source port exposed by `runs` so the `insights` projection slice never imports `runs/store/*` internals. */
export interface InsightsSourcePort {
  insightsMaterials(scope: InsightsScope): Iterable<InsightsMaterial>;
  insightsRevision(): string;
}

