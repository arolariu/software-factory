import { addAbortListener } from 'node:events';
import type SQLite from 'better-sqlite3';
import { ApiFailure } from '../http/problems.js';
import type { NewRun, RunStore } from '../persistence/run-store.js';
import { isCopilotLogin } from './evidence.js';
import type {
  AgentTask, AgentTasksPort, CheckRun, CommitStatus, GitHubPort, IssueInfo, IssueRef, PullFile, PullInfo, RunPorts, RunRecord,
  SessionPort, TurnRead, WorkflowRunInfo,
} from './types.js';

export type FaultMode = 'refuse' | 'lose' | 'hang' | 'rate_limit' | 'reauth';
export interface FakeIssue extends IssueInfo {
  authorLogin: string; createdAt: number; subIssueIds: string[]; blockedByIds: string[];
  assignment: { baseBranch: string; instructions: string; model: string } | null;
}
export interface FakeComment { id: string; issueNumber: number; authorLogin: string; body: string }
export interface FakePull extends PullInfo { files: PullFile[]; complete: boolean; closingIssueNumbers: number[] }
export interface FakeSession {
  id: string; branch: string; model: string; reasoningEffort: string | null;
  prompts: { turnId: string; prompt: string }[]; turns: Map<string, TurnRead>;
}
// Comments live on an issue or pull request number; check runs and statuses are keyed by head SHA.
export interface FakeState {
  now: () => number;
  // Aborts hung calls to port methods that take no signal of their own.
  signal: AbortSignal | undefined;
  viewer: { login: string; id: string };
  repository: { owner: string; name: string; id: string; defaultBranch: string; canPush: boolean };
  installationPermissions: Record<string, string> | null;
  copilotAssignable: boolean;
  issues: FakeIssue[];
  comments: FakeComment[];
  // When createComment posted each comment, by comment ID. GitHub's `since` filters comments by their last update, and the fake
  // never edits one.
  commentTimes: Map<string, number>;
  pulls: FakePull[];
  checkRuns: Map<string, CheckRun[]>;
  statuses: Map<string, CommitStatus[]>;
  workflowRuns: WorkflowRunInfo[];
  tasks: AgentTask[];
  sessions: FakeSession[];
}
export type FakePorts = RunPorts & { state: FakeState; fault(target: string, mode: FaultMode, code?: string): void; calls: string[] };

const pending = (): TurnRead => ({ status: 'pending', activity: [] });
const issueRef = ({ number, id, url }: IssueRef): IssueRef => ({ number, id, url });
const pullInfo = ({ number, url, headSha, headRef, headRepoId, baseRef, state, merged, draft, authorLogin }: FakePull): PullInfo =>
  ({ number, url, headSha, headRef, headRepoId, baseRef, state, merged, draft, authorLogin });

function existing<T>(value: T | undefined): T {
  if (value === undefined) throw new ApiFailure('NOT_FOUND');
  return value;
}

function hang(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal) addAbortListener(signal, () => reject(new ApiFailure('PROVIDER_ERROR')));
  });
}

