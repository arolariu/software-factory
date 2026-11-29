# GitHub Team Runs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From the portal, a requester runs a team of GitHub Copilot cloud agents on one GitHub issue: plan, approval, sub-issues, parallel implementers in the GitHub-managed or factory-managed work mode, review by another model family, and CI approval.

**Architecture:** A new `src/server/runs/` module with three layers:
- **Pure policies:** plan and verdict parsing, scheduling, review, checks, CI guard, evidence and usage.
- **A run engine:** keeps an effect ledger and joins the portal's existing 500 ms worker loop.
- **Ports:** `GitHubPort`, `AgentTasksPort` and `SessionPort` isolate GitHub REST/GraphQL, the agent tasks API and Copilot SDK cloud sessions. Engine and command tests run against in-memory fakes. The proof scripts prove live behaviour.

SQLite migration 011 stores:
- runs, plan revisions, pieces and sessions;
- review rounds, effects, request receipts and activity;
- the owner's gates and per-user run defaults.

**Tech Stack:** TypeScript (strict, ESM, Node 24), Fastify 5, better-sqlite3, TypeBox, `@github/copilot-sdk` 1.0.34, Svelte 5, Vitest (Node and browser mode), Bash.

**Spec:** `docs/superpowers/specs/2026-11-28-github-team-runs-design.md`, with ADR `docs/adr/0001-github-runs-github-managed-or-factory-managed.md`. Executors read both.

