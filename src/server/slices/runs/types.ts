import type { Requester } from '../../../shared/core/types.js';
import type { CACHE_PROBLEMS, TRANSIENT_REFRESH_REASONS } from '../../../shared/slices/repo-connectors/constants.js';
import type { VerifiedSourceDto } from '../../../shared/slices/repo-connectors/schemas.js';
import type { LocalCheckpoint, LocalEntry, LocalPull, LocalRunArchive } from '../../../shared/slices/artifacts/local-records.js';
import type {
  MergeMethod,
  RUN_AGENT_STATES,
  RUN_CHECK_STATES,
  RUN_SESSION_ROLES,
  RUN_SYNC_MODES,
} from '../../../shared/slices/runs/constants.js';
import type { PlanningBaseDto, RunPullFileDto } from '../../../shared/slices/runs/schemas.js';
import type {
  EFFECT_KINDS,
  LOCAL_FAILURE_CATEGORIES,
  LOCAL_PASS_KINDS,
  LOCAL_TURN_STATUSES,
  PIECE_BLOCKERS,
  PIECE_STATES,
  RUN_ATTENTION_CODES,
  RUN_STATES,
  RUN_WORK_MODES,
  WORKSPACE_STATES,
} from './constants.js';
import type { RunConnection } from './capabilities.js';
import type { LocalAuthor } from './runtimes/factory-managed/context.js';
import type { GitAuth } from './runtimes/factory-managed/git-exec.js';
import type { PullRequestHostPort } from './runtimes/factory-managed/host-port.js';

export {
  levelToNumber,
  numberToLevel,
  type ActivityLevel,
  type ActivityEventInput,
  type ActivityEventRecord,
  type ActivityEventQuery,
  type ActivityLevelCounts,
} from './activity/types.js';

export type WorkMode = (typeof RUN_WORK_MODES)[number];
export type RunSyncMode = (typeof RUN_SYNC_MODES)[number];
export type RunState = (typeof RUN_STATES)[number];
/** Every reason the server itself records; a snapshot or an older build can still carry another one. */
export type RunAttentionCode = (typeof RUN_ATTENTION_CODES)[number];
export type PieceState = (typeof PIECE_STATES)[number];
export type PieceBlocker = (typeof PIECE_BLOCKERS)[number];
export type SessionRole = (typeof RUN_SESSION_ROLES)[number];
export type EffectKind = (typeof EFFECT_KINDS)[number];
export type EffectState = 'reserved' | 'in_flight' | 'confirmed' | 'uncertain' | 'failed';
export type WorkspaceState = (typeof WORKSPACE_STATES)[number];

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

export type LocalPassKind = (typeof LOCAL_PASS_KINDS)[number];
export type LocalTurnStatus = (typeof LOCAL_TURN_STATUSES)[number];
export type LocalFailureCategory = (typeof LOCAL_FAILURE_CATEGORIES)[number];