// In-memory GitHub, agent tasks and cloud sessions for org/repo, as the requester alice (user 14) sees them, matching
// seedRun's defaults. Parent issue #42 exists. A started session gets an in-progress task with the same ID and a pending
// first turn. Each fault applies to the next call of its target, such as 'github.createIssue' or 'sessions.start'.
export function createFakePorts(): FakePorts {
  const state: FakeState = {
    now: Date.now,
    signal: undefined,
    viewer: { login: 'alice', id: '14' },
    repository: { owner: 'org', name: 'repo', id: '7', defaultBranch: 'main', canPush: true },
    installationPermissions: {
      issues: 'write', pull_requests: 'write', actions: 'write', checks: 'read', statuses: 'read', contents: 'write',
    },
    copilotAssignable: true,
    issues: [{
      number: 42, id: '100042', url: 'https://github.com/org/repo/issues/42', state: 'open', title: 'Fix pagination on large imports',
      body: 'Imports over 10,000 rows time out.', assigneeLogins: [], authorLogin: 'alice', createdAt: 0, subIssueIds: [],
      blockedByIds: [], assignment: null,
    }],
    comments: [],
    commentTimes: new Map(),
    pulls: [],
    checkRuns: new Map(),
    statuses: new Map(),
    workflowRuns: [],
    tasks: [],
    sessions: [],
  };
  const calls: string[] = [];
  const faults = new Map<string, { mode: FaultMode; code: string | undefined }[]>();

  // Records the call, then applies the next fault queued for its target.
  async function call<T>(target: string, act: () => T, signal?: AbortSignal): Promise<T> {
    calls.push(target);
    const fault = faults.get(target)?.shift();
    if (fault?.mode === 'refuse') throw new ApiFailure((fault.code ?? 'ACCESS_DENIED') as ApiFailure['code']);
    if (fault?.mode === 'rate_limit') throw new ApiFailure('RATE_LIMITED', 5);
    if (fault?.mode === 'reauth') throw new ApiFailure('AUTH_REQUIRED');
    if (fault?.mode === 'hang') return hang(signal ?? state.signal);
    const result = act();
    if (fault?.mode === 'lose') throw new ApiFailure('PROVIDER_ERROR');
    return result;
  }
  const issueOf = (number: number) => existing(state.issues.find((issue) => issue.number === number));
  const pullOf = (number: number) => existing(state.pulls.find((pull) => pull.number === number));
  const numbers = () => [...state.issues, ...state.pulls].map(({ number }) => number);

  const github: GitHubPort = {
    viewer: () => call('github.viewer', () => ({ ...state.viewer })),
    repository: () => call('github.repository', () => {
      const { id, defaultBranch, canPush } = state.repository;
      return { id, defaultBranch, canPush };
    }),
    issue: (issueNumber) => call('github.issue', () => {
      const found = state.issues.find(({ number }) => number === issueNumber);
      if (!found) return null;
      const { state: issueState, title, body, assigneeLogins } = found;
      return { ...issueRef(found), state: issueState, title, body, assigneeLogins: [...assigneeLogins] };
    }),
    requesterComments: (issueNumber, login) => call('github.requesterComments', () => state.comments
      .filter((comment) => comment.issueNumber === issueNumber && comment.authorLogin === login).map(({ body }) => body).slice(0, 20)),
    createIssue: ({ title, body }) => call('github.createIssue', () => {
      const number = Math.max(0, ...numbers()) + 1;
      const { owner, name } = state.repository;
      const issue: FakeIssue = {
        number, id: String(100_000 + number), url: `https://github.com/${owner}/${name}/issues/${number}`, state: 'open', title, body,
        assigneeLogins: [], authorLogin: state.viewer.login, createdAt: state.now(), subIssueIds: [], blockedByIds: [],
        assignment: null,
      };
      state.issues.push(issue);
      return issueRef(issue);
    }),
    findIssueByMarker: (marker, createdSince, creatorLogin) => call('github.findIssueByMarker', () => {
      const found = state.issues.findLast((issue) =>
        issue.authorLogin === creatorLogin && issue.createdAt >= createdSince && issue.body.includes(marker));
      return found ? issueRef(found) : null;
    }),
    addSubIssue: (parentNumber, childId) => call('github.addSubIssue', () => { issueOf(parentNumber).subIssueIds.push(childId); }),
    subIssueIds: (parentNumber) => call('github.subIssueIds', () => [...issueOf(parentNumber).subIssueIds]),
    addBlockedBy: (issueNumber, blockerId) => call('github.addBlockedBy', () => { issueOf(issueNumber).blockedByIds.push(blockerId); }),
    blockedByIds: (issueNumber) => call('github.blockedByIds', () => [...issueOf(issueNumber).blockedByIds]),
    createComment: (issueNumber, body) => call('github.createComment', () => {
      if (!numbers().includes(issueNumber)) throw new ApiFailure('NOT_FOUND');
      const comment = { id: String(9_000 + state.comments.length + 1), issueNumber, authorLogin: state.viewer.login, body };
      state.comments.push(comment);
      state.commentTimes.set(comment.id, state.now());
      return { id: comment.id };
    }),
    // A comment put straight into the state has no time, so it matches any `since`.
    findCommentByMarker: (issueNumber, marker, since) => call('github.findCommentByMarker', () => {
      const found = state.comments.find((comment) => comment.issueNumber === issueNumber && comment.body.includes(marker) &&
        (since === undefined || (state.commentTimes.get(comment.id) ?? since) >= since));
      return found ? { id: found.id } : null;
    }),
    assignCopilot: (issueNumber, assignment) => call('github.assignCopilot', () => {
      const issue = issueOf(issueNumber);
      issue.assigneeLogins = [...issue.assigneeLogins.filter((login) => !isCopilotLogin(login)), 'Copilot'];
      issue.assignment = { ...assignment };
    }),
    unassignCopilot: (issueNumber) => call('github.unassignCopilot', () => {
      const issue = issueOf(issueNumber);
      issue.assigneeLogins = issue.assigneeLogins.filter((login) => !isCopilotLogin(login));
      issue.assignment = null;
    }),
    copilotAssignable: () => call('github.copilotAssignable', () => state.copilotAssignable),
    pull: (pullNumber) => call('github.pull', () => {
      const found = state.pulls.find(({ number }) => number === pullNumber);
      return found ? pullInfo(found) : null;
    }),
    pullFiles: (pullNumber) => call('github.pullFiles', () => {
      const { files, complete } = pullOf(pullNumber);
      return { files: structuredClone(files), complete };
    }),
    closingIssueNumbers: (pullNumber) => call('github.closingIssueNumbers', () => [...pullOf(pullNumber).closingIssueNumbers]),
    checkRuns: (sha) => call('github.checkRuns', () => structuredClone(state.checkRuns.get(sha) ?? [])),
    statuses: (sha) => call('github.statuses', () => structuredClone(state.statuses.get(sha) ?? [])),
    workflowRuns: (sha) => call('github.workflowRuns', () =>
      structuredClone(state.workflowRuns.filter(({ headSha }) => headSha === sha))),
    approveWorkflowRun: (runId) => call('github.approveWorkflowRun', () => {
      const run = existing(state.workflowRuns.find(({ id }) => id === runId));
      run.status = 'queued';
      run.conclusion = null;
    }),
    installationPermissions: () => call('github.installationPermissions', () => structuredClone(state.installationPermissions)),
  };

  const tasks: AgentTasksPort = {
    task: (taskId) => call('tasks.task', () => structuredClone(state.tasks.find(({ id }) => id === taskId) ?? null)),
    tasksSince: (creatorId, since) => call('tasks.tasksSince', () => structuredClone(state.tasks
      .filter((task) => task.creatorId === creatorId && task.createdAt >= since).sort((a, b) => b.createdAt - a.createdAt))),
  };

  const sessions: SessionPort = {
    start: (input, signal) => call('sessions.start', () => {
      if (state.sessions.some(({ id }) => id === input.sessionId)) throw new ApiFailure('INVALID_REQUEST');
      const at = state.now();
      const sessionUrl = `https://github.com/copilot/tasks/${input.sessionId}`;
      state.sessions.push({
        id: input.sessionId, branch: input.branch, model: input.model, reasoningEffort: input.reasoningEffort,
        prompts: [{ turnId: input.turnId, prompt: input.prompt }], turns: new Map([[input.turnId, pending()]]),
      });
      state.tasks.push({
        id: input.sessionId, state: 'in_progress', createdAt: at, updatedAt: at, creatorId: state.viewer.id, pullNumbers: [],
        url: sessionUrl, usage: null, error: null,
      });
      return { sessionUrl };
    }, signal),
    send: ({ sessionId, prompt, turnId }, signal) => call('sessions.send', () => {
      const session = existing(state.sessions.find(({ id }) => id === sessionId));
      session.prompts.push({ turnId, prompt });
      session.turns.set(turnId, pending());
    }, signal),
    readTurn: ({ sessionId, turnId }, signal) => call('sessions.readTurn', (): TurnRead =>
      structuredClone(state.sessions.find(({ id }) => id === sessionId)?.turns.get(turnId) ?? { status: 'missing' }), signal),
  };

  return {
    github, tasks, sessions, state, calls,
    fault(target, mode, code) {
      const queue = faults.get(target) ?? [];
      queue.push({ mode, code });
      faults.set(target, queue);
    },
  };
}

