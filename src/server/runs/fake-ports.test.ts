import { expect, it } from 'vitest';
import { createFakePorts, fakeBaseMainSha, type FakePull } from './fake-ports.js';
import type { AgentTask } from './types.js';
import { fileIdFor } from './pull-file.js';

const pull: FakePull = {
  number: 61, url: 'https://github.com/org/repo/pull/61', headSha: 'abc', headRef: 'copilot/p1', headRepoId: '7', baseRef: 'main',
  state: 'open', merged: false, draft: true, authorLogin: 'Copilot', files: [{ path: '.github/workflows/ci.yml', previousPath: null }],
  complete: false, closingIssueNumbers: [43],
};
const task = (id: string, createdAt: number, creatorId = '14'): AgentTask => ({
  id, state: 'in_progress', createdAt, updatedAt: createdAt, creatorId, pullNumbers: [], url: null, usage: null, error: null,
});

it('reads only a listed file at the displayed head, including empty and removed files', async () => {
  const { github, state, copilot } = createFakePorts();
  const { pullNumber } = copilot.openPull({ closes: 42, files: { empty: '' } });
  const live = state.pulls[0]!;
  live.baseSha = fakeBaseMainSha;
  const file = live.files[0]!;
  const read = () => github.previewPullFile(live, fileIdFor(live, file));
  expect((await read()).source).toEqual({ state: 'text', text: '' });
  copilot.commit(pullNumber, { empty: null });
  expect((await read()).source.state).toBe('removed');
  const unlisted = { path: 'hidden', previousPath: null };
  live.files = [...Array(100).fill(file), unlisted];
  await expect(github.previewPullFile(live, fileIdFor(live, unlisted))).rejects.toMatchObject({ code: 'NOT_FOUND' });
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

it('reads current issue labels and pull body and labels without exposing mutable state', async () => {
  const { github, state } = createFakePorts();
  state.issues[0]!.labels = ['Frontend'];
  state.pulls.push({ ...pull, body: 'Before evidence', labels: ['ui'] });

  const issue = await github.issue(42);
  const firstPull = await github.pull(61);
  expect(issue?.labels).toEqual(['Frontend']);
  expect(firstPull).toMatchObject({ body: 'Before evidence', labels: ['ui'] });
  issue!.labels!.push('local');
  firstPull!.labels!.push('local');
  expect(state.issues[0]!.labels).toEqual(['Frontend']);
  expect(state.pulls[0]!.labels).toEqual(['ui']);

  state.issues[0]!.labels = [];
  state.pulls[0]!.body = 'Updated evidence';
  state.pulls[0]!.labels = ['accessibility'];
  expect((await github.issue(42))?.labels).toEqual([]);
  expect(await github.pull(61)).toMatchObject({ body: 'Updated evidence', labels: ['accessibility'] });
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

it('schedules one native Copilot review per pull head and observes its completion', async () => {
  const { github, copilot, state, calls } = createFakePorts();
  state.pulls.push(pull);
  const first = await github.requestCopilotReview({ pullNumber: 61 });
  if (!('providerRef' in first)) throw new Error(`Unexpected review request result: ${first.status}`);
  await expect(github.requestCopilotReview({ pullNumber: 61 })).resolves.toEqual({
    status: 'already_pending', providerRef: 'pending',
  });
  await expect(github.observeCopilotReview({ pullNumber: 61, headSha: 'abc', providerRef: first.providerRef }))
    .resolves.toEqual({ status: 'pending', headSha: 'abc', providerRef: 'RR_fake_1' });
  const findings = [{
    severity: 'medium', path: 'src/page.ts', line: 12, summary: 'Decode once', suggestion: 'Use one decode',
  }] as const;
  copilot.completeReview(61, 'abc', [...findings]);
  await expect(github.observeCopilotReview({ pullNumber: 61, headSha: 'abc', providerRef: first.providerRef }))
    .resolves.toEqual({
      status: 'completed', headSha: 'abc', providerRef: 'RR_fake_1', findings,
      feedback: [{ source: 'inline_comment', body: 'Decode once', path: 'src/page.ts', line: 12 }],
    });
  expect(state.copilotReviews).toHaveLength(1);
  expect(calls.filter((call) => call.includes('CopilotReview'))).toEqual([
    'github.requestCopilotReview', 'github.requestCopilotReview', 'github.observeCopilotReview', 'github.observeCopilotReview',
  ]);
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

it("simulates Copilot's pull request, commits and tasks", async () => {
  const { github, tasks, copilot, state, calls } = createFakePorts();
  let now = 1_000;
  state.now = () => now;
  const plan = 'docs/plans/issue-42/plan.md';
  const adr = 'docs/plans/issue-42/adr.md';
  const { pullNumber, taskId } = copilot.openPull({ closes: 42, files: { [plan]: '# Plan', [adr]: '# Decisions' } });
  expect(pullNumber).toBe(43);
  const opened = await github.pull(43);
  expect(opened).toEqual({
    number: 43, url: 'https://github.com/org/repo/pull/43', headSha: expect.any(String), headRef: expect.any(String),
    headRepoId: '7', baseRef: 'main', state: 'open', merged: false, draft: true, mergeable: true,
    mergeableState: 'clean', authorLogin: 'Copilot',
  });
  await expect(github.closingIssueNumbers(43)).resolves.toEqual([42]);
  await expect(github.pullFiles(43)).resolves.toEqual({
    files: [{ path: plan, previousPath: null }, { path: adr, previousPath: null }], complete: true,
  });
  await expect(tasks.task(taskId)).resolves.toEqual({
    id: taskId, state: 'in_progress', createdAt: 1_000, updatedAt: 1_000, creatorId: '14', pullNumbers: [43],
    url: `https://github.com/org/repo/copilot/tasks/${taskId}`, usage: null, error: null,
  });

  const first = opened!.headSha;
  const head = copilot.commit(43, { 'src/cursor.ts': 'export const cursor = 1;', [adr]: null, [plan]: '# Plan' });
  expect(head).not.toBe(first);
  await expect(github.pull(43)).resolves.toMatchObject({ headSha: head });
  await expect(github.fileAt('src/cursor.ts', head)).resolves.toBe('export const cursor = 1;');
  await expect(github.fileAt(plan, head)).resolves.toBe('# Plan');
  await expect(github.fileAt(adr, first)).resolves.toBe('# Decisions');
  await expect(github.fileAt(adr, head)).resolves.toBeNull();
  await expect(github.fileAt('src/cursor.ts', first)).resolves.toBeNull();
  await expect(github.fileAt(plan, 'unknown')).resolves.toBeNull();
  await expect(github.branch('main')).resolves.toEqual({ sha: fakeBaseMainSha });
  await expect(github.fileForScan(plan, first)).resolves.toEqual({ status: 'text', text: '# Plan' });
  await expect(github.fileForScan('missing.ts', first)).resolves.toEqual({ status: 'missing' });
  await expect(github.compareAncestry(fakeBaseMainSha, first)).resolves.toBe('ahead');
  await expect(github.compare(first, head)).resolves.toEqual({
    files: [{ path: adr, previousPath: null }, { path: 'src/cursor.ts', previousPath: null }], complete: true,
  });
  const next = copilot.commit(43, { 'src/cursor.ts': 'export const cursor = 2;' });
  await expect(github.compare(head, next)).resolves.toEqual({ files: [{ path: 'src/cursor.ts', previousPath: null }], complete: true });
  await expect(github.compare('unknown', next)).resolves.toEqual({ files: [], complete: false });
  await expect(github.compare(first, 'unknown')).resolves.toEqual({ files: [], complete: false });
  await expect(github.pullFiles(43)).resolves.toEqual({
    files: [plan, adr, 'src/cursor.ts'].map((path) => ({ path, previousPath: null })), complete: true,
  });

  now = 3_000;
  copilot.task(taskId, 'completed');
  await expect(tasks.task(taskId)).resolves.toMatchObject({ state: 'completed', createdAt: 1_000, updatedAt: 3_000 });
  const followUp = copilot.newTask(43, 'queued');
  expect(followUp).not.toBe(taskId);
  await expect(tasks.task(followUp)).resolves.toEqual({
    id: followUp, state: 'queued', createdAt: 3_000, updatedAt: 3_000, creatorId: '14', pullNumbers: [43],
    url: `https://github.com/org/repo/copilot/tasks/${followUp}`, usage: null, error: null,
  });

  await github.markReadyForReview(43);
  await expect(github.pull(43)).resolves.toMatchObject({ draft: false });
  // Copilot's own actions aren't calls of the ports.
  expect(new Set(calls)).toEqual(new Set([
    'github.pull', 'github.closingIssueNumbers', 'github.pullFiles', 'tasks.task', 'github.fileAt', 'github.compare',
    'github.markReadyForReview', 'github.branch', 'github.fileForScan', 'github.compareAncestry',
  ]));

  // Covers remaining fake-port edge queries: absent/pending copilot reviews, merge SHA guard, requesterComments, and findIssueByMarker.
  await expect(github.findIssueByMarker('missing-marker', 0, 'nobody')).resolves.toBeNull();
  await expect(github.requesterComments(43, 'nobody')).resolves.toEqual([]);
  await expect(github.observeCopilotReview({ pullNumber: 43, headSha: next, providerRef: 'pending' }))
    .resolves.toEqual({ status: 'pending', headSha: next, providerRef: 'pending' });
  await expect(github.observeCopilotReview({ pullNumber: 43, headSha: next, providerRef: null }))
    .resolves.toEqual({ status: 'absent', headSha: next, providerRef: null });
  await expect(github.mergePull(43, { method: 'squash', sha: 'wrong-sha' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
});

it('creates, updates, and finds open pull requests by head and base branch', async () => {
  const { github, state } = createFakePorts();
  state.branchHeads.set('factory/issue-42-abcd1234', 'deadbeef00000000000000000000000000000001');

  await expect(github.findPullByHead({ head: 'factory/issue-42-abcd1234', base: 'main' })).resolves.toBeNull();
  const created = await github.createPull({
    title: 'Fix pagination', body: 'Initial', head: 'factory/issue-42-abcd1234', base: 'main', draft: true,
  });
  expect(created).toMatchObject({
    number: 43, headRef: 'factory/issue-42-abcd1234', headSha: 'deadbeef00000000000000000000000000000001',
    baseRef: 'main', baseSha: fakeBaseMainSha, title: 'Fix pagination', body: 'Initial', draft: true, state: 'open',
  });
  await expect(github.findPullByHead({ head: 'factory/issue-42-abcd1234', base: 'main' })).resolves.toEqual(created);
  await expect(github.findPullByHead({ head: 'factory/issue-42-abcd1234', base: 'develop' })).resolves.toBeNull();

  const updated = await github.updatePull(created.number, { body: 'Updated body' });
  expect(updated).toMatchObject({ number: 43, body: 'Updated body' });
  await expect(github.updatePull(999, { body: 'Missing' })).rejects.toMatchObject({ code: 'NOT_FOUND' });

  // Closed PRs are not returned by findPullByHead.
  state.pulls[0]!.state = 'closed';
  await expect(github.findPullByHead({ head: 'factory/issue-42-abcd1234', base: 'main' })).resolves.toBeNull();

  // createPull also works when branchHeads has no explicit SHA for the head branch.
  const synthetic = await github.createPull({
    title: 'Second', body: '', head: 'factory/other', base: 'nonexistent-base', draft: false,
  });
  expect(synthetic).toMatchObject({ number: 44, headRef: 'factory/other', baseRef: 'nonexistent-base', draft: false });
  expect(synthetic.headSha).toMatch(/^c0/);
});

