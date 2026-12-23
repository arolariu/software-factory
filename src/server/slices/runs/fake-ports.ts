import { addAbortListener } from 'node:events';
import type SQLite from 'better-sqlite3';
import { ApiFailure } from '../../core/http/problems.js';
import { previewBytes, reviewedFile } from './pull-file.js';
import type { NewRun, RunStore } from './store/store.js';
import { isCopilotLogin } from './evidence.js';
import type { LegacyVerdict, PublishedPlan } from './legacy-upgrade.js';
import type {
  AgentTask, AgentTasksPort, AgentTaskState, CheckRun, CommitStatus, CopilotReviewFeedback, Finding, GitHubPort, IssueInfo,
  IssueRef, Plan, PullFile, PullInfo, RunPorts, RunRecord, SessionPort, TurnRead, Verdict, WorkflowRunInfo,
} from './types.js';

export type FaultMode = 'refuse' | 'lose' | 'hang' | 'rate_limit' | 'reauth';
export interface FakeIssue extends IssueInfo {
  authorLogin: string; createdAt: number; subIssueIds: string[]; blockedByIds: string[];
  assignment: { baseBranch: string; instructions: string; model: string } | null;
}
export interface FakeComment { id: string; issueNumber: number; authorLogin: string; body: string }
export interface FakePull extends PullInfo { files: PullFile[]; complete: boolean; closingIssueNumbers: number[] }
export interface FakeCopilotReview {
  pullNumber: number; headSha: string; providerRef: string; state: 'pending' | 'completed'; findings: Finding[];
  feedback?: CopilotReviewFeedback[];
}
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
  branchHeads: Map<string, string>;
  ancestry: Map<string, Set<string>>;
  installationPermissions: Record<string, string> | null;
  copilotAssignable: boolean;
  issues: FakeIssue[];
  comments: FakeComment[];
  // When createComment posted each comment, by comment ID. GitHub's `since` filters comments by their last update, and the fake
  // never edits one.
  commentTimes: Map<string, number>;
  pulls: FakePull[];
  // File text by commit SHA, then by path: each commit holds the whole tree.
  files: Map<string, Map<string, string>>;
  checkRuns: Map<string, CheckRun[]>;
  statuses: Map<string, CommitStatus[]>;
  workflowRuns: WorkflowRunInfo[];
  copilotReviews: FakeCopilotReview[];
  tasks: AgentTask[];
  sessions: FakeSession[];
}
// Copilot's side of a GitHub-managed run. Times come from state.now.
export interface FakeCopilot {
  // Opens Copilot's draft pull request closing `closes`, at a first commit holding `files`, with an in-progress task by the
  // requester that lists it. The task URL is https://github.com/org/repo/copilot/tasks/<taskId>.
  openPull(input: { closes: number; files: Record<string, string> }): { pullNumber: number; taskId: string };
  // Commits changes (null deletes a file) on the pull request's head, adds the paths to its file list, returns the new SHA.
  commit(pullNumber: number, changes: Record<string, string | null>): string;
  // Sets the task's state and moves its updatedAt to now.
  task(taskId: string, state: AgentTaskState): void;
  // A follow-up session that GitHub reports as a new task for the pull request; returns its ID.
  newTask(pullNumber: number, state: AgentTaskState): string;
  // Completes the latest native Copilot review for a pull request head.
  completeReview(pullNumber: number, headSha: string, findings: Finding[]): void;
}
export type FakePorts = RunPorts & {
  sessions: SessionPort;
  state: FakeState; copilot: FakeCopilot; fault(target: string, mode: FaultMode, code?: string): void; calls: string[];
};

const pending = (): TurnRead => ({ status: 'pending', activity: [] });
const issueRef = ({ number, id, url }: IssueRef): IssueRef => ({ number, id, url });
const pullInfo = ({
  number, url, headSha, headRef, headRepoId, baseRef, state, merged, draft, authorLogin,
  baseSha, mergeCommitSha, title, body, labels, mergeable, mergeableState, additions, deletions, changedFiles,
}: FakePull): PullInfo => ({
  number, url, headSha, headRef, headRepoId, baseRef, state, merged, draft, authorLogin,
  ...(baseSha !== undefined && { baseSha }),
  ...(mergeCommitSha !== undefined && { mergeCommitSha }),
  ...(title !== undefined && { title }),
  ...(body !== undefined && { body }),
  ...(labels !== undefined && { labels: [...labels] }),
  ...(mergeable !== undefined && { mergeable }),
  ...(mergeableState !== undefined && { mergeableState }),
  ...(additions !== undefined && { additions }),
  ...(deletions !== undefined && { deletions }),
  ...(changedFiles !== undefined && { changedFiles }),
});