// Inserts the user, identity, repository and connection rows that the run references, then creates the run. The parent
// issue defaults to #42, the fake ports' parent issue.
export function seedRun(db: SQLite.Database, store: RunStore, patch: Partial<NewRun> = {}): RunRecord {
  const issueNumber = patch.parentIssueNumber ?? 42;
  const run: NewRun = {
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issueNumber), parentIssueNumber: issueNumber,
    title: 'Fix pagination on large imports', issueUrl: `https://github.com/org/repo/issues/${issueNumber}`,
    workMode: 'factory_managed', planner: { model: 'gpt-5', reasoningEffort: 'high' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    ...patch,
  };
  db.prepare('INSERT OR IGNORE INTO users (id) VALUES (?)').run(run.requesterId);
  db.prepare(`INSERT OR IGNORE INTO identities (id,user_id,provider,issuer,subject) VALUES (?,?,'github','github.com',?)`)
    .run(run.identityId, run.requesterId, run.requesterGithubId);
  db.prepare(`INSERT OR IGNORE INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
    VALUES (?,'github','github.com',?,?,?)`)
    .run(run.repoId, run.repoOwner, run.providerRepoId, `https://github.com/${run.repoOwner}/${run.repoName}`);
  db.prepare('INSERT OR IGNORE INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES (?,?,?,?,1)')
    .run(run.connectionId, run.repoId, run.requesterId, run.identityId);
  return store.run(store.createRun(run)) as RunRecord;
}
