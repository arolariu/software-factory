import { expect, it } from 'vitest';
import { createFakePorts, type FakePull } from './fake-ports.js';
import type { AgentTask } from './types.js';

const pull: FakePull = {
  number: 61, url: 'https://github.com/org/repo/pull/61', headSha: 'abc', headRef: 'copilot/p1', headRepoId: '7', baseRef: 'main',
  state: 'open', merged: false, draft: true, authorLogin: 'Copilot', files: [{ path: '.github/workflows/ci.yml', previousPath: null }],
  complete: false, closingIssueNumbers: [43],
};
const task = (id: string, createdAt: number, creatorId = '14'): AgentTask => ({
  id, state: 'in_progress', createdAt, updatedAt: createdAt, creatorId, pullNumbers: [], url: null, usage: null, error: null,
});

it('reads the repository, pull requests, checks and tasks from its state', async () => {
  const { github, tasks, state } = createFakePorts();
  await expect(github.viewer()).resolves.toEqual({ login: 'alice', id: '14' });
  await expect(github.repository()).resolves.toEqual({ id: '7', defaultBranch: 'main', canPush: true });
  await expect(github.copilotAssignable()).resolves.toBe(true);
  await expect(github.installationPermissions()).resolves.toMatchObject({ issues: 'write', contents: 'write' });
  state.installationPermissions = null;
  await expect(github.installationPermissions()).resolves.toBeNull();

  state.pulls.push(pull);
  const { files, complete, closingIssueNumbers, ...info } = pull;
  await expect(github.pull(61)).resolves.toEqual(info);
  await expect(github.pull(62)).resolves.toBeNull();
  await expect(github.pullFiles(61)).resolves.toEqual({ files, complete });
  await expect(github.closingIssueNumbers(61)).resolves.toEqual(closingIssueNumbers);

  const check = { name: 'test', status: 'completed', conclusion: 'success', url: null };
  const status = { context: 'lint', state: 'pending', url: null } as const;
  state.checkRuns.set('abc', [check]);
  state.statuses.set('abc', [status]);
  await expect(github.checkRuns('abc')).resolves.toEqual([check]);
  await expect(github.statuses('abc')).resolves.toEqual([status]);
  await expect(github.checkRuns('def')).resolves.toEqual([]);
  await expect(github.statuses('def')).resolves.toEqual([]);

  state.tasks.push(task('older', 1_000), task('newer', 3_000), task('someone-else', 2_000, '66'));
  await expect(tasks.tasksSince('14', 1_000)).resolves.toEqual([task('newer', 3_000), task('older', 1_000)]);
  await expect(tasks.tasksSince('14', 2_000)).resolves.toEqual([task('newer', 3_000)]);
});

it('refuses calls on records it does not have and starts each session ID once', async () => {
  const { github, sessions, calls } = createFakePorts();
  await expect(github.createComment(61, 'Hello')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(github.pullFiles(61)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(github.approveWorkflowRun('901')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(sessions.send({ sessionId: 'session-1', prompt: 'Hello', turnId: 'turn-1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(sessions.readTurn({ sessionId: 'session-1', turnId: 'turn-1' })).resolves.toEqual({ status: 'missing' });

  const start = { sessionId: 'session-1', branch: 'main', model: 'gpt-5', reasoningEffort: null, prompt: 'Plan.', turnId: 'turn-1' };
  await expect(sessions.start(start)).resolves.toEqual({ sessionUrl: 'https://github.com/copilot/tasks/session-1' });
  await expect(sessions.start(start)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(sessions.readTurn({ sessionId: 'session-1', turnId: 'turn-1' })).resolves.toEqual({ status: 'pending', activity: [] });
  expect(calls).toEqual([
    'github.createComment', 'github.pullFiles', 'github.approveWorkflowRun', 'sessions.send', 'sessions.readTurn',
    'sessions.start', 'sessions.start', 'sessions.readTurn',
  ]);
});

it('finds a comment by its marker among the comments posted since a time', async () => {
  const { github, state } = createFakePorts();
  let now = 1_000;
  state.now = () => now;
  await github.createComment(42, 'Plan <!-- earlier -->');
  now = 3_000;
  await github.createComment(42, 'Plan <!-- later -->');
  state.comments.push({ id: 'seeded', issueNumber: 42, authorLogin: 'alice', body: 'Plan <!-- seeded -->' });

  await expect(github.findCommentByMarker(42, '<!-- earlier -->', 2_000)).resolves.toBeNull();
  await expect(github.findCommentByMarker(42, '<!-- earlier -->')).resolves.toEqual({ id: '9001' });
  await expect(github.findCommentByMarker(42, '<!-- later -->', 3_000)).resolves.toEqual({ id: '9002' });
  // A comment put straight into the state has no time of its own, so every search finds it.
  await expect(github.findCommentByMarker(42, '<!-- seeded -->', 2_000)).resolves.toEqual({ id: 'seeded' });
});

it('keeps a single Copilot assignee with the assignment it was given last', async () => {
  const { github, state } = createFakePorts();
  state.issues[0]!.assigneeLogins = ['bob'];
  const assignment = { baseBranch: 'main', instructions: 'Implement the piece.', model: 'gpt-5' };
  await github.assignCopilot(42, assignment);
  await github.assignCopilot(42, { ...assignment, model: 'claude-sonnet-4' });
  expect(state.issues[0]).toMatchObject({ assigneeLogins: ['bob', 'Copilot'], assignment: { ...assignment, model: 'claude-sonnet-4' } });
  await github.unassignCopilot(42);
  expect(state.issues[0]).toMatchObject({ assigneeLogins: ['bob'], assignment: null });
});

it("holds a hung call until the call's signal, or else the state's signal, aborts", async () => {
  const { github, sessions, state, fault } = createFakePorts();
  fault('sessions.readTurn', 'hang');
  fault('github.issue', 'hang');
  fault('github.issue', 'hang');
  const call = new AbortController();
  const worker = new AbortController();
  const read = sessions.readTurn({ sessionId: 'session-1', turnId: 'turn-1' }, call.signal);
  const unbounded = github.issue(42);
  state.signal = worker.signal;
  const bounded = github.issue(42);
  let settled = false;
  void Promise.race([unbounded, bounded]).catch(() => undefined).finally(() => { settled = true; });

  call.abort();
  await expect(read).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(settled).toBe(false);
  worker.abort();
  await expect(bounded).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(github.issue(42)).resolves.toMatchObject({ number: 42 });
});