function existing<T>(value: T | undefined): T {
  if (value === undefined) throw new ApiFailure('NOT_FOUND');
  return value;
}

function hang(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal) addAbortListener(signal, () => reject(new ApiFailure('PROVIDER_ERROR')));
  });
}

/** Deterministic base `main` commit SHA used by `createFakePorts`. */
export const fakeBaseMainSha = 'ba5e000000000000000000000000000000000000';

/**
 * In-memory GitHub, agent tasks and cloud sessions for org/repo, as the requester alice (user 14) sees them, matching
 * seedRun's defaults. Parent issue #42 exists. A started session gets an in-progress task with the same ID and a pending
 * first turn. Each fault applies to the next call of its target, such as 'github.createIssue' or 'sessions.start'. What
 * Copilot does through `copilot` isn't a call.
 */
export function createFakePorts(): FakePorts {
  const state: FakeState = {
    now: Date.now,
    signal: undefined,
    viewer: { login: 'alice', id: '14' },
    repository: { owner: 'org', name: 'repo', id: '7', defaultBranch: 'main', canPush: true },
    branchHeads: new Map([['main', fakeBaseMainSha]]),
    ancestry: new Map(),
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
    files: new Map(),
    checkRuns: new Map(),
    statuses: new Map(),
    workflowRuns: [],
    copilotReviews: [],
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
      const { state: issueState, title, body, assigneeLogins, labels } = found;
      return { ...issueRef(found), state: issueState, title, body, assigneeLogins: [...assigneeLogins],
        ...(labels !== undefined && { labels: [...labels] }) };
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
    requestCopilotReview: ({ pullNumber }) => call('github.requestCopilotReview', () => {
      const pull = pullOf(pullNumber);
      if (state.copilotReviews.some((review) => review.pullNumber === pullNumber &&
        review.headSha === pull.headSha && review.state === 'pending')) {
        return { status: 'already_pending', providerRef: 'pending' } as const;
      }
      const providerRef = `RR_fake_${state.copilotReviews.length + 1}`;
      state.copilotReviews.push({ pullNumber, headSha: pull.headSha, providerRef, state: 'pending', findings: [] });
      return { status: 'pending', providerRef } as const;
    }),
    observeCopilotReview: ({ pullNumber, headSha, providerRef }) => call('github.observeCopilotReview', () => {
      const review = state.copilotReviews.findLast((candidate) =>
        candidate.pullNumber === pullNumber && candidate.headSha === headSha &&
        (candidate.providerRef === providerRef || providerRef === 'pending' || providerRef === null));
      if (!review) return providerRef === 'pending'
        ? { status: 'pending', headSha, providerRef } as const
        : { status: 'absent', headSha, providerRef } as const;
      return review.state === 'pending'
        ? { status: 'pending', headSha, providerRef: review.providerRef } as const
        : {
          status: 'completed', headSha, providerRef: review.providerRef, findings: structuredClone(review.findings),
          feedback: structuredClone(review.feedback ?? review.findings.map((finding) => ({
            source: 'inline_comment' as const, body: finding.summary, path: finding.path,
            ...(finding.line !== undefined ? { line: finding.line } : {}),
          }))),
        } as const;
    }),
    pull: (pullNumber) => call('github.pull', () => {
      const found = state.pulls.find(({ number }) => number === pullNumber);
      return found ? pullInfo(found) : null;
    }),
    createPull: ({ title, body, head, base, draft }) => call('github.createPull', () => {
      const number = Math.max(0, ...numbers()) + 1;
      const { owner, name, id } = state.repository;
      const headSha = state.branchHeads.get(head) ?? snapshot(new Map());
      const baseSha = state.branchHeads.get(base);
      const created: FakePull = {
        number, url: `https://github.com/${owner}/${name}/pull/${number}`, headSha, headRef: head, headRepoId: id,
        baseRef: base, state: 'open', merged: false, draft, authorLogin: state.viewer.login,
        title, body, labels: [], mergeable: true, mergeableState: 'clean',
        ...(baseSha !== undefined && { baseSha }),
        files: [], complete: true, closingIssueNumbers: [],
      };
      state.pulls.push(created);
      return pullInfo(created);
    }),
    updatePull: (pullNumber, { body }) => call('github.updatePull', () => {
      const pull = pullOf(pullNumber);
      pull.body = body;
      return pullInfo(pull);
    }),
    findPullByHead: ({ head, base }) => call('github.findPullByHead', () => {
      const found = state.pulls.find((candidate) =>
        candidate.state === 'open' && candidate.headRef === head && candidate.baseRef === base);
      return found ? pullInfo(found) : null;
    }),
    pullFiles: (pullNumber) => call('github.pullFiles', () => {
      const { files, complete } = pullOf(pullNumber);
      return { files: structuredClone(files), complete };
    }),
    previewPullFile: (pull, fileId) => call('github.previewPullFile', () => {
      if (pull.headRepoId !== state.repository.id || !pull.baseSha) throw new ApiFailure('NOT_FOUND');
      const live = pullOf(pull.number);
      if (pull.headSha !== live.headSha || pull.baseSha !== live.baseSha) throw new ApiFailure('SNAPSHOT_CHANGED');
      const file = reviewedFile(pull, live.files, fileId);
      const text = existing(state.files.get(pull.headSha)).get(file.path);
      return {
        fileId, headSha: pull.headSha, diff: { state: 'unavailable' } as const,
        source: text === undefined ? { state: 'removed' } as const : previewBytes(Buffer.from(text)),
      };
    }),
    closingIssueNumbers: (pullNumber) => call('github.closingIssueNumbers', () => [...pullOf(pullNumber).closingIssueNumbers]),
    markReadyForReview: (pullNumber) => call('github.markReadyForReview', () => { pullOf(pullNumber).draft = false; }),
    mergePull: (pullNumber, { sha }) => call('github.mergePull', () => {
      const pull = pullOf(pullNumber);
      if (pull.headSha !== sha) throw new ApiFailure('INVALID_REQUEST');
      pull.merged = true;
      pull.state = 'closed';
      return { sha: `merged-${sha}` };
    }),
    fileAt: (path, ref) => call('github.fileAt', () => state.files.get(ref)?.get(path) ?? null),
    fileForScan: (path, ref) => call('github.fileForScan', () => {
      const tree = state.files.get(ref);
      if (!tree || !tree.has(path)) return { status: 'missing' };
      return { status: 'text', text: tree.get(path) as string };
    }),
    branch: (ref) => call('github.branch', () => {
      const sha = state.branchHeads.get(ref);
      return sha ? { sha } : null;
    }),
    compare: (base, head) => call('github.compare', () => {
      const before = state.files.get(base);
      const after = state.files.get(head);
      if (!before || !after) return { files: [], complete: false };
      const paths = new Set([...before.keys(), ...after.keys()]);
      return {
        files: [...paths].filter((path) => before.get(path) !== after.get(path)).sort().map((path) => ({ path, previousPath: null })),
        complete: true,
      };
    }),
    compareAncestry: (base, head) => call('github.compareAncestry', () => {
      if (!state.files.has(head) || (!state.files.has(base) && base !== state.branchHeads.get(state.repository.defaultBranch))) {
        return null;
      }
      if (base === head) return 'identical';
      return state.ancestry.get(head)?.has(base) === true ? 'ahead' : 'diverged';
    }),
    hasCommit: (sha) => call('github.hasCommit', () =>
      state.files.has(sha) || [...state.branchHeads.values()].includes(sha)),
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

  let commits = 0;
  let copilotTasks = 0;
  // Keeps the tree a new commit holds, under a new SHA.
  function snapshot(files: Map<string, string>): string {
    const sha = `c0${String(++commits).padStart(38, '0')}`;
    state.files.set(sha, files);
    return sha;
  }
  function addTask(pullNumber: number, taskState: AgentTaskState): string {
    const id = `copilot-task-${++copilotTasks}`;
    const at = state.now();
    const { owner, name } = state.repository;
    state.tasks.push({
      id, state: taskState, createdAt: at, updatedAt: at, creatorId: state.viewer.id, pullNumbers: [pullNumber],
      url: `https://github.com/${owner}/${name}/copilot/tasks/${id}`, usage: null, error: null,
    });
    return id;
  }
  const copilot: FakeCopilot = {
    openPull({ closes, files }) {
      const number = Math.max(0, ...numbers()) + 1;
      const { owner, name, id, defaultBranch } = state.repository;
      state.pulls.push({
        number, url: `https://github.com/${owner}/${name}/pull/${number}`, headSha: snapshot(new Map(Object.entries(files))),
        headRef: `copilot/pull-${number}`, headRepoId: id, baseRef: defaultBranch, state: 'open', merged: false, draft: true,
        mergeable: true, mergeableState: 'clean',
        authorLogin: 'Copilot', files: Object.keys(files).map((path) => ({ path, previousPath: null })), complete: true,
        closingIssueNumbers: [closes],
      });
      state.ancestry.set(state.pulls.at(-1)!.headSha, new Set([state.branchHeads.get(defaultBranch) as string]));
      return { pullNumber: number, taskId: addTask(number, 'in_progress') };
    },
    commit(pullNumber, changes) {
      const pull = pullOf(pullNumber);
      const previousHead = pull.headSha;
      const files = new Map(state.files.get(pull.headSha));
      for (const [path, text] of Object.entries(changes)) {
        if (text === null) files.delete(path);
        else files.set(path, text);
        if (!pull.files.some((file) => file.path === path)) pull.files.push({ path, previousPath: null });
      }
      pull.headSha = snapshot(files);
      const previousAncestors = state.ancestry.get(previousHead) ?? new Set<string>();
      state.ancestry.set(pull.headSha, new Set([previousHead, ...previousAncestors]));
      return pull.headSha;
    },
    task(taskId, taskState) {
      const task = existing(state.tasks.find(({ id }) => id === taskId));
      task.state = taskState;
      task.updatedAt = state.now();
    },
    newTask: addTask,
    completeReview(pullNumber, headSha, findings) {
      const review = state.copilotReviews.findLast((candidate) =>
        candidate.pullNumber === pullNumber && candidate.headSha === headSha);
      if (!review) throw new ApiFailure('NOT_FOUND');
      review.state = 'completed';
      review.findings = structuredClone(findings);
    },
  };

  return {
    github, tasks, sessions, state, copilot, calls,
    fault(target, mode, code) {
      const queue = faults.get(target) ?? [];
      queue.push({ mode, code });
      faults.set(target, queue);
    },
  };
}

/**
 * Inserts the user, identity, repository and connection rows that the run references, then creates the run. The parent
 * issue defaults to #42, the fake ports' parent issue.
 */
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
    merger: { model: 'gpt-5', reasoningEffort: null },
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

/** A current plan from the parts a test cares about. */
export const planOf = (plan: PublishedPlan, issueNumber = 42): Plan => ({
  goal: 'Deliver the approved pieces.',
  nonGoals: ['Unrelated changes.'],
  constraints: [],
  risks: [{ risk: 'A regression.', mitigation: 'Run the tests.' }],
  ...plan,
  schemaVersion: 2,
  issueNumber,
  pieces: plan.pieces.map((piece) => ({
    targetPaths: ['**'], verification: ['Run the tests.'], visualEvidenceRequired: false, ...piece,
  })),
});

/** A current verdict from the parts a test cares about. */
export const verdictOf = (
  verdict: LegacyVerdict,
  at: Partial<Pick<Verdict, 'pieceId' | 'round' | 'headSha'>> = {},
): Verdict => ({
  schemaVersion: 2, pieceId: 'p1', round: 1, headSha: 'a'.repeat(40),
  criteriaChecks: [{ index: 1, status: 'pass', evidence: 'The tests cover it.' }],
  ...at, ...verdict,
});