export interface LocalTurnStatusTransition {
  status: string;
  at: number;
  note?: string;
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

export type AgentTaskState = (typeof RUN_AGENT_STATES)[number];
export type ChecksState = (typeof RUN_CHECK_STATES)[number];
export type ActivityKind = 'state' | 'effect' | 'turn_started' | 'turn_ended' | 'tool' | 'note';

interface PlanRisk {
  risk: string;
  mitigation: string;
}
export interface PlanPiece {
  id: string;
  title: string;
  scope: string;
  targetPaths: string[];
  acceptanceChecks: string[];
  verification: string[];
  dependsOn: string[];
  visualEvidenceRequired: boolean;
}
export interface Plan {
  schemaVersion: 2;
  issueNumber: number;
  summary: string;
  goal: string;
  nonGoals: string[];
  constraints: string[];
  risks: PlanRisk[];
  pieces: PlanPiece[];
}
interface CriterionCheck {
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
  schemaVersion: 2;
  pieceId: string;
  round: number;
  headSha: string;
  verdict: 'approve' | 'changes_requested';
  criteriaChecks: CriterionCheck[];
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
  planningBase?: PlanningBaseDto;
  requesterLogin: string;
  requesterGithubId: string;
  workItemKey: string;
  parentIssueNumber: number;
  title: string;
  issueUrl: string;
  workMode: WorkMode;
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

/** What a new run and the issue list need to know about the pieces of unfinished runs. */
export type ActivePiece = Pick<PieceRecord, 'runId' | 'pieceId' | 'issueNumber'>;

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
  apiReviewReason: string | null;
  apiReviewFindingCount: number | null;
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

/** What a runtime found when it watched the run's pull request. */
export type Watched =
  | { status: 'none' }
  | { status: 'open'; pull: PullInfo }
  | { status: 'settled'; merged: boolean };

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
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
  appId?: number | null;
}
export interface CommitStatus {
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
type CopilotReviewProblem =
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
type CopilotReviewObservation =
  | { status: 'absent' | 'pending'; headSha: string; providerRef: string | null }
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
    // When the review was requested, in epoch milliseconds. Without it, any Copilot review of the head can match a request.
    requestedAt?: number;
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

export type RefreshOutcome =
  | { kind: 'fresh'; source: VerifiedSourceDto }
  | { kind: 'stale'; source: VerifiedSourceDto; reason: (typeof TRANSIENT_REFRESH_REASONS)[number] }
  | { kind: 'unavailable'; reason: (typeof CACHE_PROBLEMS)[number] };

export type RefreshForRun = (
  owner: Requester, connectionId: string, generation: number, signal?: AbortSignal,
) => Promise<RefreshOutcome>;

export interface RunPorts {
  github: GitHubPort;
  tasks: AgentTasksPort;
  planning?: {
    refresh(signal?: AbortSignal): Promise<RefreshOutcome>;
    check(): void;
  };
}

/** A host-approved repository transport. The agent never sees the original path. */
export interface LocalGitTransport {
  head(ref: string): Promise<string | null>;
  cloneInto(directory: string, ref: string, expectedSha: string): Promise<void>;
  refresh(directory: string, ref: string): Promise<string>;
  publishBranch(directory: string, ref: string, head: string): Promise<void>;
}
export type WorkspaceAccess = GitAuth | LocalGitTransport;

/** The Classic Git repository a run is bound to, once the connector has checked it. */
interface LocalGitBinding {
  readonly repositoryId: string;
  readonly generation: number;
  readonly targetBranch: string;
}

/** The run records kept on the repository's factory branch. */
interface LocalGitCheckpoints {
  write(run: RunRecord, build: (source: { issueRevision: number; baseSha: string }) => {
    summary: LocalCheckpoint; history: LocalEntry[];
  }): Promise<string>;
  read(runId: string): Promise<LocalRunArchive>;
  hadPullMarker(head: string, pull: LocalPull, tag: string): Promise<boolean>;
  claim(runId: string, expectedHead: string, bytes: Buffer, targetSha: string, runRef: string,
    runSha: string | null): Promise<{ commitSha: string; blobSha: string }>;
}

/** What runs need from Classic Git. The repo-connectors slice provides it. */
export interface LocalGitPort {
  resolve(connectionId: string, requester: Requester): Extract<RunConnection, { provider: 'local_git' }> | undefined;
  verify(connectionId: string, requester: Requester): Promise<LocalGitBinding>;
  requireBinding(connectionId: string, requester: Requester): LocalGitBinding;
  /** Takes what `verify` or `requireBinding` returned. The connector needs more than the three fields named here. */
  checkpoints(binding: LocalGitBinding): LocalGitCheckpoints;
  runHost(requester: Requester, connectionId: string, run?: RunRecord): Promise<{
    host: GitHubPort & PullRequestHostPort; transport: LocalGitTransport | null;
  }>;
  bindRunHistory(handler: {
    atomic<T>(work: () => T): T;
    hydrate(owner: Requester, connectionId: string, archive: LocalRunArchive): void;
  }): void;
}

export interface LocalRunAccessPorts {
  host: PullRequestHostPort;
  github: GitHubPort;
  planning?: RunPorts['planning'];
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

/** What names a run in the desktop app. */
interface RunHeadline {
  runId: string;
  connectionId: string;
  workItemKey: string;
  title: string;
}

interface ActiveRun extends RunHeadline {
  /** The first thing it needs from the owner, or null. */
  pending: { id: string; decision: boolean; label: string; since: string } | null;
}

/** Where a run's agents work on this computer, or why there's no folder to show. */
export type RunWorkspace =
  | { path: string }
  | { reasonCode: 'WORKSPACE_GONE' | 'WORKSPACE_ELSEWHERE' | 'WORKSPACE_NOT_READY' };

/** The runs that the desktop app shows. It asks every five seconds, so these only read the database, except `workspace`. */
export interface RunDesktopReads {
  active(requester: Requester): ActiveRun[];
  /** How many runs there are, of everyone. Nothing deletes one. */
  known(): number;
  /** The IDs of the runs that came after that many, also of those that are over or from another computer. */
  addedSince(requester: Requester, known: number): string[];
  /** Null while it's going, and for one the owner stopped or rejected. */
  ended(runId: string): (RunHeadline & { outcome: 'failed' | 'finished'; endedAt: string }) | null;
  localSessions(): number;
  /** Null if the requester has no such run, or if GitHub manages it. */
  workspace(requester: Requester, runId: string): RunWorkspace | null;
}