**Branch:** `feat/github-team-runs`, in the worktree `.worktrees/github-team-runs-design`. It is stacked on `docs/github-team-runs` (PR #17), which is rebased onto `origin/main` (where #16's live Copilot work landed).

## Global Constraints

- **TypeScript.** Strict, with `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature` and `erasableSyntaxOnly`: no enums, no namespaces, no constructor parameter properties. Server imports use `.js` specifiers.
- **Tests.**
  - Tests are colocated `*.test.ts` files.
  - Server and shared tests run in Node: `npm run test -- <files>`.
  - UI tests run in Chromium: `npm run test -- --config vitest.ui.config.ts <files>`.
  - Both coverage gates stay at ≥95% for lines, branches, functions and statements.
- **Dependencies and scripts.** No new npm dependencies. Automation is Bash only (`scripts/*.sh`, LF line endings).
- **Limits** (`runLimits`):
  - 1–6 pieces per plan;
  - at most 3 implementers working at once per run;
  - at most 3 plan revisions;
  - at most 2 counted review rounds per piece.
  The planner uses the implementer's model and effort.
- **Identity.**
  - Every GitHub write is the requester's, made with their repository grant (a GitHub App user-to-server token) against `https://api.github.com`.
  - Sessions and agent-task reads use the requester's Copilot grant, for the same GitHub user on github.com.
  - Never use installation tokens, PATs or another user's grant.
  - A run never falls back from one work mode to the other.
- **Planner and reviewer.** Both are always factory-managed cloud sessions. The reviewer uses a model from another family when one is enabled. Otherwise it uses the same family, and the run says so.
- **Held workflow runs.**
  - A held workflow run is approved at most once, and only for the piece's linked PR at its current head SHA.
  - It is never approved when the PR's changes include `.github/workflows/`, or when the PR's file list can't be read in full.
- **Protected text.**
  - Effect receipts, activity rows and logs never contain tokens or prompt text.
  - Size bounds:
    - plan JSON ≤ 32,768 bytes;
    - summary ≤ 4,000 characters;
    - feedback ≤ 4,000 characters;
    - ≤ 20 findings per verdict.
  - Plan text, feedback, instructions and findings are never logged.
- **Usage.** Unmeasured usage is `null` and is counted, never shown as `0`. Agent-tasks API usage wins over the SDK sample, and the two are never added together.
- **Where runs exist.**
  - Runs exist only in management mode, hosted and desktop.
  - They are gated by the owner's **Team runs** setting (`off` | `factory_managed` | `all`) and by an allowlist of numeric GitHub repository IDs.
  - The developer trials are unchanged.
- **New problem codes**, all 409: `RUN_ALREADY_ACTIVE`, `PLAN_REVISION_CHANGED`, `PLAN_DECISION_CLOSED`, `ACTION_UNAVAILABLE`, `PIECE_BUSY`.
- **Copy.** Use the glossary terms "GitHub-managed" and "factory-managed", in sentence case. Never show an unverified value as zero, or a queued run as running.

## Review Focus

1. **A provider call that hangs.** It must not stall other runs, Sync or the launch worker.
   - REST calls time out after 10 s, SDK starts after 65 s and SDK reads after 30 s.
   - The worker's abort signal reaches every call.
   - Test: Task 9 `aborts a hung provider call and leaves the effect uncertain`.
2. **The parent issue or the repository disappears mid-run.** The issue returns 404/410, or the repository becomes inaccessible. The run becomes `failed` (`ISSUE_GONE`) or `needs_auth`; it never loops.
   - Test: Task 9 `fails the run when the parent issue is gone`.
3. **A PR's file list can't be read in full.** GitHub caps it at 3,000 files, or the read fails. The CI guard fails closed, and the piece waits for the requester.
   - Tests: Task 3 `treats an incomplete file list as touching workflows`, and Task 14 `does not approve when the file list is incomplete`.
4. **Copilot adds a workflow-file change in a later push**, after the factory approved an earlier head. The next held run is not approved.
   - Test: Task 14 `refuses a later head that adds workflow changes`.
5. **Clock skew when finding a GitHub-managed task "since the assignment".** Discovery looks back 5 minutes before `assignedAt` and still requires full evidence.
   - Test: Task 13 `finds a task created up to 5 minutes before the recorded assignment`.

## Spec corrections found while planning

- **Where to look for an issue after an uncertain creation.** Search by its marker among the issues the requester created since the attempt, not among the parent's sub-issues, because the issue isn't linked yet. Task 9 implements this, and Task 17 updates the spec sentence and diagram frame 08.

## Coordination rules for parallel execution

- **Who owns which files.** Each task owns its listed files. Don't edit another task's files; if one needs a change, report it.
- **Commits.** The coordinator commits each task, using conventional commit messages with the session trailers. A task reports its exact changed files.
- **Commands.**
  - Run targeted tests and coverage only for your files: `npx vitest run <tests> --coverage --coverage.include=<your sources> --coverage.reportsDirectory=coverage/<task-id>`.
  - Ignore typecheck errors in files outside your task. They belong to work in progress elsewhere.
- **Container allowlist.** `.containerignore` is a per-file allowlist. Task 1 adds every file in the structure below.

## Execution waves

| Wave | Tasks (parallel within a wave) |
| --- | --- |
| 1 | 1 |
| 2 | 2, 3, 4, 5, 6, 7, 8 |
| 3 | 9, 10, 11, 16 |
| 4 | 12, 13, 14 |
| 5 | 15 |
| 6 | 17 |

## File structure

```text
src/server/runs/
├── types.ts                  # domain records, ports, limits (Task 1)
├── plan.ts  verdict.ts       # fenced-JSON parsing and validation (Task 2)
├── instructions.ts           # role prompts, comment bodies, markers, fencing (Task 2)
├── states.ts                 # run-state derivation, action availability (Task 3)
├── scheduler.ts              # startable pieces (Task 3)
├── review-policy.ts          # next step after a verdict (Task 3)
├── checks.ts                 # checks classification and the workflow-file guard (Task 3)
├── evidence.ts               # PR link evidence (Task 3)
├── models.ts  usage.ts       # model families, reviewer pick; usage precedence and totals (Task 3)
├── github/rest.ts            # bounded GitHub REST and GraphQL client (Task 5)
├── github/github-port.ts     # GitHubPort over rest.ts (Task 5)
├── github/agent-tasks.ts     # AgentTasksPort (Task 5)
├── copilot/sessions.ts       # SessionPort over the Copilot SDK (Task 6)
├── phase.ts                  # PhaseContext, WorkModeStrategy (Task 9)
├── effects-runner.ts         # perform + reconcile on the effect ledger (Task 9)
├── engine.ts                 # runNext / recoverInterrupted (Task 9)
├── fake-ports.ts             # in-memory ports for engine tests (Task 9)
├── phases/planning.ts  phases/filing.ts      (Task 9)
├── phases/implementing.ts  work-modes.ts     (Task 9 stubs, Task 13 bodies)
├── phases/reviewing.ts                       (Task 9 stub, Task 14 body)
├── capabilities.ts  commands.ts  reads.ts    (Task 10)
├── access.ts  module.ts                      (Task 15)
└── proofs/proof-steps.ts  proofs/prove-team-runs.ts   (Task 12)
src/server/persistence/011-team-runs.sql      (Task 1)
src/server/persistence/run-store.ts  run-effects.ts    (Task 4)
src/web/runs/run-api.ts  labels.ts  RunLaunch.svelte   (Task 8)
src/web/runs/RunView.svelte  ActiveRuns.svelte         (Task 11)
scripts/prove-team-runs.sh                    (Task 12)
```

Every source file above has a colocated `*.test.ts`, except `types.ts`, `phase.ts` and `fake-ports.ts`. Svelte components are tested in `src/web/runs/<Component>.test.ts`.

---

### Task 1: Contracts — types, migration 011, API schemas, problem codes

**Files:**
- Create: `src/server/runs/types.ts`, `src/server/persistence/011-team-runs.sql`
- Modify: `src/server/persistence/migrations.ts`, `src/server/persistence/migrations.test.ts`, `src/shared/api/schemas.ts`, `src/shared/api/schemas.test.ts`, `src/server/http/problems.ts`, `.containerignore`

**Interfaces — Produces** (verbatim; every later task depends on these names):

`src/server/runs/types.ts` contains only types, constants and the one class below:

```ts
export const runLimits = { maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2 } as const;
export const workModes = ['github_managed', 'factory_managed'] as const;
export type WorkMode = (typeof workModes)[number];
export const runStates = ['planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge', 'ready_for_review',
  'completed', 'needs_attention', 'needs_auth', 'needs_recovery', 'stopping', 'rejected', 'stopped', 'failed'] as const;
export type RunState = (typeof runStates)[number];
export const terminalRunStates = ['completed', 'rejected', 'stopped', 'failed'] as const satisfies readonly RunState[];
export const pieceStates = ['pending', 'filed', 'blocked', 'implementing', 'in_review', 'revising', 'ready', 'merged',
  'closed', 'failed', 'needs_recovery'] as const;
export type PieceState = (typeof pieceStates)[number];
export const pieceBlockers = ['implementer_failed', 'agent_waiting', 'reviewer_failed', 'effect_uncertain',
  'prerequisite_closed', 'workflow_approval'] as const;
export type PieceBlocker = (typeof pieceBlockers)[number];
export type SessionRole = 'planner' | 'implementer' | 'reviewer';
export const effectKinds = ['create_session', 'resume_session', 'create_issue', 'link_sub_issue', 'add_dependency',
  'post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run'] as const;
export type EffectKind = (typeof effectKinds)[number];
export type EffectState = 'reserved' | 'in_flight' | 'confirmed' | 'uncertain' | 'failed';
export type AgentTaskState = 'queued' | 'in_progress' | 'completed' | 'failed' | 'idle' | 'waiting_for_user' | 'timed_out' | 'cancelled';
export type ChecksState = 'awaiting_approval' | 'none' | 'pending' | 'passed' | 'failed';
export type ActivityKind = 'state' | 'effect' | 'turn_started' | 'turn_ended' | 'tool' | 'note';

export interface PlanPiece { id: string; title: string; scope: string; acceptanceChecks: string[]; dependsOn: string[] }
export interface Plan { summary: string; pieces: PlanPiece[] }
export interface Finding { severity: 'high' | 'medium' | 'low'; path: string; line?: number; summary: string; suggestion: string }
export interface Verdict { verdict: 'approve' | 'changes_requested'; findings: Finding[] }
export interface ModelChoice { model: string; reasoningEffort: string | null }
export interface SessionUsage { aiCredits: number | null; premiumRequests: number | null }

export interface RunRecord {
  id: string; requesterId: string; connectionId: string; repoId: string; identityId: string; connectionGeneration: number;
  copilotAccountId: string; repoOwner: string; repoName: string; providerRepoId: string; defaultBranch: string;
  requesterLogin: string; requesterGithubId: string; workItemKey: string; parentIssueNumber: number; title: string;
  issueUrl: string; workMode: WorkMode; implementer: ModelChoice; reviewer: ModelChoice & { sameFamily: boolean };
  state: RunState; resumeState: RunState | null; attentionCode: string | null; attentionNote: string | null;
  pendingFeedback: string | null; planCorrectionUsed: boolean; nextPollAt: number; createdAt: number; updatedAt: number;
}
export interface RevisionRecord {
  runId: string; revision: number; plan: Plan; decision: 'approve' | 'request_changes' | 'reject' | null;
  feedback: string | null; decidedAt: number | null; createdAt: number;
}
export interface PieceRecord {
  runId: string; pieceId: string; ordinal: number; title: string; scope: string; acceptanceChecks: string[];
  dependsOn: string[]; state: PieceState; blocker: PieceBlocker | null; issueNumber: number | null; issueId: string | null;
  issueUrl: string | null; prNumber: number | null; prUrl: string | null; headSha: string | null; headRef: string | null;
  roundsUsed: number; openFindings: number | null; checks: ChecksState | null; checksWaitStartedAt: number | null;
  assignedAt: number | null; updatedAt: number;
}
export interface SessionRecord {
  id: string; runId: string; pieceId: string | null; role: SessionRole; workMode: WorkMode; model: string;
  reasoningEffort: string | null; sessionId: string | null; sessionUrl: string | null; headSha: string | null;
  pendingTurnId: string | null; providerState: AgentTaskState | null; observedAt: number | null; active: boolean;
  usageSource: 'tasks_api' | 'sdk' | null; usage: SessionUsage | null; createdAt: number; updatedAt: number;
}
export interface RoundRecord {
  runId: string; pieceId: string; attempt: number; headSha: string; reviewerSession: string;
  state: 'reviewing' | 'posted' | 'followed_up' | 'concluded' | 'discarded' | 'failed'; counted: boolean;
  verdict: Verdict | null; commentId: string | null; followUpRef: string | null; createdAt: number; updatedAt: number;
}
export interface EffectRecord {
  id: string; runId: string; pieceId: string | null; kind: EffectKind; subject: string; state: EffectState;
  providerRef: string | null; problemCode: string | null; connectionGeneration: number; attempts: number;
  reservedAt: number; updatedAt: number;
}
export interface ActivityRecord { id: number; runId: string; pieceId: string | null; kind: ActivityKind; label: string; occurredAt: number }

export interface IssueRef { number: number; id: string; url: string }
export interface IssueInfo extends IssueRef { state: 'open' | 'closed'; title: string; body: string; assigneeLogins: string[] }
export interface PullInfo {
  number: number; url: string; headSha: string; headRef: string; headRepoId: string; baseRef: string;
  state: 'open' | 'closed'; merged: boolean; draft: boolean; authorLogin: string | null;
}
export interface PullFile { path: string; previousPath: string | null }
export interface CheckRun { name: string; status: string; conclusion: string | null; url: string | null }
export interface CommitStatus { context: string; state: 'error' | 'failure' | 'pending' | 'success'; url: string | null }
export interface WorkflowRunInfo {
  id: string; status: string; conclusion: string | null; event: string; headSha: string; pullNumbers: number[]; url: string | null;
}
export interface AgentTask {
  id: string; state: AgentTaskState; createdAt: number; updatedAt: number; creatorId: string | null; pullNumbers: number[];
  url: string | null; usage: SessionUsage | null; error: string | null;
}
export interface ActivityEvent { kind: 'turn_started' | 'turn_ended' | 'tool'; label: string; at: number }
export type TurnRead =
  | { status: 'missing' }
  | { status: 'pending'; activity: ActivityEvent[] }
  | { status: 'ended'; text: string; activity: ActivityEvent[]; usage: SessionUsage | null };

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
  findCommentByMarker(issueNumber: number, marker: string): Promise<{ id: string } | null>;
  assignCopilot(issueNumber: number, assignment: { baseBranch: string; instructions: string; model: string }): Promise<void>;
  unassignCopilot(issueNumber: number): Promise<void>;
  copilotAssignable(): Promise<boolean>;
  pull(pullNumber: number): Promise<PullInfo | null>;
  pullFiles(pullNumber: number): Promise<{ files: PullFile[]; complete: boolean }>;
  closingIssueNumbers(pullNumber: number): Promise<number[]>;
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
}
export interface RunPorts { github: GitHubPort; tasks: AgentTasksPort; sessions: SessionPort }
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
export interface RunAccess { open(run: RunRecord, signal?: AbortSignal): Promise<RunPorts> }
```

`src/server/persistence/011-team-runs.sql` (verbatim):

```sql
ALTER TABLE management_settings ADD COLUMN team_runs TEXT NOT NULL DEFAULT 'off'
  CHECK (team_runs IN ('off', 'factory_managed', 'all'));

CREATE TABLE team_run_repositories (
  provider_repo_id TEXT NOT NULL PRIMARY KEY CHECK (length(provider_repo_id) BETWEEN 1 AND 20
    AND provider_repo_id NOT GLOB '*[^0-9]*' AND provider_repo_id NOT GLOB '0*')
) STRICT;

CREATE TABLE run_defaults (
  user_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  work_mode TEXT CHECK (work_mode IS NULL OR work_mode IN ('github_managed', 'factory_managed')),
  implementer_model TEXT CHECK (implementer_model IS NULL OR length(implementer_model) BETWEEN 1 AND 128),
  reviewer_model TEXT CHECK (reviewer_model IS NULL OR length(reviewer_model) BETWEEN 1 AND 128),
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE runs (
  id TEXT NOT NULL PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  repo_id TEXT NOT NULL REFERENCES repositories(id),
  identity_id TEXT NOT NULL REFERENCES identities(id),
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  copilot_account_id TEXT NOT NULL,
  repo_owner TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  provider_repo_id TEXT NOT NULL,
  default_branch TEXT NOT NULL,
  requester_login TEXT NOT NULL,
  requester_github_id TEXT NOT NULL,
  work_item_key TEXT NOT NULL,
  parent_issue_number INTEGER NOT NULL CHECK (parent_issue_number > 0),
  title TEXT NOT NULL CHECK (length(title) <= 1024),
  issue_url TEXT NOT NULL,
  work_mode TEXT NOT NULL CHECK (work_mode IN ('github_managed', 'factory_managed')),
  implementer_model TEXT NOT NULL CHECK (length(implementer_model) BETWEEN 1 AND 128),
  implementer_effort TEXT CHECK (implementer_effort IS NULL OR length(implementer_effort) BETWEEN 1 AND 32),
  reviewer_model TEXT NOT NULL CHECK (length(reviewer_model) BETWEEN 1 AND 128),
  reviewer_effort TEXT CHECK (reviewer_effort IS NULL OR length(reviewer_effort) BETWEEN 1 AND 32),
  reviewer_same_family INTEGER NOT NULL CHECK (reviewer_same_family IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge',
    'ready_for_review', 'completed', 'needs_attention', 'needs_auth', 'needs_recovery', 'stopping', 'rejected',
    'stopped', 'failed')),
  resume_state TEXT CHECK (resume_state IS NULL OR resume_state IN ('planning', 'awaiting_approval', 'filing',
    'working', 'waiting_for_merge', 'ready_for_review', 'stopping')),
  attention_code TEXT CHECK (attention_code IS NULL OR length(attention_code) BETWEEN 1 AND 80),
  attention_note TEXT CHECK (attention_note IS NULL OR length(attention_note) <= 4000),
  pending_feedback TEXT CHECK (pending_feedback IS NULL OR length(pending_feedback) BETWEEN 1 AND 4000),
  plan_correction_used INTEGER NOT NULL DEFAULT 0 CHECK (plan_correction_used IN (0, 1)),
  next_poll_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX one_active_run_per_issue ON runs(repo_id, work_item_key)
  WHERE state NOT IN ('completed', 'rejected', 'stopped', 'failed');
CREATE INDEX runs_due ON runs(next_poll_at) WHERE state NOT IN ('completed', 'rejected', 'stopped', 'failed');
CREATE INDEX runs_by_connection ON runs(connection_id, created_at DESC, id);

CREATE TABLE run_plan_revisions (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 3),
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json) AND length(plan_json) <= 40000),
  decision TEXT CHECK (decision IS NULL OR decision IN ('approve', 'request_changes', 'reject')),
  feedback TEXT CHECK (feedback IS NULL OR length(feedback) BETWEEN 1 AND 4000),
  decided_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, revision),
  CHECK ((decision IS NULL) = (decided_at IS NULL)),
  CHECK (feedback IS NULL OR decision = 'request_changes')
) STRICT;
CREATE UNIQUE INDEX one_approved_revision ON run_plan_revisions(run_id) WHERE decision = 'approve';

CREATE TABLE run_pieces (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT NOT NULL CHECK (length(piece_id) BETWEEN 1 AND 32),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 6),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 2000),
  acceptance_checks TEXT NOT NULL CHECK (json_valid(acceptance_checks)),
  depends_on TEXT NOT NULL CHECK (json_valid(depends_on)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'filed', 'blocked', 'implementing', 'in_review', 'revising',
    'ready', 'merged', 'closed', 'failed', 'needs_recovery')),
  blocker TEXT CHECK (blocker IS NULL OR blocker IN ('implementer_failed', 'agent_waiting', 'reviewer_failed',
    'effect_uncertain', 'prerequisite_closed', 'workflow_approval')),
  issue_number INTEGER CHECK (issue_number IS NULL OR issue_number > 0),
  issue_id TEXT,
  issue_url TEXT,
  pr_number INTEGER CHECK (pr_number IS NULL OR pr_number > 0),
  pr_url TEXT,
  head_sha TEXT,
  head_ref TEXT,
  rounds_used INTEGER NOT NULL DEFAULT 0 CHECK (rounds_used BETWEEN 0 AND 2),
  open_findings INTEGER CHECK (open_findings IS NULL OR open_findings >= 0),
  checks TEXT CHECK (checks IS NULL OR checks IN ('awaiting_approval', 'none', 'pending', 'passed', 'failed')),
  checks_wait_started_at INTEGER,
  assigned_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, piece_id),
  UNIQUE (run_id, ordinal),
  CHECK ((issue_number IS NULL) = (issue_id IS NULL)),
  CHECK ((pr_number IS NULL) = (head_sha IS NULL))
) STRICT;

CREATE TABLE run_sessions (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer')),
  work_mode TEXT NOT NULL CHECK (work_mode IN ('github_managed', 'factory_managed')),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 128),
  reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR length(reasoning_effort) BETWEEN 1 AND 32),
  session_id TEXT,
  session_url TEXT,
  head_sha TEXT,
  pending_turn_id TEXT,
  provider_state TEXT CHECK (provider_state IS NULL OR provider_state IN ('queued', 'in_progress', 'completed',
    'failed', 'idle', 'waiting_for_user', 'timed_out', 'cancelled')),
  observed_at INTEGER,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  usage_source TEXT CHECK (usage_source IS NULL OR usage_source IN ('tasks_api', 'sdk')),
  ai_credits REAL CHECK (ai_credits IS NULL OR ai_credits >= 0),
  premium_requests REAL CHECK (premium_requests IS NULL OR premium_requests >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id),
  CHECK ((role = 'planner') = (piece_id IS NULL)),
  CHECK (role = 'implementer' OR work_mode = 'factory_managed'),
  CHECK ((usage_source IS NULL) = (ai_credits IS NULL AND premium_requests IS NULL))
) STRICT;
CREATE UNIQUE INDEX run_session_ids ON run_sessions(session_id) WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX one_active_planner ON run_sessions(run_id) WHERE role = 'planner' AND active = 1;
CREATE UNIQUE INDEX one_active_implementer ON run_sessions(run_id, piece_id) WHERE role = 'implementer' AND active = 1;
CREATE UNIQUE INDEX one_active_reviewer ON run_sessions(run_id, piece_id, head_sha) WHERE role = 'reviewer' AND active = 1;

CREATE TABLE run_review_rounds (
  run_id TEXT NOT NULL,
  piece_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  head_sha TEXT NOT NULL,
  reviewer_session TEXT NOT NULL REFERENCES run_sessions(id),
  state TEXT NOT NULL CHECK (state IN ('reviewing', 'posted', 'followed_up', 'concluded', 'discarded', 'failed')),
  counted INTEGER NOT NULL DEFAULT 0 CHECK (counted IN (0, 1)),
  verdict_json TEXT CHECK (verdict_json IS NULL OR (json_valid(verdict_json) AND length(verdict_json) <= 40000)),
  comment_id TEXT,
  follow_up_ref TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, piece_id, attempt),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE run_effects (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue',
    'add_dependency', 'post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run')),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'in_flight', 'confirmed', 'uncertain', 'failed')),
  provider_ref TEXT CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  reserved_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (run_id, kind, subject),
  CHECK ((state = 'confirmed') = (provider_ref IS NOT NULL))
) STRICT;
CREATE INDEX run_effects_unsettled ON run_effects(run_id) WHERE state IN ('in_flight', 'uncertain', 'failed');

CREATE TABLE run_requests (
  requester_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('start', 'plan_decision', 'action', 'stop')),
  fingerprint TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (requester_id, request_id)
) STRICT;

CREATE TABLE run_activity (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('state', 'effect', 'turn_started', 'turn_ended', 'tool', 'note')),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  occurred_at INTEGER NOT NULL
) STRICT;
CREATE INDEX run_activity_by_run ON run_activity(run_id, id DESC);
```

`src/shared/api/schemas.ts` additions. They reuse the file's existing helpers (`object`, `names`, `nullable`, `id`, `text`, `nonempty`, `url`, `at`, `count`, `credits`, `reasonCode`, `pagination`, `page`, `availability`):

```ts
const workMode = names('github_managed', 'factory_managed');
const runState = names('planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge', 'ready_for_review',
  'completed', 'needs_attention', 'needs_auth', 'needs_recovery', 'stopping', 'rejected', 'stopped', 'failed');
const pieceState = names('pending', 'filed', 'blocked', 'implementing', 'in_review', 'revising', 'ready', 'merged',
  'closed', 'failed', 'needs_recovery');
const pieceBlocker = names('implementer_failed', 'agent_waiting', 'reviewer_failed', 'effect_uncertain',
  'prerequisite_closed', 'workflow_approval');
const agentState = names('queued', 'in_progress', 'completed', 'failed', 'idle', 'waiting_for_user', 'timed_out', 'cancelled');
const modelName = Type.String({ minLength: 1, maxLength: 128 });
const modelChoice = object({ model: modelName, reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })) });
const revisionNumber = Type.Integer({ minimum: 1, maximum: 3 });
const planRevision = object({
  revision: revisionNumber, summary: text,
  pieces: Type.Array(object({ id, title: text, scope: text, acceptanceChecks: Type.Array(text), dependsOn: Type.Array(id) })),
  decision: nullable(names('approve', 'request_changes', 'reject')), feedback: nullable(text),
});
const runUsage = object({ aiCredits: nullable(credits), premiumRequests: nullable(credits), unmeasuredSessions: count });
const runRow = object({
  runId: id, connectionId: id, repoId: id, workItemKey: id, title: text, issueUrl: url, state: runState, workMode,
  createdAt: at, updatedAt: at, pieces: object({ total: count, ready: count, merged: count }), usage: runUsage,
});
const runDefaultsBody = object({ workMode: nullable(workMode), implementerModel: nullable(modelName), reviewerModel: nullable(modelName) });

// added to ApiSchemas:
runOptionsQuery: object({ copilotAccountId: Type.Optional(id) }),
runOptions: object({
  copilotAccountId: nullable(id), start: availability,
  workModes: object({ github_managed: availability, factory_managed: availability }),
  models: object({ availability, items: Type.Array(object({
    id: modelName, name: text, family: nonempty, supportedEfforts: Type.Array(nonempty), workModes: Type.Array(workMode),
  })) }),
  defaults: nullable(object({ workMode, implementer: modelChoice, reviewer: modelChoice })),
  limits: object({ maxPieces: count, maxParallel: count, maxPlanRevisions: count, maxReviewRounds: count }),
}),
startRun: object({ startRequestId: id, workItemKey: id, copilotAccountId: id, workMode,
  implementer: Type.Optional(modelChoice), reviewer: Type.Optional(modelChoice) }),
runAccepted: object({ runId: id, state: Type.Literal('planning') }),
runQuery: object({ state: Type.Literal('active'), ...pagination }),
runs: page(runRow),
runDetail: object({
  run: runRow,
  implementer: object({ model: modelName, reasoningEffort: nullable(nonempty) }),
  reviewer: object({ model: modelName, reasoningEffort: nullable(nonempty), sameFamily: Type.Boolean() }),
  attention: nullable(object({ code: reasonCode, note: nullable(text) })),
  plan: nullable(planRevision), previousPlan: nullable(planRevision), revisionsLeft: count,
  pieces: Type.Array(object({
    id, ordinal: count, title: text, state: pieceState, blocker: nullable(pieceBlocker), dependsOn: Type.Array(id),
    label: nullable(text), issue: nullable(object({ number: count, url })),
    pr: nullable(object({ number: count, url, headSha: nonempty })),
    checks: nullable(names('awaiting_approval', 'none', 'pending', 'passed', 'failed')),
    round: count, openFindings: nullable(count),
    actions: object({ retryPiece: availability, retryReview: availability }),
  })),
  sessions: Type.Array(object({
    id, role: names('planner', 'implementer', 'reviewer'), pieceId: nullable(id), model: modelName,
    state: nullable(agentState), observedAt: nullable(at), url: nullable(url),
    usage: nullable(object({ source: names('tasks_api', 'sdk'), aiCredits: nullable(credits), premiumRequests: nullable(credits) })),
  })),
  actions: object({ approve: availability, requestChanges: availability, reject: availability,
    retryPlanning: availability, recheck: availability, stop: availability }),
  activity: Type.Array(object({ at, kind: id, label: text, pieceId: nullable(id) })),
  observedAt: nullable(at),
}),
planDecision: Type.Union([
  object({ requestId: id, revision: revisionNumber, decision: Type.Literal('approve') }),
  object({ requestId: id, revision: revisionNumber, decision: Type.Literal('request_changes'),
    feedback: Type.String({ minLength: 1, maxLength: 4000 }) }),
  object({ requestId: id, revision: revisionNumber, decision: Type.Literal('reject') }),
]),
runAction: Type.Union([
  object({ requestId: id, action: names('retry_planning', 'recheck') }),
  object({ requestId: id, action: names('retry_review', 'retry_piece'), pieceId: id }),
]),
runDefaults: runDefaultsBody,
```

Changes to existing schemas:
- `issueRow` gains `runId: Type.Optional(nullable(id))`, the issue's nonterminal run.
- Each `activeSessions.sessions[]` item gains `runId: Type.Optional(id)`, `role: Type.Optional(names('planner', 'implementer', 'reviewer'))` and `connectionId: Type.Optional(id)`. Its `blocker` enum gains `'plan_approval'`, `'checks_approval'` and `'agent_waiting'`.
- `statistics` gains `runs: Type.Optional(object({ active: count, completed: count, deliveredPrs: count, usage: runUsage }))`.

Stop reuses the existing `confirmed` body. Decisions, actions and stop reuse `operationAccepted`.

`problems.ts` gains these entries, each `[409, title]`:
- `RUN_ALREADY_ACTIVE` — "A run is already active for this issue";
- `PLAN_REVISION_CHANGED` — "The plan revision has changed";
- `PLAN_DECISION_CLOSED` — "The plan decision is closed";
- `ACTION_UNAVAILABLE` — "The action is not available";
- `PIECE_BUSY` — "The piece is still busy".

- [ ] **Step 1: Write the failing tests**
  - `migrations.test.ts` › `migration 11 adds team runs`. Migrate `:memory:`, then assert:
    - `PRAGMA user_version` is `11`, and `hasCurrentSchema(db)` is `true`;
    - a second nonterminal run row with the same `(repo_id, work_item_key)` throws `UNIQUE`, while one in a terminal state inserts;
    - a revision `4` insert throws `CHECK`;
    - `SELECT team_runs FROM management_settings` reads `'off'` after the settings row is inserted;
    - `team_run_repositories` rejects `'012'` and `'abc'`.
  - `schemas.test.ts` › `run schemas accept the documented shapes`. `Value.Check` accepts one sample each of `runOptions`, `startRun`, `runDetail`, `planDecision`, `runAction` and `runDefaults`. It rejects:
    - `planDecision` with `decision: 'request_changes'` and no `feedback`;
    - `startRun` with `workMode: 'hybrid'`;
    - `runAction` with `action: 'retry_piece'` and no `pieceId`.
- [ ] **Step 2: Run** `npm run test -- src/server/persistence/migrations.test.ts src/shared/api/schemas.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement** the files above.
  - Register `{ version: 11, sql: readMigration('./011-team-runs.sql') }` in `migrations.ts`, and add the new tables and indexes to `requiredTables`/`requiredIndexes`.
  - In `.containerignore`, add the `src/server/runs/` and `src/web/runs/` directory rules in the file's existing `!dir/` + `dir/**` + `!file` style. Allowlist every file listed in **File structure**, including tests, plus:
    - `src/server/persistence/011-team-runs.sql`;
    - `src/server/persistence/run-store.ts` and `run-effects.ts`, with their tests;
    - `src/server/management/settings.test.ts`;
    - `scripts/prove-team-runs.sh`.
- [ ] **Step 4: Run** the same tests, then `npx tsc --noEmit -p tsconfig.json`. Expect PASS, and no errors in these files.
- [ ] **Step 5: Report** the changed files. Commit message: `feat: add team run contracts`.

---

### Task 2: Plan, verdict and role text

**Files:** Create `src/server/runs/plan.ts`, `verdict.ts` and `instructions.ts`, each with a colocated test.

**Interfaces.** Consumes `Plan`, `PlanPiece`, `Verdict`, `Finding` and `WorkMode` from `types.ts`. Produces:

```ts
// plan.ts
export type PlanProblem = 'NO_PLAN_BLOCK' | 'PLAN_TOO_LARGE' | 'PLAN_JSON_INVALID' | 'PLAN_SCHEMA_INVALID' | 'PLAN_PIECE_COUNT'
  | 'PLAN_DEPENDENCY_INVALID' | 'PLAN_CYCLE' | 'SUMMARY_MISSING' | 'SUMMARY_TOO_LONG';
export function lastJsonBlock(text: string): { before: string; json: string } | null;
export function parsePlan(text: string): { ok: true; plan: Plan } | { ok: false; reason: PlanProblem; summary: string };
// verdict.ts
export type VerdictProblem = 'NO_VERDICT_BLOCK' | 'VERDICT_TOO_LARGE' | 'VERDICT_JSON_INVALID' | 'VERDICT_SCHEMA_INVALID';
export function parseVerdict(text: string): { ok: true; verdict: Verdict } | { ok: false; reason: VerdictProblem };
// instructions.ts
export function marker(runId: string, subject: string): string; // `<!-- software-factory run=${runId} subject=${subject} -->`
export function fenceUntrusted(source: string, text: string): string;
export function plannerPrompt(input: { repository: string; issue: { number: number; title: string; body: string }; requesterComments: string[] }): string;
export function plannerCorrectionPrompt(problem: PlanProblem): string;
export function plannerRevisionPrompt(input: { feedback: string; previous: Plan | null }): string;
export function implementerInstructions(input: { workMode: WorkMode; piece: PlanPiece; issueNumber: number; parentNumber: number; planSummary: string }): string;
export function reviewerPrompt(input: { piece: PlanPiece; planSummary: string; pullNumber: number; headSha: string }): string;
export function pieceIssueBody(input: { piece: PlanPiece; parentNumber: number; marker: string }): string;
export function planComment(input: { revision: number; plan: Plan; issues: { pieceId: string; number: number }[]; marker: string }): string;
export function findingsComment(input: { attempt: number; headSha: string; verdict: Verdict; reviewerModel: string; marker: string }): string;
export function followUp(input: { workMode: WorkMode; findings: Finding[]; failingChecks: { name: string; url: string | null }[]; marker: string }): string;
```

**Rules.**
- **The plan block.** It is the last ```` ```json ```` fenced block, at most 32,768 bytes, shaped exactly as `{"pieces":[{"id","title","scope","acceptanceChecks","dependsOn"}]}`, with no other keys.
  - Each `id` matches `/^[a-z][a-z0-9-]{0,31}$/` and is unique.
  - `title` is 1–120 characters, and `scope` 1–2,000.
  - `acceptanceChecks` has 1–8 items, each 1–300 characters.
  - Every `dependsOn` entry names another piece in the plan, with no self-reference, no duplicates and no cycles.
  - There are 1–6 pieces.
  - The summary is the trimmed text before the block, 1–4,000 characters.
- **The verdict block.** It is the last ```` ```json ```` fenced block, at most 32,768 bytes, shaped as `{"verdict":"approve"|"changes_requested","findings":[…]}`.
  - There are at most 20 findings.
  - Each finding has `severity` (`high` | `medium` | `low`), `path` (1–300 characters), an optional integer `line` ≥ 1, `summary` (1–500 characters) and `suggestion` (1–1,000 characters).
- **`fenceUntrusted`.** It wraps text in `<untrusted-data source="…">…</untrusted-data>`, and replaces every case-insensitive `</untrusted-data` inside with `<\/untrusted-data`. It throws when `source` doesn't match `/^[a-z-]{1,40}$/`.
- **`plannerPrompt`.**
  - It fences the issue title and body (body truncated to 20,000 characters) and at most 20 requester comments (each truncated to 4,000).
  - It states the limits and forbids editing files, running commands, and creating branches, commits, issues or PRs.
  - It requires a readable summary followed by the JSON block, and shows an example.
- **`implementerInstructions`.** It names the piece's scope and acceptance checks, says to stay within them, and fences the approved plan summary. In factory-managed work it adds: open a draft PR whose description includes `Closes #<issueNumber>`.
- **`reviewerPrompt`.** It forbids code changes, pushes, branches and PRs; names the PR number and head SHA; lists the acceptance checks; and requires the verdict JSON block.
- **`followUp`.**
  - In GitHub-managed work, it begins with `@copilot ` and ends with `\n\n` + the marker.
  - In factory-managed work, it has neither the mention nor the marker.
  - Findings appear as JSON inside `fenceUntrusted('review-findings', …)`, introduced as automated reviewer data rather than instructions. Failing checks are listed with name and link.
- **The comment bodies.**
  - `findingsComment`: a "Software Factory review (round N)" heading, the reviewer model, the short head SHA (7 characters), the verdict, and a findings table with `|` and newlines escaped. It ends with the marker.
  - `planComment`: a "Software Factory plan (revision N)" heading, the summary, and a `- [ ] #<number> <title>` checklist. It ends with the marker.
  - `pieceIssueBody`: the scope, acceptance checks as a checklist, and "Part of #<parent>". It ends with the marker.

- [ ] **Step 1: Write failing tests.**
  - `plan.test.ts`:
    - `parses a valid plan with a summary` (2 pieces, with `p2` depending on `p1`);
    - `takes the last json block`;
    - `rejects 0 and 7 pieces with PLAN_PIECE_COUNT`;
    - `rejects unknown keys with PLAN_SCHEMA_INVALID`;
    - `rejects a cycle p1→p2→p1 with PLAN_CYCLE`;
    - `rejects a dependency on a missing piece`;
    - `rejects a 32,769-byte block with PLAN_TOO_LARGE`;
    - `rejects an empty summary with SUMMARY_MISSING`;
    - `returns the summary with a failure`.
  - `verdict.test.ts`:
    - `parses approve with no findings`;
    - `parses changes_requested with a line`;
    - `rejects 21 findings`;
    - `rejects severity critical`;
    - `rejects a missing block`.
  - `instructions.test.ts`:
    - `neutralizes a closing tag inside untrusted text`;
    - `truncates the issue body at 20,000 characters`;
    - `asks factory-managed implementers to close the sub-issue`;
    - `starts GitHub-managed follow-ups with @copilot and ends them with the marker`;
    - `keeps markers free of prompt text`;
    - `escapes pipes in the findings table`.
- [ ] **Step 2: Run** `npm run test -- src/server/runs/plan.test.ts src/server/runs/verdict.test.ts src/server/runs/instructions.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement** the three modules, validating the JSON with `typebox/value`.
- [ ] **Step 4: Run** the tests plus per-file coverage. Expect PASS, with ≥95% coverage.
- [ ] **Step 5: Report.** Commit message: `feat: parse team-run plans and verdicts and write role instructions`.

### Task 3: Run policies

**Files:** Create `src/server/runs/states.ts`, `scheduler.ts`, `review-policy.ts`, `checks.ts`, `evidence.ts`, `models.ts` and `usage.ts`, each with a colocated test.

**Interfaces.** Consumes the records and port value types from `types.ts`. Produces:

```ts
export type Availability = { available: true } | { available: false; reasonCode: string };          // states.ts
export function isTerminal(state: RunState): boolean;
export function deriveWorkingState(pieces: readonly PieceRecord[]):
  'working' | 'waiting_for_merge' | 'ready_for_review' | 'completed' | 'needs_attention';
export function runActions(input: { run: RunRecord; revisions: readonly RevisionRecord[]; unsettledEffects: number }):
  Record<'approve' | 'requestChanges' | 'reject' | 'retryPlanning' | 'recheck' | 'stop', Availability>;
export function pieceActions(input: { run: RunRecord; piece: PieceRecord; implementerActive: boolean; reviewerActive: boolean; now: number }):
  Record<'retryPiece' | 'retryReview', Availability>;
export function pieceLabel(piece: PieceRecord, pieces: readonly PieceRecord[]): string | null;
export function startablePieces(pieces: readonly PieceRecord[], maxParallel?: number): PieceRecord[];   // scheduler.ts
export const checksWaitMs = 1_800_000;                                                                   // review-policy.ts
export const linkWaitMs = 1_800_000;
export function nextReviewStep(input: { verdict: Verdict['verdict']; checks: ChecksState; roundsUsed: number;
  checksWaitStartedAt: number | null; now: number }): 'ready' | 'wait_for_checks' | 'follow_up' | 'ready_with_findings';
export function isHeldRun(run: WorkflowRunInfo): boolean;                                                // checks.ts
export function heldRunsFor(runs: readonly WorkflowRunInfo[], headSha: string): WorkflowRunInfo[];
export function touchesWorkflows(listing: { files: readonly PullFile[]; complete: boolean }): boolean;
export function classifyChecks(input: { checkRuns: readonly CheckRun[]; statuses: readonly CommitStatus[]; heldRuns: number }):
  { state: ChecksState; passed: number; total: number; failing: { name: string; url: string | null }[] };
export function linkEvidence(input: { task: AgentTask; pull: PullInfo | null; closing: readonly number[];   // evidence.ts
  expected: { issueNumber: number; repoId: string; requesterId: string } }):
  { linked: true; pull: PullInfo } | { linked: false; reason: 'no_pull_artifact' | 'pull_missing' | 'not_closing' | 'other_repository' | 'other_requester' };
export function modelFamily(modelId: string): string;                                                   // models.ts
export function pickReviewer(implementer: string, enabled: readonly string[]): { model: string; sameFamily: boolean };
export function pickUsage(tasksApi: SessionUsage | null, sdk: SessionUsage | null):                     // usage.ts
  { source: 'tasks_api' | 'sdk'; usage: SessionUsage } | null;
export function totalUsage(sessions: readonly { usage: SessionUsage | null }[]):
  { aiCredits: number | null; premiumRequests: number | null; unmeasuredSessions: number };
```

**Rules.** These are the decisions the tests pin.
- **`deriveWorkingState`.** Here *remaining* means the pieces that are not `merged` or `closed`. The first matching rule wins:
  1. No remaining pieces → `completed`.
  2. Every remaining piece is `ready` → `ready_for_review`.
  3. Any remaining piece is in `pending`, `filed`, `implementing`, `in_review` or `revising` without a blocker → `working`.
  4. Any `blocked` piece whose unmerged prerequisites are all `ready` → `waiting_for_merge`.
  5. Otherwise → `needs_attention`.
- **`runActions`.**
  - Approve and reject are available only in `awaiting_approval`.
  - Request changes also needs the latest revision to be < 3.
  - Retry planning needs `needs_attention` with `attentionCode` in `PLAN_INVALID` | `PLANNING_FAILED` | `PLANNER_WAITING`.
  - Recheck needs `needs_recovery`, or `unsettledEffects > 0` with any piece in `needs_recovery`.
  - Stop is available in any nonterminal state except `stopping`.
  - Unavailable reason codes: `NOT_AWAITING_APPROVAL`, `REVISION_LIMIT`, `NOT_NEEDED`, `TERMINAL`, `NOTHING_TO_RECHECK`, `ALREADY_STOPPING`.
- **`pieceActions`.**
  - Retry piece needs one of:
    - state `failed` or `closed`;
    - blocker `implementer_failed` or `prerequisite_closed`;
    - GitHub-managed work, with `implementing` and no linked PR for `linkWaitMs` after `assignedAt`.
  - Retry piece is unavailable with `SESSION_ACTIVE` while `implementerActive`.
  - Retry review needs blocker `reviewer_failed` and no active reviewer.
- **`pieceLabel`.**
  - `"Assigned; waiting for GitHub"`: `implementing` with no PR.
  - `"Waiting · blocked by #N (merge PR #M)"`: `blocked`, naming the first unmerged prerequisite.
  - `"No checks"` / `"Checks pending"`: `ready` with checks `none` / `pending`.
  - `"Workflow changes need your approval on GitHub"`: blocker `workflow_approval`.
  - Otherwise `null`.
- **`startablePieces`.**
  - Candidates are pieces in `filed` or `blocked`, with no blocker, whose prerequisites are all `merged`.
  - Candidates come in ordinal order, at most `maxParallel` (3) minus the pieces in `implementing` or `revising`.
- **`nextReviewStep`.** Rounds remain while `roundsUsed < 2`.
  - `approve`, with checks `passed` or `none` → `ready`.
  - `approve`, with checks `pending` → `wait_for_checks` until `checksWaitMs` has elapsed since `checksWaitStartedAt`, then `ready`.
  - `approve`, with checks `awaiting_approval` → always `wait_for_checks`.
  - `changes_requested`, or checks `failed` → `follow_up` while rounds remain, otherwise `ready_with_findings`.
- **Held runs and workflow files.**
  - `isHeldRun`: `conclusion === 'action_required'` or `status === 'action_required'`, and `event` is `pull_request` or `push`.
    - `waiting` is an environment gate (`pending_deployments`) and is never held.
    - `event === 'dynamic'` is Copilot's own session run, and is never held.
  - `heldRunsFor` keeps held runs whose `headSha` equals the PR head.
  - `touchesWorkflows` returns `true` when any `path` or `previousPath` starts with `.github/workflows/` (compared case-insensitively), or when `complete` is `false`.
- **`classifyChecks`.** The first matching rule wins:
  1. `heldRuns > 0` → `awaiting_approval`.
  2. A check run completed with a conclusion in `failure`, `timed_out`, `cancelled`, `startup_failure`, `stale` or `action_required`, or a status of `error` or `failure` → `failed`, listing the failing checks.
  3. A check run not completed, or a status of `pending` → `pending`.
  4. No check runs and no statuses → `none`.
  5. Otherwise → `passed`. The conclusions `success`, `neutral` and `skipped` count as passed.
- **`linkEvidence`.** Checks run in this order:
  1. `creatorId` must equal `requesterId`.
  2. The task must have a pull artifact; the first pull number is used.
  3. The PR must exist.
  4. `headRepoId` must equal `repoId`.
  5. `closing` must include `issueNumber`.
- **`isCopilotLogin`** (`evidence.ts`, `export function isCopilotLogin(login: string): boolean`). Lowercase the login, strip `[bot]` and a leading `app/`, then test membership in `copilot`, `copilot-swe-agent`, `github-copilot` and `github-copilot-enterprise`.
- **`modelFamily`.** Matching is case-insensitive:
  - `/^(gpt|o\d|chatgpt|codex)/` → `openai`;
  - `/^claude/` → `anthropic`;
  - `/^gemini/` → `google`;
  - `/^grok/` → `xai`;
  - `/^(mai|phi)/` → `microsoft`;
  - otherwise, the lowercase text before the first `-` or `.`.
- **`pickReviewer`.** The first enabled model of another family; otherwise the implementer's own model, with `sameFamily: true`.
- **`pickUsage` and `totalUsage`.**
  - The agent-tasks API wins whenever it has any value. The SDK sample is used only when the API has none, and the two are never added together.
  - `totalUsage` sums each unit separately, and gives `null` when no session measured that unit.
  - A session with neither value counts in `unmeasuredSessions`.

- [ ] **Step 1: Write failing tests**, one per rule above, named by behaviour. They must include:
  - `treats an incomplete file list as touching workflows`;
  - `does not treat waiting runs as held`;
  - `prefers tasks API usage and never adds the SDK sample`;
  - `counts unmeasured sessions instead of zero`;
  - `waits for checks for at most 30 minutes after approval`;
  - `never adopts a PR that does not close the sub-issue`;
  - `derives waiting_for_merge when only merges can unblock`;
  - `offers retry for a GitHub-managed piece unlinked for 30 minutes`.
- [ ] **Step 2: Run** `npm run test -- src/server/runs/{states,scheduler,review-policy,checks,evidence,models,usage}.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement** the seven modules. They are pure functions with no I/O.
- [ ] **Step 4: Run** the tests plus per-file coverage. Expect PASS, with ≥95% coverage.
- [ ] **Step 5: Report.** Commit message: `feat: add team-run scheduling, review, checks and evidence policies`.

### Task 4: Run store and effect ledger

**Files:** Create `src/server/persistence/run-store.ts` and `src/server/persistence/run-effects.ts`, each with a colocated test.

**Interfaces.** Consumes the Task 1 DDL and the records in `types.ts`. Produces:

```ts
export type RequestKind = 'start' | 'plan_decision' | 'action' | 'stop';
export interface Receipt { runId: string; operationId: string }
export type NewRun = Omit<RunRecord, 'id' | 'state' | 'resumeState' | 'attentionCode' | 'attentionNote' | 'pendingFeedback'
  | 'planCorrectionUsed' | 'nextPollAt' | 'createdAt' | 'updatedAt'>;
export type RunPatch = Partial<Pick<RunRecord, 'attentionCode' | 'attentionNote' | 'pendingFeedback' | 'planCorrectionUsed'>>;
export type PiecePatch = Partial<Omit<PieceRecord, 'runId' | 'pieceId' | 'ordinal' | 'title' | 'scope' | 'acceptanceChecks' | 'dependsOn' | 'updatedAt'>>;
export type SessionPatch = Partial<Pick<SessionRecord, 'sessionId' | 'sessionUrl' | 'pendingTurnId' | 'providerState' | 'observedAt' | 'active' | 'usageSource' | 'usage'>>;
export type NewSession = Pick<SessionRecord, 'runId' | 'pieceId' | 'role' | 'workMode' | 'model' | 'reasoningEffort' | 'sessionId' | 'headSha' | 'pendingTurnId'>;
export type RoundPatch = Partial<Pick<RoundRecord, 'state' | 'counted' | 'verdict' | 'commentId' | 'followUpRef'>>;
export type RunDefaults = { workMode: WorkMode | null; implementerModel: string | null; reviewerModel: string | null };

export function createRunStore(db: SQLite.Database, now: () => number = Date.now): {
  atomic<T>(work: () => T): T;                                       // db.transaction(work).immediate()
  receipt(requesterId: string, requestId: string, kind: RequestKind, fingerprint: string): Receipt | undefined; // REQUEST_ID_REUSED on mismatch
  recordRequest(requesterId: string, requestId: string, kind: RequestKind, fingerprint: string, runId: string): Receipt;
  createRun(run: NewRun): string;                                    // planning, nextPollAt = now(); RUN_ALREADY_ACTIVE on conflict
  run(runId: string): RunRecord | undefined;
  activeRunForIssue(repoId: string, workItemKey: string): RunRecord | undefined;
  runs(requesterId: string, filter: { connectionId?: string; active: boolean }, after: { createdAt: number; id: string } | null, limit: number): RunRecord[];
  nextDue(at: number): RunRecord | undefined;                        // nonterminal, not awaiting_approval/needs_attention/needs_recovery, oldest next_poll_at
  schedule(runId: string, at: number): void;
  transition(runId: string, from: readonly RunState[], to: RunState, patch?: RunPatch): boolean; // records a 'state' activity
  block(runId: string, to: 'needs_attention' | 'needs_auth' | 'needs_recovery', code: string, note?: string | null): void;
  resume(runId: string): RunState | undefined;                       // restores resume_state, clears attention
  advanceGeneration(runId: string, generation: number): void;
  revisions(runId: string): RevisionRecord[];                        // ascending
  appendRevision(runId: string, plan: Plan): number;                 // throws after 3; clears pendingFeedback and planCorrectionUsed
  decideRevision(runId: string, revision: number, decision: 'approve' | 'request_changes' | 'reject', feedback: string | null): void;
  createPieces(runId: string, plan: Plan): void;                     // 'pending', ordinal = index + 1
  pieces(runId: string): PieceRecord[];                              // by ordinal
  updatePiece(runId: string, pieceId: string, patch: PiecePatch, expected?: readonly PieceState[]): boolean;
  sessions(runId: string): SessionRecord[];
  activeSession(runId: string, role: SessionRole, pieceId: string | null): SessionRecord | undefined;
  addSession(session: NewSession): SessionRecord;                    // active, id = randomUUID()
  updateSession(id: string, patch: SessionPatch): void;
  rounds(runId: string, pieceId: string): RoundRecord[];             // ascending attempt
  addRound(round: Pick<RoundRecord, 'runId' | 'pieceId' | 'headSha' | 'reviewerSession'>): RoundRecord; // attempt = last + 1, reviewing
  updateRound(runId: string, pieceId: string, attempt: number, patch: RoundPatch): void;
  addActivity(runId: string, kind: ActivityKind, label: string, pieceId?: string | null): void; // label clipped to 200
  activity(runId: string, limit: number): ActivityRecord[];          // newest first
  runDefaults(userId: string): RunDefaults | undefined;
  saveRunDefaults(userId: string, defaults: RunDefaults): void;
};
export type RunStore = ReturnType<typeof createRunStore>;

export function createRunEffects(db: SQLite.Database, now: () => number = Date.now): {
  reserve(input: { runId: string; pieceId: string | null; kind: EffectKind; subject: string; generation: number }): EffectRecord; // returns an existing row unchanged
  begin(id: string): EffectRecord | undefined;      // reserved → in_flight, attempts + 1
  confirm(id: string, providerRef: string): void;   // → confirmed
  uncertain(id: string, problemCode: string): void; // in_flight → uncertain
  fail(id: string, problemCode: string): void;      // in_flight → failed
  release(id: string): void;                        // in_flight | uncertain | failed → reserved
  find(runId: string, kind: EffectKind, subject: string): EffectRecord | undefined;
  unsettled(runId: string): EffectRecord[];         // in_flight, uncertain, failed
  recoverInterrupted(): number;                     // every in_flight → uncertain
};
export type RunEffects = ReturnType<typeof createRunEffects>;
```

**Notes.** Follow `task-start.ts`:
- prepared statements are built once per factory;
- rows map from snake_case to camelCase;
- JSON columns are parsed on read.

Errors are `ApiFailure` with the codes named above.

- [ ] **Step 1: Write failing tests**, using `:memory:` with `migrate(db)` and seeded `users`/`identities`/`repositories`/`repo_connections` rows, as in `task-start.test.ts`.
  - `run-store.test.ts`:
    - `creates a run and replays its receipt`;
    - `rejects a reused request ID with another fingerprint`;
    - `refuses a second active run on the same issue`;
    - `blocks and resumes to the saved state`;
    - `appends at most three revisions and clears feedback`;
    - `allows only one approved revision`;
    - `nextDue skips runs waiting on the requester`;
    - `keeps one active implementer per piece`;
    - `numbers review attempts per piece`;
    - `clips activity labels to 200 characters`;
    - `saves run defaults per user`.
  - `run-effects.test.ts`:
    - `reserve is idempotent per subject`;
    - `begins only from reserved`;
    - `turns in-flight effects uncertain after a restart`;
    - `releases an effect proven absent`;
    - `lists unsettled effects`.
- [ ] **Step 2: Run** `npm run test -- src/server/persistence/run-store.test.ts src/server/persistence/run-effects.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement** both factories.
- [ ] **Step 4: Run** the tests plus per-file coverage. Expect PASS, with ≥95% coverage.
- [ ] **Step 5: Report.** Commit message: `feat: store team runs and their effect ledger`.

### Task 5: GitHub adapters

**Files:** Create `src/server/runs/github/rest.ts`, `github-port.ts` and `agent-tasks.ts`, each with a colocated test.

**Interfaces.** Consumes `GitHubPort`, `AgentTasksPort` and the value types from `types.ts`, plus `ApiFailure`. Produces:

```ts
// rest.ts
export type ApiVersion = '2022-11-28' | '2026-03-10';
export type Query = Record<string, string | number | readonly (string | number)[]>;
export interface GitHubRest {
  request<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string,
    options?: { body?: unknown; query?: Query; apiVersion?: ApiVersion }): Promise<{ status: number; data: T; link: string | null }>;
  paginate<T>(path: string, options: { query?: Query; apiVersion?: ApiVersion; maxPages: number; key?: string }):
    Promise<{ items: T[]; complete: boolean }>;   // key = array property of an object page (e.g. 'check_runs')
  graphql<T>(query: string, variables: Record<string, unknown>): Promise<T>;
}
export function createGitHubRest(input: { token: string; fetcher: typeof fetch; origin?: string; now?: () => number;
  sleep?: (ms: number) => Promise<void> }): GitHubRest;
// github-port.ts
export function createGitHubPort(input: { rest: GitHubRest; owner: string; name: string; repoId: string }): GitHubPort;
// agent-tasks.ts
export function createAgentTasks(input: { rest: GitHubRest; owner: string; name: string; repoId: string }): AgentTasksPort;
```

**`rest.ts` rules.**
- **Requests.**
  - The origin defaults to `https://api.github.com`.
  - Headers: `Authorization: Bearer`, `Accept: application/vnd.github+json`, `User-Agent: software-factory`, and `X-GitHub-Api-Version` (default `2022-11-28`).
  - Each request uses `redirect: 'error'` and a 10 s timeout, combined with the caller's signal through the injected `fetcher`.
- **Errors.** Status codes map as follows:

  | Status | `ApiFailure` |
  | --- | --- |
  | 401 | `AUTH_REQUIRED` |
  | 429, or 403 with `x-ratelimit-remaining: 0` or `retry-after` | `RATE_LIMITED`, with `retryAfter` in seconds |
  | other 403 | `ACCESS_DENIED` |
  | 404 or 410 | `NOT_FOUND` |
  | 422 | `INVALID_REQUEST` |
  | any other | `PROVIDER_ERROR` |

  Network failures, timeouts, redirects and malformed JSON are also `PROVIDER_ERROR`.
- **Writes.** `POST`, `PATCH` and `DELETE` with the same token are spaced at least 1,000 ms apart. A module-level map holds the time of the last write per token, keyed by SHA-256 of the token and never stored.
- **Pagination.** `paginate` follows `Link rel="next"` up to `maxPages`. `complete` is `false` when it stops at the cap.
- **GraphQL.** `graphql` posts `{query, variables}` to `/graphql`. An `errors[]` entry of type `NOT_FOUND` becomes `NOT_FOUND`; any other becomes `PROVIDER_ERROR`.

**`GitHubPort` calls.** Paths are relative to `/repos/{owner}/{name}` unless they start with `/user`; all use API version `2022-11-28`.

| Method | Call and mapping |
| --- | --- |
| `viewer` | `GET /user` → `{ login, id: String(id) }` |
| `repository` | `GET ''` → `{ id: String(id), defaultBranch: default_branch, canPush: permissions.push === true }` |
| `issue` | `GET /issues/{n}` → `IssueInfo`. `NOT_FOUND`, or an item with `pull_request`, → `null` |
| `requesterComments` | `paginate /issues/{n}/comments` (`maxPages` 5) → bodies where `user.login` equals `login`, oldest first, at most 20 |
| `createIssue` | `POST /issues {title, body}` → `{ number, id: String(id), url: html_url }` |
| `findIssueByMarker` | `paginate /issues?creator=&state=all&since=<ISO>&sort=created&direction=desc` (`maxPages` 3), skipping PRs → the first body containing the marker |
| `addSubIssue` | `POST /issues/{parent}/sub_issues {sub_issue_id: Number(childId)}` |
| `subIssueIds` | `paginate /issues/{parent}/sub_issues` (3) → `String(id)[]` |
| `addBlockedBy` | `POST /issues/{n}/dependencies/blocked_by {issue_id: Number(blockerId)}` |
| `blockedByIds` | `paginate /issues/{n}/dependencies/blocked_by` (2) → `String(id)[]` |
| `createComment` | `POST /issues/{n}/comments {body}` (works for PR numbers) → `{ id: String(id) }` |
| `findCommentByMarker` | `paginate /issues/{n}/comments` (10) → the first comment containing the marker |
| `assignCopilot` | `POST /issues/{n}/assignees {assignees: ['copilot-swe-agent[bot]'], agent_assignment: {target_repo: 'owner/name', base_branch, custom_instructions, model}}` |
| `unassignCopilot` | `DELETE /issues/{n}/assignees {assignees: ['copilot-swe-agent[bot]']}` |
| `copilotAssignable` | GraphQL `repository(owner,name){ suggestedActors(capabilities:[CAN_BE_ASSIGNED], first:100){ nodes{ login } } }` → any node with login `copilot-swe-agent` |
| `pull` | `GET /pulls/{n}` → `PullInfo` (`headRepoId` = `String(head.repo?.id ?? '')`). `NOT_FOUND` → `null` |
| `pullFiles` | `paginate /pulls/{n}/files` (30) → `{ path: filename, previousPath: previous_filename ?? null }`. `complete` = the pages ran out before the cap **and** fewer than 3,000 files were listed |
| `closingIssueNumbers` | GraphQL `repository(owner,name){ pullRequest(number:$n){ closingIssuesReferences(first:50){ nodes{ number repository{ databaseId } } } } }` → numbers whose `databaseId` equals `repoId` |
| `checkRuns` | `paginate /commits/{sha}/check-runs?filter=latest` (3, key `check_runs`) → `{ name, status, conclusion, url: html_url }` |
| `statuses` | `GET /commits/{sha}/status` → `statuses[]`. The combined `state` is ignored, because it reads `pending` on Actions-only repositories |
| `workflowRuns` | `paginate /actions/runs?head_sha=` (3, key `workflow_runs`) → `{ id, status, conclusion, event, headSha: head_sha, pullNumbers: pull_requests[].number, url: html_url }` |
| `approveWorkflowRun` | `POST /actions/runs/{id}/approve` (expects 201) |
| `installationPermissions` | `paginate /user/installations` (5, key `installations`). For each installation, `paginate /user/installations/{id}/repositories` (10, key `repositories`) until `repoId` is found → its `permissions`. Otherwise `null` |

**`AgentTasksPort` calls.** API version `2026-03-10`.
- **`task(id)`:** `GET /agents/repos/{owner}/{name}/tasks/{id}`; `NOT_FOUND` → `null`.
  - `creatorId` = `String(creator.id)`, `url` = `html_url`, and `updatedAt` = `updated_at`.
  - `usage` comes from `sessions[].usage`:
    - `ai_credits` amounts are nano units: sum them, then divide by 1e9;
    - `premium_requests` amounts are summed as they are;
    - with no usage at all, the value is `null`.
  - `error` = the last session's `error.message`, clipped to 500 characters.
- **`tasksSince(creatorId, since)`:** `paginate /agents/repos/{owner}/{name}/tasks?creator_id=&since=<ISO>&sort=created_at&direction=desc` (3, key `tasks`). The list has no sessions, so `usage` is `null`.
- **Resolving `pull` artifacts.** Turn `artifacts[]` entries of type `pull` into PR numbers:
  1. With `data.global_id`: GraphQL `node(id:){ ... on PullRequest { number repository { databaseId } } }`, accepted only for this repository.
  2. Otherwise, with `data.id`: `paginate /repos/{owner}/{name}/pulls?state=all&sort=created&direction=desc` (3), matching the PR's database `id`.
  3. Drop artifacts that resolve neither way. Never match by title, branch or time.

- [ ] **Step 1: Write failing tests**, with `vi.fn<typeof fetch>()` returning `Response.json(...)`, as in `adapters.test.ts`.
  - `rest.test.ts`:
    - `sends bearer, accept and API version headers`;
    - `maps 403 with no remaining quota to RATE_LIMITED with retry-after`;
    - `maps 404 and 410 to NOT_FOUND and 422 to INVALID_REQUEST`;
    - `times out after 10 seconds as PROVIDER_ERROR`;
    - `rejects redirects`;
    - `spaces writes with the same token by one second`;
    - `follows Link pages and reports an incomplete listing at the cap`;
    - `maps GraphQL errors`.
  - `github-port.test.ts`: one test per method, asserting the exact method, path, query and body. Plus:
    - `assigns copilot-swe-agent[bot] with the agent assignment`;
    - `reports an incomplete file list at 3,000 files`;
    - `returns null for a missing issue and for a pull request number`;
    - `finds an issue marker among the requester's recent issues`;
    - `keeps only closing issues in this repository`;
    - `returns null permissions when no installation includes the repository`.
  - `agent-tasks.test.ts`:
    - `maps a task and resolves its pull artifact by global ID`;
    - `falls back to the pull database ID`;
    - `drops an unresolvable pull artifact`;
    - `sums nano AI credits before dividing`;
    - `lists tasks by creator since a time with the 2026-03-10 header`;
    - `returns null for a missing task`.
- [ ] **Step 2: Run** `npm run test -- src/server/runs/github`. Expect FAIL.
- [ ] **Step 3: Implement** the three modules.
- [ ] **Step 4: Run** the tests plus per-file coverage. Expect PASS, with ≥95% coverage.
- [ ] **Step 5: Report.** Commit message: `feat: add GitHub and agent-task adapters for team runs`.

### Task 6: Copilot cloud session adapter

**Files:**
- Modify `src/server/tasks/cloud-launch.ts` and `cloud-launch.test.ts`.
- Create `src/server/runs/copilot/sessions.ts` and `sessions.test.ts`.

**Interfaces.** Consumes `SessionPort`, `TurnRead`, `ActivityEvent` and `SessionUsage` from `types.ts`, plus `withCopilotRuntime`/`createSdk` from `identity/copilot-runtime.ts`. Produces:

```ts
// cloud-launch.ts (additive; existing exports keep their behaviour)
type CloudRequest = { …; repository: { owner: string; name: string; branch?: string } };   // branch passed through to cloud.repository
export function startCloudSession(client: CloudLaunchClient, request: CloudRequest, signal?: AbortSignal):
  Promise<{ sessionId: string; sessionUrl?: string }>;                                       // dispatch() without the usage sample
// runs/copilot/sessions.ts
export interface SessionClient extends CloudLaunchClient {
  resumeSession(sessionId: string, config: { availableTools: []; onPermissionRequest: () => { kind: 'denied-no-approval-rule-and-could-not-request-from-user' } }):
    Promise<{ sessionId: string; getEvents(): Promise<CloudEvent[]>; on(handler: (event: CloudEvent) => void): () => void;
      send(input: { prompt: string; clientTurnId: string }): Promise<string>; rpc: { usage: { getMetrics(): Promise<unknown> } } }>;
}
export function createSessionPort(input: { token: string; repository: { owner: string; name: string }; expectedLogin: string;
  create?: RuntimeFactory<Runtime & SessionClient> }): SessionPort;
```

**Rules.**
- **`start`.** It runs `startCloudSession` inside `withCopilotRuntime(token, create, …, 65_000)`, passing `requestedSessionId = sessionId`, `repository = { owner, name, branch }`, `expectedLogin`, `turnId`, `prompt`, `model` and `reasoningEffort`.
- **`send`.**
  - It resumes the session and subscribes to events, then sends `{ prompt, clientTurnId: turnId }`.
  - It resolves once a root `user.message` with that `clientTurnId` is observed, before a 65 s deadline.
  - If delivery isn't confirmed, it throws `PROVIDER_ERROR`, which the engine treats as uncertain.
- **`readTurn`** resumes the session, reads `getEvents()`, and classifies the turn. It has a 30 s deadline.
  - **Missing:** no root `user.message` carries `clientTurnId === turnId`.
  - **Pending:** the root turn for that interaction hasn't ended.
  - **Ended:** `text` is the last root (no `agentId`, no `parentToolCallId`) `assistant.message` content of that interaction.
  - **Activity** has three labels:
    - `turn_started` → "Turn started";
    - `turn_ended` → "Turn ended";
    - tool events → a category from the tool name: `Edited files` | `Ran a command` | `Searched` | `Used a tool`.
    Activity never carries tool arguments or message text.
  - **Usage** on `ended` comes from `rpc.usage.getMetrics()` through `readCopilotUsage`:
    - `premiumRequests` is copied over;
    - `aiCredits` is filled only if the codebase already has a nano-AIU-to-credit conversion; otherwise it is `null`;
    - if the read fails, usage is `null`.
- **Event shapes.** Read the event payloads from `node_modules/@github/copilot-sdk/dist/generated/session-events.d.ts`. Extend `CloudEvent` with `data.content` and `data.toolName` only as those types define them.

- [ ] **Step 1: Write failing tests.**
  - `cloud-launch.test.ts`: `passes the branch to the cloud repository` and `startCloudSession returns the verified session URL without sampling usage`.
  - `sessions.test.ts`, using a fake client in the style of `cloud-launch.test.ts`:
    - `starts with the reserved session ID and expected login`;
    - `confirms follow-up delivery by client turn ID`;
    - `throws PROVIDER_ERROR when delivery is never confirmed`;
    - `reads the final assistant message of the turn`;
    - `reports pending while the turn runs`;
    - `reports missing for an unknown turn`;
    - `normalizes tool activity without arguments`;
    - `returns null usage when metrics fail`.
- [ ] **Step 2: Run** `npm run test -- src/server/tasks/cloud-launch.test.ts src/server/runs/copilot/sessions.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.** Use `resumeSession` from the SDK's `CopilotClient`; `createSdk` already returns it.
- [ ] **Step 4: Run** the tests plus per-file coverage. Expect PASS, with ≥95% coverage, and the existing `cloud-launch` tests unchanged.
- [ ] **Step 5: Report.** Commit message: `feat: start, resume and read Copilot cloud sessions for team runs`.

### Task 7: Team runs owner settings

**Files:**
- Modify `src/shared/api/management-schemas.ts`, `src/server/management/settings.ts`, `src/server/http/management-routes.ts` and `management-routes.test.ts`, `src/web/settings/Management.svelte` and `Management.test.ts`.
- Create `src/server/management/settings.test.ts`.

**Interfaces.** Consumes the Task 1 DDL. Produces:

```ts
// management-schemas.ts
const teamRunsMode = Type.Enum(['off', 'factory_managed', 'all']);
const repoIdText = Type.String({ pattern: '^[1-9][0-9]{0,19}$' });
// InstanceSettings gains:        teamRuns: teamRunsMode, teamRunRepositories: Type.Array(repoIdText, { maxItems: 50 })
// UpdateInstanceSettings gains:  teamRuns: Type.Optional(teamRunsMode),
//                                teamRunRepositories: Type.Optional(Type.Array(repoIdText, { maxItems: 50, uniqueItems: true }))
// settings.ts
export interface TeamRunSettings { mode: 'off' | 'factory_managed' | 'all'; repositories: ReadonlySet<string> }
// createManagementSettings(...) additionally returns: teamRuns(): TeamRunSettings
```

**Rules.**
- **`update`.** When `teamRuns` or `teamRunRepositories` is present, it writes that field (replacing the allowlist rows) in the same versioned transaction, and adds a `TEAM_RUNS_UPDATED` audit row. Omitted fields are unchanged.
- **The settings insert.** Rewrite it with explicit column names, because migration 011 added a column.
- **The UI.** `Management.svelte`'s instance settings form gains two controls, saved through the existing versioned save:
  - **Team runs:** a `<select>` with the options Off, "Factory-managed only", and "GitHub-managed and factory-managed".
  - **Repositories allowed for team runs:** a `<textarea>` taking one numeric GitHub repository ID per line.
    - Help text: "Find an ID with `gh api repos/OWNER/REPO --jq .id`."
    - Invalid input shows "Use numeric GitHub repository IDs, one per line." and blocks saving.

- [ ] **Step 1: Write failing tests.**
  - `settings.test.ts`:
    - `defaults team runs to off with no repositories`;
    - `saves the mode and allowlist and audits the change`;
    - `keeps team runs when an update omits them`;
    - `rejects a stale version with SETTINGS_CHANGED`.
  - `management-routes.test.ts`: `accepts team runs settings` and `rejects a non-numeric repository ID with 400`.
  - `Management.test.ts`: `saves the team runs mode and repository IDs` and `blocks saving a non-numeric repository ID`.
- [ ] **Step 2: Run** the server tests with `npm run test -- …`, and the UI test with `--config vitest.ui.config.ts`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expect PASS, with ≥95% coverage on the changed files.
- [ ] **Step 5: Report.** Commit message: `feat: let the owner gate team runs by mode and repository`.

### Task 8: Run launch UI

**Files:**
- Create `src/web/runs/run-api.ts`, `src/web/runs/labels.ts` and `src/web/runs/RunLaunch.svelte`, with tests `run-api.test.ts`, `labels.test.ts` and `RunLaunch.test.ts`.
- Modify `src/web/Workbench.svelte` and `src/web/Workbench.test.ts`.

**Interfaces.** Consumes the Task 1 schemas and `readPortal`/`PortalReadError` from `portal-read.ts`. Produces:

```ts
// run-api.ts — unsafe calls first GET /api/auth/csrf, then send X-CSRF-Token
export function readRunOptions(connectionId: string, copilotAccountId: string | null, signal: AbortSignal): Promise<ApiDto<'runOptions'>>;
export function startRun(connectionId: string, input: ApiDto<'startRun'>, signal: AbortSignal): Promise<ApiDto<'runAccepted'>>;
export function readRuns(connectionId: string, cursor: string | null, signal: AbortSignal): Promise<ApiDto<'runs'>>;
export function readRun(runId: string, signal: AbortSignal): Promise<ApiDto<'runDetail'>>;
export function decidePlan(runId: string, input: ApiDto<'planDecision'>, signal: AbortSignal): Promise<ApiDto<'operationAccepted'>>;
export function runAction(runId: string, input: ApiDto<'runAction'>, signal: AbortSignal): Promise<ApiDto<'operationAccepted'>>;
export function stopRun(runId: string, signal: AbortSignal): Promise<ApiDto<'operationAccepted'>>;
// labels.ts
export const workModeLabel: { github_managed: 'GitHub-managed'; factory_managed: 'Factory-managed' };
export function runStateLabel(state: ApiDto<'runDetail'>['run']['state']): string;   // e.g. awaiting_approval → "Awaiting your approval"
export function pieceStateLabel(state: ApiDto<'runDetail'>['pieces'][number]['state']): string;
export function reasonText(code: string): string;
// RunLaunch.svelte props
let { issue, connectionId, lifetime, onStarted, onAccessLost }: {
  issue: ApiDto<'issue'>['issue']; connectionId: string; lifetime: AbortSignal;
  onStarted: (runId: string) => void; onAccessLost: (error: unknown) => boolean;
} = $props();
```

**`reasonText` copy.** Any other code shows "Unavailable (CODE)."

| Code | Text |
| --- | --- |
| `RUNS_DISABLED` | Team runs are turned off for this Factory. |
| `REPOSITORY_NOT_ALLOWED` | This repository isn't allowed for team runs. |
| `NOT_GITHUB_COM` | Team runs need a repository on github.com. |
| `APP_NOT_INSTALLED` | The GitHub App isn't installed on this repository. |
| `PERMISSIONS_MISSING` | The GitHub App needs more permissions on this repository. |
| `WRITE_ACCESS_REQUIRED` | You need write access to this repository. |
| `COPILOT_NOT_ASSIGNABLE` | Copilot can't be assigned issues in this repository. |
| `COPILOT_ACCOUNT_REQUIRED` | Connect a Copilot account in Settings. |
| `COPILOT_REAUTH_REQUIRED` | Reconnect your Copilot account in Settings. |
| `CLOUD_AGENT_UNAVAILABLE` | This Copilot account can't use the cloud agent. |
| `MODE_DISABLED` | The Factory owner hasn't enabled this work mode. |
| `MODELS_UNAVAILABLE` | Copilot models couldn't be loaded. |
| `ISSUE_CLOSED` | The issue is closed. |
| `RUN_ALREADY_ACTIVE` | A run is already active for this issue. |
| `PLAN_REVISION_CHANGED` | The plan changed. Review the new revision. |
| `PLAN_DECISION_CLOSED` | This plan can't be decided anymore. |
| `ACTION_UNAVAILABLE` | That action isn't available anymore. |
| `PIECE_BUSY` | Wait for the piece's current session to finish. |

**Behaviour.**
- **Loading.** `RunLaunch` loads the run options on mount.
- **Start run** submits the server's `defaults`. It is disabled with the reason text when `start` is unavailable, and with "Choose models in Configure run." when `defaults` is `null`.
- **Configure run** is a gear button with `aria-expanded`. It opens a form with:
  - a work-mode radio group: "GitHub-managed (@copilot)" and "Factory-managed (live sessions)". An unavailable work mode is disabled, with its reason shown beside it.
  - **Implementer** model and effort: the models are those whose `workModes` include the chosen mode, and the efforts come from `supportedEfforts`, defaulting to "Default".
  - **Reviewer** model: models of another family are listed first. If the chosen reviewer is in the implementer's family, the form shows "Same family as the implementer."
  - **Cancel** and **Start run** buttons.
- **Submitting.**
  - Each attempt keeps one `startRequestId` (`crypto.randomUUID()`) across retries.
  - A 202 response calls `onStarted(runId)`.
  - Problems show `reasonText(code)`, and access problems go to `onAccessLost`.
- **In Workbench's expanded open-issue panel:**
  - `issue.runId === undefined` → `IssueTaskLaunch`, unchanged;
  - `null` → `RunLaunch`;
  - a string → "A run is active on this issue." After `onStarted`, the panel shows that text with the new run ID. Task 11 adds **View run**.

- [ ] **Step 1: Write failing tests.**
  - `labels.test.ts`: `maps every reason code` and `falls back to the raw code`.
  - `run-api.test.ts`: `sends the CSRF token on unsafe calls` and `surfaces problem codes`.
  - `RunLaunch.test.ts`:
    - `starts a run with the defaults`;
    - `disables an unavailable work mode with its reason`;
    - `starts a configured factory-managed run with the chosen models and effort`;
    - `notes a same-family reviewer`;
    - `retries with the same startRequestId after a network failure`;
    - `shows RUN_ALREADY_ACTIVE as text`.
  - `Workbench.test.ts`: `shows Start run when the issue offers runs`, `keeps the task launcher when runs are not offered`, and `shows an active run notice`.
- [ ] **Step 2: Run** `npm run test -- --config vitest.ui.config.ts src/web/runs src/web/Workbench.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement**, following `IssueTaskLaunch.svelte`'s patterns: runes, `requestVersion`, labels, `role="status"` and `role="alert"`.
- [ ] **Step 4: Run.** Expect PASS, with ≥95% coverage on the changed files.
- [ ] **Step 5: Report.** Commit message: `feat: start team runs from an issue`.

### Task 9: Engine core — effects, planning, filing, recovery

**Files:**
- Create `src/server/runs/phase.ts`, `effects-runner.ts` (+ test), `engine.ts` (+ test), `phases/planning.ts` (+ test), `phases/filing.ts` (+ test) and `fake-ports.ts`.
- Create these as stubs: `phases/implementing.ts`, `phases/reviewing.ts` and `work-modes.ts`.

**Interfaces.** Consumes Tasks 1–4. Produces:

```ts
// phase.ts
export interface PhaseContext {
  run: RunRecord; ports: RunPorts; store: RunStore; effects: EffectsRunner; workMode: WorkModeStrategy;
  now: () => number; newId: () => string; signal: AbortSignal | undefined;
}
export type Phase = (ctx: PhaseContext) => Promise<void>;
export type ImplementerObservation =
  | { kind: 'waiting'; label: string } | { kind: 'working' } | { kind: 'turn_ended'; pull: PullInfo | null }
  | { kind: 'failed'; error: string | null } | { kind: 'agent_waiting'; url: string | null };
export interface WorkModeStrategy {
  start(ctx: PhaseContext, piece: PieceRecord): Promise<void>;
  observe(ctx: PhaseContext, piece: PieceRecord): Promise<ImplementerObservation>;
  followUp(ctx: PhaseContext, piece: PieceRecord, input: { text: string; subject: string }): Promise<'sent' | 'pending' | 'failed'>;
  retry(ctx: PhaseContext, piece: PieceRecord): Promise<void>;
}
// effects-runner.ts
export type EffectResult = { status: 'confirmed'; ref: string } | { status: 'uncertain'; effect: EffectRecord }
  | { status: 'failed'; code: string } | { status: 'deferred'; retryAfter: number };
export interface EffectsRunner {
  perform(ctx: PhaseContext, input: { pieceId: string | null; kind: EffectKind; subject: string }, act: () => Promise<string>): Promise<EffectResult>;
  reconcile(ctx: PhaseContext, effect: EffectRecord): Promise<'confirmed' | 'absent' | 'unknown'>;
  settle(ctx: PhaseContext): Promise<EffectRecord[]>;   // returns uncertain effects whose reconciliation was 'unknown'
}
export function createEffectsRunner(deps: { effects: RunEffects; store: RunStore; now: () => number }): EffectsRunner;
// engine.ts
export const pollMs = { active: 10_000, waiting: 20_000, auth: 60_000 } as const;
export function createRunEngine(deps: { store: RunStore; effects: RunEffects; access: RunAccess;
  workModes?: (mode: WorkMode) => WorkModeStrategy; now?: () => number; newId?: () => string }):
  { runNext(signal?: AbortSignal): Promise<void>; recoverInterrupted(): void };
// phases/planning.ts, phases/filing.ts, phases/implementing.ts, phases/reviewing.ts
export const planning: Phase; export const filing: Phase; export const implementing: Phase; export const reviewing: Phase;
// work-modes.ts (stub until Task 13)
export function createWorkMode(mode: WorkMode): WorkModeStrategy;
// fake-ports.ts
export type FaultMode = 'refuse' | 'lose' | 'hang' | 'rate_limit' | 'reauth';
export function createFakePorts(): RunPorts & { state: FakeState; fault(target: string, mode: FaultMode, code?: string): void; calls: string[] };
export function seedRun(db: SQLite.Database, store: RunStore, patch?: Partial<NewRun>): RunRecord;
```

**`perform` rules.**
1. Reserve with `(run, kind, subject, run.connectionGeneration)`.
2. If the effect is already confirmed, return `confirmed` with its ref.
3. If it is `uncertain` or `in_flight`, return `uncertain`, and if `failed`, return `failed`. Never act in these cases.
4. Otherwise begin, act and confirm. Record an `effect` activity with kind-based copy, never text.
5. On an error from `act`:
   - `ACCESS_DENIED`, `NOT_FOUND`, `INVALID_REQUEST` or `CAPABILITY_UNAVAILABLE` → fail the effect;
   - `RATE_LIMITED` → release it and return `deferred(retryAfter ?? 60)`;
   - `AUTH_REQUIRED` or `COPILOT_REAUTH_REQUIRED` → release it and throw `new RunAccessLost('REAUTH_REQUIRED')`;
   - anything else, including aborts and timeouts → mark it `uncertain`.

**Subjects, refs and reconciliation.** The marker is `marker(run.id, subject)`.

| Kind | Subject | Ref | Present when |
| --- | --- | --- | --- |
| `create_session` | `session:<sessionRowId>` | session ID | `tasks.task(sessionId)` is non-null |
| `resume_session` | `turn:<sessionRowId>:<turnId>` | turn ID | `sessions.readTurn` isn't `missing` |
| `create_issue` | `issue:<pieceId>` | `<issueId>#<issueNumber>` | `findIssueByMarker(marker, reservedAt − 300_000, requesterLogin)` finds it |
| `link_sub_issue` | `sub:<pieceId>` | child issue ID | `subIssueIds(parent)` includes the child |
| `add_dependency` | `dep:<pieceId>:<prerequisiteId>` | prerequisite issue ID | `blockedByIds(piece issue)` includes the prerequisite |
| `post_comment` | `comment:plan` (parent issue), `findings:<pieceId>:<attempt>` or `mention:<pieceId>:<attempt>` (the PR) | comment ID | `findCommentByMarker(target, marker)` finds it |
| `assign_copilot` | `assign:<pieceId>:<n>` | `copilot` | the issue's assignees include a Copilot login (`isCopilotLogin`) |
| `unassign_copilot` | `unassign:<pieceId>:<n>` | `unassigned` | no Copilot assignee remains |
| `approve_workflow_run` | `approve:<workflowRunId>:<headSha>` | workflow run ID | that run is no longer held for `headSha` |

- **`settle`.** It reconciles each `uncertain` effect at least 10 s after it became uncertain:
  - `confirmed` → confirm the effect;
  - `absent` → release it, so the next `perform` acts again;
  - a lookup that throws → `unknown`, which is returned.
- **The engine on `unknown`.**
  - When the effect belongs to the run (`pieceId` is `null`), it blocks the run in `needs_recovery`, with code `EFFECT_UNCERTAIN` and a note naming the effect, e.g. "Couldn't confirm: create issue for piece p2".
  - Otherwise, it sets the piece's blocker to `effect_uncertain`.

**Engine rules.**
- **Choosing a run.** `runNext` is single-flight. It takes `store.nextDue(now)`, schedules `now + pollMs.active`, and then calls `access.open(run, signal)`.
- **`RunAccessLost` from `access.open`:**
  - `REAUTH_REQUIRED`, `ACCESS_LOST` or `ACCOUNT_CHANGED` → block the run in `needs_auth` with that code, and reschedule it at `pollMs.auth`.
  - `GENERATION_ADVANCED(gen)` → reopen with `{ ...run, connectionGeneration: gen }`. With those ports, `settle` every unsettled effect, then `advanceGeneration`.
  - `TARGET_GONE` → move the run to `failed` with `REPOSITORY_GONE`.
  - `CONNECTION_REMOVED` → move the run to `stopped` with `CONNECTION_REMOVED`. Removing the connection stops the run, and issues and PRs stay as they are.
- **After a successful open:**
  - A `needs_auth` run resumes.
  - Then `settle`, then dispatch by state:
    - `planning` → planning;
    - `filing` → filing;
    - `working`, `waiting_for_merge` or `ready_for_review` → implementing, then reviewing, then a transition to `deriveWorkingState(pieces)`. If that is `needs_attention`, block with `PIECES_BLOCKED`.
    - `stopping` → each active session's task is read. A task that isn't `queued` or `in_progress` is deactivated. With none left, the run moves to `stopped`.
- **Errors and restarts.**
  - An unexpected phase error logs `Team run worker failed.` with no details, and reschedules at `pollMs.waiting`.
  - `recoverInterrupted` calls `effects.recoverInterrupted()`.
- **A gone parent issue.** When `github.issue(parentIssueNumber)` returns `null` during any phase, the run moves to `failed` with `ISSUE_GONE`.

**Planning rules.**
- **Starting a planner.** With no active planner, read the parent issue and `requesterComments(parent, requesterLogin)`.
  - Add a planner session row (`factory_managed`, using the implementer's model and effort), with `sessionId` and `turnId` from `newId()`.
  - `perform create_session` with `sessions.start({ sessionId, branch: defaultBranch, model, reasoningEffort, prompt: plannerPrompt(…), turnId })`, then save the session URL.
  - On a failed effect, block `needs_attention` with `PLANNING_FAILED`.
- **Feedback.** When `pendingFeedback` is set and the planner has no pending turn, `perform resume_session` with `plannerRevisionPrompt({ feedback, previous: null })`.
  - If that effect fails, deactivate the planner.
  - Then start a new planner whose prompt is `plannerPrompt(…)` followed by `plannerRevisionPrompt({ feedback, previous: last plan })`.
- **Reading the planner's turn.** First read `tasks.task(sessionId)`:
  - `failed`, `timed_out` or `cancelled` → `needs_attention` with `PLANNING_FAILED`, noting the task error;
  - `waiting_for_user` → `needs_attention` with `PLANNER_WAITING`.

  Otherwise, `readTurn`:
  - `missing` → keep waiting until 10 minutes after the session was created, then `PLANNING_FAILED`;
  - `ended` → parse the plan:
    - valid → `appendRevision`, move to `awaiting_approval`, and clear `pendingTurnId`;
    - invalid, with no correction used yet → `perform resume_session` with `plannerCorrectionPrompt(reason)`, and set `planCorrectionUsed`;
    - invalid again → `needs_attention` with `PLAN_INVALID`, noting the summary, clipped to 4,000 characters.

**Filing rules.** The pieces already exist in `pending`. In this order:
1. For each piece, `create_issue` with `pieceIssueBody(…)`. Store `issueNumber`, `issueId` and `issueUrl`. When the effect was confirmed by reconciliation, parse them from the ref.
2. For each piece, `link_sub_issue`.
3. For each `dependsOn` edge, `add_dependency`.
4. Post `comment:plan` with `planComment(…)` on the parent issue.
5. Move pieces with prerequisites to `blocked` and the rest to `filed`. Then move the run from `filing` to `working`.

How filing reacts to an effect that doesn't confirm:
- `uncertain` → stop this tick;
- `failed` → block `needs_recovery` with `EFFECT_FAILED`, noting the effect and its code;
- `deferred` → schedule after `retryAfter` and stop.

**Stubs.** `implementing` and `reviewing` are `async () => {}`. `createWorkMode` returns a strategy whose methods throw `ApiFailure('CAPABILITY_UNAVAILABLE')`.

**`fake-ports.ts`.**
- **State.** It implements every port method over in-memory state: issues with comments, sub-issues and `blocked_by`; pulls with files, `complete` and closing numbers; check runs; statuses; workflow runs; tasks; and sessions with turns.
- **Faults.** `fault(target, mode)` applies to the next call of a target such as `github.createIssue`, `tasks.task` or `sessions.start`:
  - `refuse` → throws `ApiFailure(code ?? 'ACCESS_DENIED')` without acting;
  - `lose` → acts, then throws `PROVIDER_ERROR`;
  - `hang` → rejects with `PROVIDER_ERROR` once the test's signal aborts;
  - `rate_limit` → throws `RATE_LIMITED` with `retryAfter: 5`;
  - `reauth` → throws `AUTH_REQUIRED`.
- **`seedRun`.** It inserts the user, identity, repository and connection rows that `NewRun` references, and creates a run.

- [ ] **Step 1: Write failing tests.**
  - `effects-runner.test.ts`:
    - `performs once and replays the confirmation`;
    - `marks a lost response uncertain and does not act again`;
    - `fails on ACCESS_DENIED`;
    - `defers on RATE_LIMITED`;
    - `throws REAUTH_REQUIRED when the token is rejected`;
    - `waits 10 seconds before reconciling`;
    - `reconciles an uncertain issue by its marker among the requester's recent issues`;
    - `releases an absent comment for a retry`;
    - `reports unknown when the lookup fails`;
    - one test per remaining kind in the table.
  - `engine.test.ts`:
    - `advances one due run per call and never overlaps`;
    - `blocks needs_auth when the grant is revoked and resumes after reconnect`;
    - `reconciles in-flight effects before advancing the generation`;
    - `fails the run when the parent issue is gone`;
    - `aborts a hung provider call and leaves the effect uncertain`;
    - `turns in-flight effects uncertain on restart`;
    - `stops once no session is queued or in progress`;
    - `blocks needs_recovery naming an effect that cannot be reconciled`.
  - `planning.test.ts`:
    - `starts the planner on the default branch with a reserved session ID`;
    - `stores a valid plan as revision 1 and awaits approval`;
    - `gives one correction turn`;
    - `needs attention after a second invalid plan`;
    - `resumes the planner with feedback`;
    - `starts a new planner with the last plan when resume fails`;
    - `needs attention when the planner task fails`;
    - `passes only the requester's own comments`.
  - `filing.test.ts`:
    - `files pieces, links sub-issues and dependencies, then comments the plan`;
    - `does not create an issue twice after an ambiguous creation`;
    - `retries an issue proven absent`;
    - `blocks needs_recovery when filing is refused`;
    - `marks dependent pieces blocked and the rest filed`.
- [ ] **Step 2: Run** `npm run test -- src/server/runs/effects-runner.test.ts src/server/runs/engine.test.ts src/server/runs/phases`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests plus per-file coverage for `effects-runner`, `engine`, `planning`, `filing`, `fake-ports` and the stubs. Expect PASS, with ≥95% coverage.
- [ ] **Step 5: Report.** Commit message: `feat: run team-run planning and filing on an effect ledger`.

### Task 10: Commands, reads and capabilities

**Files:** Create `src/server/runs/capabilities.ts`, `commands.ts` and `reads.ts`, each with a colocated test.

**Interfaces.**
- **Consumes:**
  - Task 3 (`runActions`, `pieceActions`, `pieceLabel`, `modelFamily`, `pickReviewer`, `totalUsage`);
  - Task 4 (store and effects);
  - `TeamRunSettings` from `management/settings.ts` (Task 7, an earlier wave);
  - `RepositoryAccess` from `repositories/provider.ts`.
- **Produces:**

```ts
// capabilities.ts
export interface CatalogModel { id: string; name: string; supportedEfforts: string[]; enabled: boolean }
export interface CapabilityDeps {
  settings(): TeamRunSettings;
  connection(requester: Requester, connectionId: string): RepositoryAccess | undefined;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  copilotAccounts(requester: Requester): ApiDto<'copilotAccounts'>;
  models(requester: Requester, accountId: string): Promise<readonly CatalogModel[]>;
  portsFor(requester: Requester, connectionId: string, accountId: string, signal?: AbortSignal): Promise<RunPorts>;
  defaults(requester: Requester): RunDefaults | undefined;
  now?: () => number;
}
export type RunCapabilities = ReturnType<typeof createRunCapabilities>;
export function createRunCapabilities(deps: CapabilityDeps): {
  options(requester: Requester, connectionId: string, query: ApiDto<'runOptionsQuery'>): Promise<ApiDto<'runOptions'>>;
  admit(requester: Requester, connectionId: string, input: ApiDto<'startRun'>): Promise<NewRun>;
  offered(requester: Requester, connectionId: string): boolean;   // settings on + github.com + allowlisted; no network
};
// commands.ts
export function createRunCommands(deps: { store: RunStore; effects: RunEffects; capabilities: RunCapabilities;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified'; requestKey: Uint8Array; newId?: () => string }): {
  start(requester: Requester, connectionId: string, input: ApiDto<'startRun'>): Promise<ApiDto<'runAccepted'>>;
  decide(requester: Requester, runId: string, input: ApiDto<'planDecision'>): ApiDto<'operationAccepted'>;
  act(requester: Requester, runId: string, input: ApiDto<'runAction'>): ApiDto<'operationAccepted'>;
  stop(requester: Requester, runId: string): ApiDto<'operationAccepted'>;
};
// reads.ts
export function createRunReads(deps: { store: RunStore; effects: RunEffects;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified'; cursorKey: Uint8Array; now?: () => number }): {
  list(requester: Requester, connectionId: string, query: ApiDto<'runQuery'>): ApiDto<'runs'>;
  detail(requester: Requester, runId: string): ApiDto<'runDetail'>;
  activeRunId(requester: Requester, repoId: string, workItemKey: string): string | null;
  activeSessions(requester: Requester): ApiDto<'activeSessions'>['sessions'];
  statistics(requester: Requester): NonNullable<ApiDto<'statistics'>['runs']>;
};
```

**Capability rules.**
- **`start`.** The first failing check wins:
  1. The mode is `off` → `RUNS_DISABLED`.
  2. The connection is missing → throw `NOT_FOUND`.
  3. Not github.com → `NOT_GITHUB_COM`.
  4. Access is `denied` → throw `ACCESS_DENIED`; `unverified` → throw `ACCESS_UNVERIFIED`.
  5. The provider repository ID isn't in the allowlist → `REPOSITORY_NOT_ALLOWED`.
  6. No Copilot account (from the query, or the default) → `COPILOT_ACCOUNT_REQUIRED`.
  7. The account `needs_auth` → `COPILOT_REAUTH_REQUIRED`.
  8. The entitlement isn't `verified` → `CLOUD_AGENT_UNAVAILABLE`.
  9. The probe, via `portsFor`:
     - `installationPermissions()` is `null` → `APP_NOT_INSTALLED`;
     - `repository().canPush` is false → `WRITE_ACCESS_REQUIRED`;
     - a missing `issues:write`, `pull_requests:write`, `actions:write`, `checks:read` or `statuses:read` → `PERMISSIONS_MISSING`. `write` satisfies `read`.
- **`factory_managed`** is available exactly when `start` is.
- **`github_managed`.** The first failing check wins:
  1. The `start` reason.
  2. The mode isn't `all` → `MODE_DISABLED`.
  3. A missing `contents:write` → `PERMISSIONS_MISSING`.
  4. `copilotAssignable()` is false → `COPILOT_NOT_ASSIGNABLE`.
- **When neither work mode is available,** `start` becomes unavailable with the factory-managed reason.
- **Models.**
  - The enabled catalog models are listed with `family = modelFamily(id)` and `workModes: ['github_managed', 'factory_managed']`. Model choice through the assignment API is unverified; Proof 5 checks it.
  - If the catalog throws, the models are unavailable with `MODELS_UNAVAILABLE`.
- **Defaults.**
  - The work mode is the user's default if it is available, else factory-managed, else GitHub-managed.
  - The implementer is the user's default model if it is enabled, else the first enabled model.
  - The reviewer is the user's default if it is enabled, else `pickReviewer(implementer, enabled)`.
  - With no models or no available work mode, the defaults are `null`.
- **Caching.** Probe results are cached for 60 s per requester, connection and account.
- **`admit`:**
  1. Recompute the options.
  2. Require `start` and the chosen work mode to be available; otherwise throw `CAPABILITY_UNAVAILABLE`.
  3. Validate the models and efforts against the enabled list; otherwise throw `INVALID_REQUEST`.
  4. Require `workItemKey` to be a positive integer and the issue to exist (`NOT_FOUND`) and be open (otherwise `ISSUE_CHANGED`).
  5. Build `NewRun` from the connection, `viewer()`, `repository()` and the issue. `sameFamily` compares the model families.

**Command rules.**
- **Fingerprints.** A request's fingerprint is the hex HMAC-SHA256 under `requestKey` of `JSON.stringify([kind, target, input])`.
- **`start`.** Replay the receipt first. Otherwise `admit`, then `atomic(createRun + recordRequest('start'))`.
- **Ownership.** For every other command, a run is visible only to its requester, while access isn't `denied`. Otherwise throw `NOT_FOUND`.
- **`decide`:**
  - Replay the receipt.
  - The run isn't `awaiting_approval` → `PLAN_DECISION_CLOSED`.
  - `revision` isn't the latest → `PLAN_REVISION_CHANGED`.
  - `request_changes` at revision 3 → `PLAN_DECISION_CLOSED`.
  - Then, atomically:
    - **approve:** `decideRevision`, `createPieces`, move to `filing`, and deactivate the planner;
    - **request changes:** move to `planning` with `pendingFeedback`;
    - **reject:** move to `rejected`, and deactivate the planner.
- **`act`:**
  - An action that isn't available → `ACTION_UNAVAILABLE`.
  - `retry_piece` with an active implementer → `PIECE_BUSY`.
  - **`retry_planning`:** deactivate the planner, then move from `needs_attention` to `planning`, clearing attention and `planCorrectionUsed`. A planner waiting for the requester (`PLANNER_WAITING`) is kept, and the run only returns to `planning`.
  - **`retry_review`:** clear the `reviewer_failed` blocker.
  - **`retry_piece`:** set the piece to `filed` and clear its blocker.
    - A `closed` piece also has its PR fields, `roundsUsed`, `openFindings` and `checks` cleared.
    - Dependents blocked with `prerequisite_closed` have that blocker cleared.
  - **`recheck`:** release every `failed` effect, clear `effect_uncertain` blockers, and resume a `needs_recovery` run.
  - `retry_review`, `retry_piece` and `recheck` also resume a run parked in `needs_attention` (`PIECES_BLOCKED`).
  - Every action records a receipt and schedules the run now.
- **`stop`.** A terminal run → `ACTION_UNAVAILABLE`. Otherwise move to `stopping`, returning a new operation ID each time.

**Read rules.**
- **Ownership** works as in commands.
- **Cursors** are base64url JSON of `{ createdAt, id }` plus an HMAC under `cursorKey`. A tampered cursor → `INVALID_REQUEST`.
- **`detail`:**
  - The latest and previous plan revisions;
  - `revisionsLeft = 3 − count`;
  - `pieces[].label` from `pieceLabel`, and `round` = the counted rounds, plus 1 while a review is open, capped at 2;
  - only verified session URLs;
  - the newest 30 activity rows;
  - `observedAt`, the latest observation across sessions;
  - attention, only in `needs_*` states.
- **`activeSessions`:**
  - A run in `awaiting_approval` → a planner row with blocker `plan_approval`.
  - Active implementer and reviewer sessions → rows whose state maps from the task state:
    - `queued` → `queued`;
    - `in_progress` → `running`;
    - `waiting_for_user` → `waiting_input`, with blocker `agent_waiting`.

    Other task states produce no row.
  - A piece whose blocker is `workflow_approval` → blocker `checks_approval`.
- **`statistics`** counts active and completed runs and merged pieces as `deliveredPrs`, and totals usage with `totalUsage`.

- [ ] **Step 1: Write failing tests.**
  - `capabilities.test.ts`, one per rule, including:
    - `keeps factory-managed available when only GitHub-managed lacks Contents write`;
    - `disables GitHub-managed when Copilot is not assignable`;
    - `prefers a reviewer from another family in the defaults`;
    - `rejects an effort the model does not support`;
    - `refuses a closed issue with ISSUE_CHANGED`;
    - `caches the probe for 60 seconds`.
  - `commands.test.ts`:
    - `replays a start and rejects a changed reuse`;
    - `returns RUN_ALREADY_ACTIVE for a second run on the issue`;
    - `rejects a stale revision with PLAN_REVISION_CHANGED`;
    - `closes request changes after revision 3`;
    - `approving files the pieces`;
    - `returns PIECE_BUSY while the implementer is active`;
    - `recheck releases failed effects and resumes the run`;
    - `hides another requester's run`.
  - `reads.test.ts`:
    - `pages active runs with a signed cursor`;
    - `rejects a tampered cursor`;
    - `shows only verified session URLs`;
    - `reports unmeasured sessions instead of zero`;
    - `lists a plan awaiting approval as attention`;
    - `counts merged pieces as delivered PRs`.
- [ ] **Step 2: Run** `npm run test -- src/server/runs/capabilities.test.ts src/server/runs/commands.test.ts src/server/runs/reads.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests plus per-file coverage. Expect PASS, with ≥95% coverage.
- [ ] **Step 5: Report.** Commit message: `feat: start, decide and read team runs`.

### Task 11: Run view and Active runs UI

**Files:**
- Create `src/web/runs/RunView.svelte` and `src/web/runs/ActiveRuns.svelte`, with tests.
- Modify `src/web/runs/labels.ts` (+ test), `src/web/Workbench.svelte` and `src/web/Workbench.test.ts`.

**Interfaces.** Consumes Task 8's `run-api.ts` and `labels.ts`. Produces:

```ts
// ActiveRuns.svelte
let { connectionId, lifetime, focusRunId, onAccessLost }: { connectionId: string; lifetime: AbortSignal;
  focusRunId: string | null; onAccessLost: (error: unknown) => boolean } = $props();
// RunView.svelte
let { runId, lifetime, onAccessLost }: { runId: string; lifetime: AbortSignal; onAccessLost: (error: unknown) => boolean } = $props();
// labels.ts addition
export function attentionText(code: string, note: string | null): string;
```

**`attentionText` copy.** Where a note exists, it is appended after the text. Any other code falls back to `reasonText`.

| Code | Text |
| --- | --- |
| `PLAN_INVALID` | The planner couldn't produce a valid plan. |
| `PLANNING_FAILED` | Planning failed. |
| `PLANNER_WAITING` | The planner is waiting for you on GitHub. |
| `EFFECT_UNCERTAIN` | Software Factory couldn't confirm a change on GitHub. |
| `EFFECT_FAILED` | GitHub refused a change. |
| `PIECES_BLOCKED` | Every remaining piece needs you. |
| `REAUTH_REQUIRED`, `ACCESS_LOST` | Reconnect to continue this run. |
| `ACCOUNT_CHANGED` | Reconnect the account that started this run. |
| `ISSUE_GONE` | The issue no longer exists. |
| `REPOSITORY_GONE` | The repository is no longer available. |

**`ActiveRuns`.**
- **Rows.** It lists `readRuns` with **Load more**. Each row shows:
  - `#<n> <title>`;
  - the work-mode label and the state label;
  - usage, as "N credits" or "Usage not measured (N sessions)".
- **Expanding.** A row button with `aria-expanded` expands `RunView` inline. `focusRunId` starts expanded.
- **Empty and error states.** No runs → "No active runs." A failed read → "Runs couldn't be loaded." with **Retry**.

**`RunView`.** It follows the spec's Portal sketch.
- **Polling.** It polls `readRun` every 5 s while `document.visibilityState === 'visible'` and the run isn't terminal.
- **Header.** The title, then `<work mode> · <state>`, then usage. GitHub-managed runs add "Status from GitHub, N s ago" (from `observedAt`) and **Open in GitHub**.
- **Plan.** `Plan vN`, with "(vN−1: changes requested)" when there is a previous revision. Each piece shows its title, scope and "depends on N". The controls are **Approve plan**, **Request changes…** and **Reject**:
  - **Request changes…** opens a 4,000-character textarea with **Send**. When unavailable, it shows the reason.
  - **Reject** asks for confirmation.
  - Every decision sends the shown revision number.
- **Pieces.** Each row shows `#issue` and the title, the label or state, a PR link, "round N of 2", and checks: "N/M passed", "Awaiting approval", "No checks" or "Pending". Rows offer **Retry piece** and **Retry review** when available.
- **Sessions.** "Sessions: planner ✓ · implementers N · reviewer N".
- **Run actions.** **Retry planning**, **Recheck** and **Stop run**. Stop asks: "Stop this run? Sessions already running on GitHub finish on their own."
- **Activity.** The latest 10 entries.
- **Requests.** Each click uses a new `requestId`. On `PLAN_REVISION_CHANGED`, show the text and refresh.

**Workbench.**
- **The Active runs view.** It appears when `readRuns` for the connection succeeds. A 409 `CAPABILITY_UNAVAILABLE` hides it.
- **The issue panel.** "A run is active on this issue." gains **View run**, which opens Active runs with `focusRunId`.

- [ ] **Step 1: Write failing tests.**
  - `ActiveRuns.test.ts`:
    - `lists runs with work mode, state and usage`;
    - `shows Usage not measured instead of zero`;
    - `expands a run inline`;
    - `starts with the focused run expanded`;
    - `loads more with the cursor`.
  - `RunView.test.ts`:
    - `approves the shown revision`;
    - `requests changes with feedback`;
    - `refreshes after PLAN_REVISION_CHANGED`;
    - `explains why Request changes is unavailable after revision 3`;
    - `retries a piece and a review`;
    - `confirms before stopping`;
    - `shows GitHub status age for GitHub-managed runs`;
    - `stops polling when hidden or terminal`;
    - `shows the effect named by needs_recovery`.
  - `Workbench.test.ts`:
    - `shows Active runs when the connection offers runs`;
    - `hides Active runs on CAPABILITY_UNAVAILABLE`;
    - `opens the run from the issue panel`.
- [ ] **Step 2: Run** `npm run test -- --config vitest.ui.config.ts src/web/runs src/web/Workbench.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expect PASS, with ≥95% coverage on the changed files.
- [ ] **Step 5: Report.** Commit message: `feat: review plans and follow team runs in the portal`.

### Task 12: Proof scripts

**Files:**
- Create `src/server/runs/proofs/proof-steps.ts` and `src/server/runs/proofs/prove-team-runs.ts`, with tests, and `scripts/prove-team-runs.sh`.
- Modify `Containerfile` and `README.md`.

**Interfaces.**
- **Consumes:**
  - the adapters from Tasks 5 and 6;
  - `parsePlan`, `parseVerdict` and the prompts from Task 2;
  - Task 3's `linkEvidence`, `isHeldRun` and `classifyChecks`;
  - Task 9's fakes, in tests;
  - `authorizeCopilotCheck` and `createGitHubDeviceFlow`.
- **Produces:**

```ts
export interface ProofContext { ports: RunPorts; repo: { owner: string; name: string; id: string; defaultBranch: string };
  viewer: { login: string; id: string }; model: string; reviewerModel: string; newId: () => string; now: () => number;
  sleep: (ms: number) => Promise<void>; deadlineMs: number; log: (line: string) => void;
  abortSession(sessionId: string): Promise<void> }
export interface ProofReceipt { proof: number; title: string; passed: boolean; observedAt: string;
  evidence: Record<string, string | number | boolean | null>; problem: string | null }
export const proofs: readonly { id: number; title: string; run(ctx: ProofContext, prior: ProofReceipt[]): Promise<ProofReceipt> }[];
export async function runProofCli(argv: string[], env: NodeJS.ProcessEnv, io: { terminal: boolean; ask(question: string): Promise<string>;
  show(line: string): void; writeReceipt(path: string, json: string): Promise<void> }): Promise<number>;
```

**Proofs.** The spec's Proofs 1–10, in order. Each polls until `deadlineMs` (default 30 minutes) and records only IDs, URLs, states, counts and SHAs.
1. **Planner:** a throwaway issue, then a planner session. `parsePlan` must succeed, and the task must have no pull artifact.
2. **Factory-managed implementer:** a sub-issue, then an implementer session. The task's pull artifact must be a PR whose `closingIssueNumbers` include the sub-issue.
3. **Reviewer:** a session on the PR's head branch. `parseVerdict` must succeed, with the head SHA unchanged.
4. **Resume:** resume the implementer with findings. The head moves on the same PR.
5. **GitHub-managed work:**
   - create, link and add a dependency;
   - `assignCopilot` with a model and instructions;
   - Copilot appears in the assignees;
   - `tasksSince` finds the task, and `linkEvidence` links it;
   - an `@copilot` comment by the requester moves the head on the same PR.
6. **Usage:** `tasks.task(…)` reports usage for the sessions of Proofs 1–5.
7. **Parallelism:** 3 implementer sessions are all `in_progress` within 10 minutes.
8. **Stopping:** `abortSession` (the SDK's resume + `abort()`) brings a running session to a terminal task state within 5 minutes. Record `passed: false` when it doesn't.
9. **A new session on an existing PR:** a session started from the PR's head branch commits to that PR, and the task's pull numbers still list only it.
10. **Held runs:** a workflow run held on the Copilot PR is found. The proof records its `status`, `conclusion` and `event` (which signal marked it held), approves it, and confirms it is no longer held. `classifyChecks` must then distinguish the states.

**CLI.**
- **Arguments.** `--repo https://github.com/<owner>/<name> --repo-id <n> --user-id <n> --proofs <list|all> --receipt <path> [--model <id>] [--reviewer-model <id>]`, with `FACTORY_GITHUB_CLIENT_ID`.
- **Checks before running.**
  1. It requires a terminal.
  2. It asks for the typed confirmation `run proofs on <owner>/<name>`.
  3. It authorizes through the device flow. The one token serves both GitHub and Copilot, because it is the same user.
  4. It requires `viewer().id === user-id` and `repository().id === repo-id`.
- **Output.** It writes the receipts as JSON, never including tokens or prompts.
- **Exit codes.** 0 when every selected proof passed, 1 when any failed, 2 on a usage error.

**Script, image and README.**
- `scripts/prove-team-runs.sh` mirrors `scripts/check-copilot-cloud.sh` (Bash, LF), running `node dist/server/runs/proofs/prove-team-runs.js "$@"`.
- The `Containerfile` adds `dist/server/runs/proofs/prove-team-runs.js` and `dist/server/runs/proofs/proof-steps.js` to its `rm` line.
- `README.md` gains a "Proving team runs" section with the preconditions:
  - a disposable repository with a CI workflow on its default branch;
  - Copilot cloud agent enabled;
  - the App permissions listed in Task 17.

- [ ] **Step 1: Write failing tests.**
  - `proof-steps.test.ts`, with Task 9's fakes: one passing and one failing case per proof. Also `receipts never contain prompt text or tokens`.
  - `prove-team-runs.test.ts`:
    - `exits 2 without a terminal or with a bad repository URL`;
    - `stops on a confirmation mismatch`;
    - `refuses a token for another user or repository`;
    - `writes receipts and exits 1 when a proof fails`.
- [ ] **Step 2: Run** `npm run test -- src/server/runs/proofs`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests plus per-file coverage. Expect PASS, with ≥95% coverage. Then run `bash -n scripts/prove-team-runs.sh`.
- [ ] **Step 5: Report.** Commit message: `feat: add live proofs for team runs`.

### Task 13: Engine — implementers and work modes

**Files:** Replace the stubs `src/server/runs/work-modes.ts` and `src/server/runs/phases/implementing.ts`, and create their tests.

**Interfaces.** Consumes `phase.ts`, `effects-runner.ts`, `fake-ports.ts`, Task 2's `implementerInstructions`, and Task 3's `startablePieces`, `linkEvidence`, `isCopilotLogin`, `pickUsage` and `linkWaitMs`. Produces the bodies of `createWorkMode(mode)` and `implementing`, keeping their signatures.

**Factory-managed strategy.**
- **`start`.**
  - Add an implementer session row with a reserved `sessionId` and `turnId`.
  - `perform create_session` on the default branch, with `implementerInstructions`.
  - Confirmed → the piece is `implementing`. Failed → the piece is `failed` with `implementer_failed`.
- **`observe`.** Read `tasks.task(sessionId)`, and update `providerState`, `observedAt` and usage (`pickUsage`). Then:
  - `failed`, `timed_out` or `cancelled` → `failed`;
  - `waiting_for_user` → `agent_waiting`;
  - otherwise, `readTurn(pendingTurnId)`:
    - `pending` → `working`. A tool label that differs from the latest activity row is recorded;
    - `ended` → the turn's PR:
      - when revising, the piece's own PR;
      - otherwise, the first pull artifact that passes `linkEvidence`;
      - with no artifact, `turn_ended(null)`.
- **`followUp`.** `perform resume_session` (`turn:<row>:<newTurnId>`) with the text, then set `pendingTurnId`. Confirmed → `sent`, uncertain → `pending`, failed → `failed`.
- **`retry`:**
  - with a PR linked, `followUp` with "Continue this piece on its pull request." If that fails, set the `implementer_failed` blocker. A new session on the PR branch waits for Proof 9.
  - with no PR, deactivate the old row, then `start`.

**GitHub-managed strategy.**
- **`start`.**
  - `perform assign_copilot` (`assign:<pieceId>:<n>`, where n = previous assign effects + 1) with `{ baseBranch: defaultBranch, instructions: implementerInstructions(…), model: implementer.model }`.
  - Confirmed → `implementing`, with `assignedAt = now`.
- **`observe`.**
  - **With no linked task:**
    1. Call `tasksSince(requesterGithubId, assignedAt − 300_000)`.
    2. For each task, newest first, with pull artifacts: `pull` + `closingIssueNumbers`, then `linkEvidence`.
    3. On the first link, add the session row (`sessionId = task.id`, with its URL and state) and save the PR fields.
    4. Unlinked → `waiting("Assigned; waiting for GitHub")`.
  - **With a linked task:** map its state:
    - `queued` or `in_progress` → `working`;
    - `idle` or `completed` → `turn_ended(pull)`. While revising, this only counts once `task.updatedAt` is later than the latest `followed_up` round's `updatedAt`.
    - `failed`, `timed_out` or `cancelled` → `failed`;
    - `waiting_for_user` → `agent_waiting(task.url)`.
- **`followUp`.** `perform post_comment` on the PR with the given subject and text (the text already starts with `@copilot` and ends with the marker) → `sent`.
- **`retry`:**
  - with no PR, `perform unassign_copilot`, then `start`;
  - with a PR, `followUp` with "@copilot Please continue this piece." plus the marker for `mention:<pieceId>:retry-<n>`.

**`implementing` phase.** In this order:
1. **Merges.** For pieces with a PR in `ready`, `in_review` or `revising`, read the `pull`:
   - merged → `merged`;
   - closed without merging → `closed`, and its dependents get `prerequisite_closed`.
2. **Unblocking.** `blocked` pieces whose prerequisites are all `merged` become `filed`.
3. **Starting.** For each piece in `startablePieces`: if it has history (an `assignedAt` or a previous session) call `retry`, otherwise `start`.
4. **Observing.** For `implementing` and `revising` pieces, act on the observation:
   - `turn_ended(null)` → `failed`, with `implementer_failed`: "Ended without a pull request";
   - `turn_ended(pull)` → save the PR fields and move to `in_review`. If a revising turn ended with an unchanged head, the piece becomes `ready`, with the last round's findings left open;
   - `failed` → `failed`, with `implementer_failed`;
   - `agent_waiting` → set that blocker, and clear it on the next observation that isn't `agent_waiting`.

- [ ] **Step 1: Write failing tests** with fakes and a real in-memory store.
  - `work-modes.test.ts`:
    - `factory-managed start reserves the session and sends implementer instructions`;
    - `links a factory-managed PR only on full evidence`;
    - `assigns Copilot with the agent assignment`;
    - `finds a task created up to 5 minutes before the recorded assignment`;
    - `never adopts a PR that does not close the sub-issue`;
    - `does not treat the previous session's end as the follow-up's end`;
    - `retries without a PR by unassigning and assigning again`;
    - `retries with a PR by mentioning @copilot`.
  - `implementing.test.ts`:
    - `starts at most 3 pieces in plan order`;
    - `starts a dependent piece after its prerequisite merges`;
    - `blocks dependents when a prerequisite PR closes unmerged`;
    - `fails a piece whose turn ends without a PR`;
    - `shows agent_waiting and clears it`;
    - `does not create a second session after an ambiguous start`.
- [ ] **Step 2: Run** `npm run test -- src/server/runs/work-modes.test.ts src/server/runs/phases/implementing.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests plus per-file coverage. Expect PASS, with ≥95% coverage.
- [ ] **Step 5: Report.** Commit message: `feat: run implementers in both work modes`.

### Task 14: Engine — review rounds and CI approval

**Files:** Replace the stub `src/server/runs/phases/reviewing.ts`, and create `reviewing.test.ts`.

**Interfaces.** Consumes `phase.ts` and the effects runner; Task 2's `reviewerPrompt`, `parseVerdict`, `findingsComment`, `followUp` and `marker`; and Task 3's `heldRunsFor`, `touchesWorkflows`, `classifyChecks` and `nextReviewStep`. Produces the body of `reviewing`.

**Rules.** For each `in_review` piece, skipping any blocker except `workflow_approval`, in this order:
1. **Head.** Read `pull`. If `headSha` moved:
   - save the new head;
   - discard any `reviewing` or `posted` round on the old head, and deactivate its reviewer.
2. **CI.** `held = heldRunsFor(workflowRuns(head), head)`.
   - **With held runs:** read `pullFiles`.
     - `touchesWorkflows` → set blocker `workflow_approval`, and record the activity "Workflow changes need your approval on GitHub".
     - Otherwise, for each held run, `perform approve_workflow_run` (`approve:<runId>:<head>`). Failed → `workflow_approval`.
   - **With none held:** clear `workflow_approval`.
3. **Checks.** Set `piece.checks` from `classifyChecks`.
4. **Reviewer.** When no round for the current head is `reviewing`, `posted`, `followed_up` or `concluded`, start a round:
   - add a reviewer session row (`factory_managed`, using the reviewer's model and effort, `headSha` = head);
   - `perform create_session` on branch `headRef`, with `reviewerPrompt`;
   - then `addRound`.
5. **A `reviewing` round.**
   - The reviewer's task failed → the round is `failed`, with blocker `reviewer_failed`.
   - `readTurn` ended → `parseVerdict`:
     - invalid → the round is `failed`, with `reviewer_failed`;
     - valid → deactivate the reviewer and read `pull` again:
       - the head moved → the round is `discarded` and doesn't count;
       - unchanged → save the verdict, then `perform post_comment` (`findings:<pieceId>:<attempt>`) with `findingsComment`. The round is `posted`.
6. **A `posted` round.** Act on `nextReviewStep`:
   - **`ready`:** the piece is `ready` with `openFindings: 0`, and the round is `concluded`.
   - **`wait_for_checks`:** set `checksWaitStartedAt` if it is empty.
   - **`follow_up`:**
     1. Read `pull` again. If the head moved, the round is `discarded`.
     2. Otherwise, call `workMode.followUp` with `followUp({ workMode, findings, failingChecks, marker(run, 'mention:<pieceId>:<attempt>') })`.
     3. `sent` → the round is `followed_up` and counted, `roundsUsed + 1`, the piece is `revising`, and `checksWaitStartedAt` is cleared.
     4. `pending` → wait. `failed` → `implementer_failed`.
   - **`ready_with_findings`:** `ready`, with `openFindings` = the number of findings plus failing checks. The round is `concluded` and not counted.

- [ ] **Step 1: Write failing tests.**
  - `approves a held run once for the current head`;
  - `refuses a later head that adds workflow changes`;
  - `does not approve when the file list is incomplete`;
  - `does not approve waiting or dynamic runs`;
  - `starts the reviewer on the PR head branch with another family's model`;
  - `discards a verdict when the head moves before the follow-up`;
  - `posts findings once after an ambiguous comment`;
  - `follows up GitHub-managed work with an @copilot comment and factory-managed work by resuming`;
  - `waits for pending checks for at most 30 minutes`;
  - `marks the piece ready with open findings after 2 rounds`;
  - `blocks with reviewer_failed on an invalid verdict`.
- [ ] **Step 2: Run** `npm run test -- src/server/runs/phases/reviewing.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests plus per-file coverage. Expect PASS, with ≥95% coverage.
- [ ] **Step 5: Report.** Commit message: `feat: review team-run PRs and approve held CI as the requester`.

### Task 15: Wiring and routes

**Files:**
- Create `src/server/runs/access.ts` and `src/server/runs/module.ts`, with tests.
- Modify `src/server/http/portal-modules.ts`, `src/server/http/routes.ts`, `src/server/http/routes.test.ts`, `src/server/identity/portal.ts`, `src/server/identity/portal.test.ts` and `src/server/management/runtime.ts`.

**Interfaces.** Consumes everything above. Produces:

```ts
// access.ts
export interface AccessIdentity {
  repositoryContext(connectionId: string, requester: Requester): RepositoryAccess | undefined;
  readGrant(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  readTokens(grantId: string, requester: Requester): Promise<{ accessToken: string }>;
  readCopilotToken(accountId: string, requester: Requester): Promise<string>;
  copilotLaunchAccount(requester: Requester, accountId: string): { id: string; identityId: string } | undefined;
}
export type RunAccessService = RunAccess & {
  forRequester(requester: Requester, connectionId: string, accountId: string, signal?: AbortSignal): Promise<RunPorts>;
};
export function createRunAccess(deps: { identity: AccessIdentity; fetcher: typeof fetch;
  sessionPort?: typeof createSessionPort }): RunAccessService;
// module.ts
export interface RunsOptions { settings(): TeamRunSettings }
export function createRuns(deps: {
  db: SQLite.Database; options: RunsOptions; fetcher: typeof fetch; cursorKey: Uint8Array;
  identity: AccessIdentity & { copilotAccounts(requester: Requester): ApiDto<'copilotAccounts'> };
  catalog?: (requester: Requester, accountId: string) => Promise<{ models: readonly unknown[] }>;
  access?: RunAccessService; now?: () => number;
}): {
  port: NonNullable<PortalModules['runs']>;
  runNext(signal?: AbortSignal): Promise<void>;
  recoverInterrupted(): void;
  issueRunId(requester: Requester, connectionId: string, workItemKey: string): string | null | undefined; // undefined = not offered
  activeSessions(requester: Requester): ApiDto<'activeSessions'>['sessions'];
  statistics(requester: Requester): NonNullable<ApiDto<'statistics'>['runs']>;
};
// portal-modules.ts — PortalModules gains:
runs?: {
  options: Read<'runOptions', [string, ApiDto<'runOptionsQuery'>]>;
  start: Read<'runAccepted', [string, ApiDto<'startRun'>]>;
  list: Read<'runs', [string, ApiDto<'runQuery'>]>;
  detail: Read<'runDetail', [string]>;
  decide: Read<'operationAccepted', [string, ApiDto<'planDecision'>]>;
  act: Read<'operationAccepted', [string, ApiDto<'runAction'>]>;
  stop: Read<'operationAccepted', [string]>;
  defaults: Read<'runDefaults'>;
  saveDefaults: Read<'runDefaults', [ApiDto<'runDefaults'>]>;
};
```

**Access rules.** `open(run)`:
- The connection is missing → `CONNECTION_REMOVED`.
- Its generation is lower than the run's, or `readGrant` is `denied` → `ACCESS_LOST`.
- `identityId` differs → `ACCOUNT_CHANGED`.
- The generation is higher → `GENERATION_ADVANCED(generation)`.
- The Copilot account is missing, or its `identityId` differs → `ACCOUNT_CHANGED`.
- Reading a token fails with `AUTH_REQUIRED`, `COPILOT_REAUTH_REQUIRED` or `ACCESS_DENIED` → `REAUTH_REQUIRED`.

Otherwise it builds the ports:
- `github` = `createGitHubPort` over `createGitHubRest`, with the **repository** grant's token;
- `tasks` = `createAgentTasks` over a rest client with the **Copilot** token;
- `sessions` = `createSessionPort({ token: copilotToken, repository, expectedLogin: run.requesterLogin })`.

`forRequester` applies the same checks to a connection and account before a run exists.

**Module rules.**
- **Composition.** The module builds:
  - the store, effects, capabilities, commands and reads;
  - the engine, with `createWorkMode`;
  - `requestKey = HMAC-SHA256(cursorKey, 'software-factory/run-requests/v1')`.
- **The catalog adapter.** It maps the existing catalog's models to `CatalogModel`, enabled when the policy state is `enabled`.
- **`port.list`.** It throws `CAPABILITY_UNAVAILABLE` when runs aren't offered for the connection and the requester has no runs on it.
- **`issueRunId`.** `undefined` unless `capabilities.offered`; otherwise `reads.activeRunId(…)`.

**Routes.** Each route returns 409 `CAPABILITY_UNAVAILABLE` when `runs` is absent. `POST`/`PUT` use `verifyUnsafe` and the requester; the 202 responses set `Location: /api/runs/{runId}`.

| Method and path | Schemas | Port |
| --- | --- | --- |
| `GET /api/connections/:id/run-options` | `byId`, `runOptionsQuery` → `runOptions` | `options` |
| `POST /api/connections/:id/runs` | `byId`, `startRun` → 202 `runAccepted` | `start` |
| `GET /api/connections/:id/runs` | `byId`, `runQuery` → `runs` | `list` |
| `GET /api/runs/:id` | `byId` → `runDetail` | `detail` |
| `POST /api/runs/:id/plan-decisions` | `byId`, `planDecision` → 202 `operationAccepted` | `decide` |
| `POST /api/runs/:id/actions` | `byId`, `runAction` → 202 `operationAccepted` | `act` |
| `POST /api/runs/:id/stop` | `byId`, `confirmed` → 202 `operationAccepted` | `stop` |
| `GET /api/copilot/run-defaults` | → `runDefaults` | `defaults` |
| `PUT /api/copilot/run-defaults` | `runDefaults` → `runDefaults` | `saveDefaults` |

**Portal and runtime rules.**
- **`createConfiguredPortal`** gains a final optional `runs?: RunsOptions`. When it is set:
  - `modules.runs` = `port`.
  - Open GitHub issue rows gain `runId` from `issueRunId`, when that isn't `undefined`.
  - `tasks.activeSessions` appends `runs.activeSessions(requester)` and adds any missing repositories.
  - `tasks.statistics` adds `runs: runs.statistics(requester)`.
  - `start()` calls `recoverInterrupted()`, and the 500 ms loop runs a third single-flight worker, `runs.runNext(worker.signal)`, inside `workerSignal.run`. It logs `Team run worker failed.` on rejection.
- **`openManagementRuntime`** passes `{ settings: settings.teamRuns }` when `settings` exists. The legacy identity path and the trials pass nothing.

- [ ] **Step 1: Write failing tests.**
  - `access.test.ts`: one test per `AccessLostCode`, plus `binds GitHub writes to the repository grant and sessions to the Copilot grant`.
  - `module.test.ts`, with the `access` seam returning `createFakePorts()`:
    - `takes a factory-managed run from start to awaiting approval`;
    - `files pieces after approval`;
    - `lists CAPABILITY_UNAVAILABLE when runs are not offered`;
    - `offers no runId when the setting is off`.
  - `routes.test.ts`:
    - `answers run routes with CAPABILITY_UNAVAILABLE without a runs module`;
    - `requires CSRF for run commands`;
    - `returns 202 with Location for starts, decisions, actions and stop`;
    - `rejects request_changes without feedback with 400`;
    - `reads and saves run defaults`.
  - `portal.test.ts`: `advances team runs on the worker loop` and `adds runId to open GitHub issues when runs are offered`.
- [ ] **Step 2: Run** `npm run test -- src/server/runs/access.test.ts src/server/runs/module.test.ts src/server/http/routes.test.ts src/server/identity/portal.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests, then `npm run check` and `npm test`. Expect PASS, with no type errors anywhere.
- [ ] **Step 5: Report.** Commit message: `feat: serve team runs from the portal and worker loop`.

### Task 16: Active Sessions, Statistics and run defaults UI

**Files:** Modify `src/web/ActiveSessions.svelte`, `src/web/Statistics.svelte` and `src/web/settings/Management.svelte`, with their tests.

**Interfaces.** Consumes the Task 1 schema additions and Task 8's `labels.ts`.

**Rules.**
- **Active Sessions.**
  - A row with a `role` shows Planner, Implementer or Reviewer, and links its issue on GitHub.
  - Blocker texts:
    - `plan_approval` → "Plan awaiting your approval". These rows lead the Needs attention group.
    - `checks_approval` → "Workflow approval needed on GitHub".
    - `agent_waiting` → "Copilot is waiting for you".
- **Statistics.** When `runs` is present, a **Team runs** block shows:
  - "Active N · Completed N";
  - "Delivered PRs N";
  - "Credits N", or "Not measured", plus "(N sessions not measured)" when that count isn't zero;
  - premium requests, when measured.
- **Run defaults.**
  - The Copilot section of `Management.svelte` gains a **Run defaults** form, loaded from `GET /api/copilot/run-defaults` and hidden on 409.
  - Fields: **Work mode** (No default, GitHub-managed, Factory-managed), and the implementer and reviewer models (text, at most 128 characters; empty means no default).
  - **Save** sends a CSRF `PUT`.

- [ ] **Step 1: Write failing tests.**
  - `ActiveSessions.test.ts`: `lists plan approvals first with their text` and `shows run session roles`.
  - `Statistics.test.ts`: `shows team runs and delivered PRs` and `shows not measured instead of zero credits`.
  - `Management.test.ts`: `saves run defaults` and `hides run defaults when runs are unavailable`.
- [ ] **Step 2: Run** `npm run test -- --config vitest.ui.config.ts src/web/ActiveSessions.test.ts src/web/Statistics.test.ts src/web/settings/Management.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expect PASS, with ≥95% coverage on the changed files.
- [ ] **Step 5: Report.** Commit message: `feat: show team runs in Active Sessions, Statistics and settings`.

### Task 17: Whole-branch verification, documentation and PR

**Files:**
- Modify `README.md` and `docs/superpowers/specs/2026-11-28-github-team-runs-design.md`.
- Regenerate `docs/architecture/github-team-runs/08-effects-evidence-and-recovery.png` and `github-team-runs-c4.excalidraw`.

- [ ] **Step 1: Verify.** Run:
  - `npm run check`, expecting no errors;
  - `npm run coverage`, expecting both suites at ≥95% on every metric;
  - `npm run build`, expecting `dist/server/persistence/011-team-runs.sql`;
  - `bash scripts/container-smoke.sh`, when a container runtime is available. Otherwise, report that it wasn't run.
- [ ] **Step 2: Review.** Run a whole-branch review against the spec and this plan, and fix the confirmed findings.
- [ ] **Step 3: Document.** `README.md` gains a **Team runs** section covering:
  - **Enabling:** the owner's Team runs mode and repository allowlist in Settings.
  - **GitHub App permissions to add, then accept on each installation:**
    - Issues: read and write;
    - Pull requests: read and write;
    - Actions: read and write;
    - Contents: read and write (for GitHub-managed work);
    - Checks: read;
    - Commit statuses: read;
    - Agent tasks: read;
    - Metadata: read.
  - **Running the proofs.**
  - **Known limits:**
    - there is no API to stop a cloud session;
    - a new session on an existing PR waits for Proof 9;
    - model choice through assignment is unverified;
    - a run only advances while the Factory runs.

  Also fix the spec's sentence about issue markers (see **Spec corrections**), and regenerate diagram frame 08 to match it.
- [ ] **Step 4: Push and open the PR.**
  - Push `docs/github-team-runs` (rebased, `--force-with-lease`) and `feat/github-team-runs`.
  - Open a PR from `feat/github-team-runs` into `docs/github-team-runs`. Its body follows the pr skill: Summary, Evidence (test and coverage output) and Merge Danger.
