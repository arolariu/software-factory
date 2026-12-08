import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { migrate } from '../../persistence/migrations.js';
import { createRunEffects } from '../../persistence/run-effects.js';
import { createRunStore } from '../../persistence/run-store.js';
import { createEffectsRunner, reconcileDelayMs } from '../effects-runner.js';
import { createFakePorts, seedRun } from '../fake-ports.js';
import { findingsComment, followUp, marker, reviewerPrompt } from '../instructions.js';
import type { PhaseContext, WorkModeStrategy } from '../phase.js';
import { pieceActions } from '../states.js';
import { visualEvidenceProblem } from '../pull-checks.js';
import type { CheckRun, Finding, Plan, PullFile, Verdict, WorkflowRunInfo, WorkMode } from '../types.js';
import { reviewing } from './reviewing.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const plan: Plan = {
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.', acceptanceChecks: ['Pages 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'Document the cursor.', acceptanceChecks: ['Docs name it'], dependsOn: ['p1'] },
  ],
};
const findings: Finding[] = [
  { severity: 'high', path: 'src/imports/cursor.ts', line: 12, summary: 'The cursor skips the last row.', suggestion: 'Use <=.' },
  { severity: 'low', path: 'docs/imports.md', summary: "The docs don't name the cursor.", suggestion: 'Name the cursor parameter.' },
];
const approved: Verdict = { verdict: 'approve', findings: [] };
const changes: Verdict = { verdict: 'changes_requested', findings };
const reply = (verdict: Verdict) => `I reviewed the pull request.\n\n\`\`\`json\n${JSON.stringify(verdict, null, 2)}\n\`\`\``;
const lint: CheckRun = { name: 'lint', status: 'completed', conclusion: 'failure', url: 'https://github.com/org/repo/runs/5' };
const testing: CheckRun = { name: 'test', status: 'in_progress', conclusion: null, url: null };
const held = (id: string, headSha: string, patch: Partial<WorkflowRunInfo> = {}): WorkflowRunInfo => ({
  id, status: 'completed', conclusion: 'action_required', event: 'pull_request', headSha, pullNumbers: [61],
  url: `https://github.com/org/repo/actions/runs/${id}`, ...patch,
});
const workflowFile: PullFile = { path: '.github/workflows/ci.yml', previousPath: null };
const workflowWait = ['Workflow changes need your approval on GitHub', 'p1'];
const thirtyMinutes = 1_800_000;
const tenMinutes = 600_000;

// A working run whose first piece is in review on pull request #61 at head sha-1. The implementer is seedRun's gpt-5, and
// the reviewer is a model from another family.
function fixture(options: { workMode?: WorkMode; plan?: Plan } = {}) {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.issues.push({
    ...ports.state.issues[0]!, number: 43, id: '100043', url: 'https://github.com/org/repo/issues/43',
    subIssueIds: [], blockedByIds: [], assigneeLogins: [],
  });
  ports.state.now = now;
  const run = seedRun(db, store, {
    workMode: options.workMode ?? 'factory_managed',
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: 'medium', sameFamily: false },
  });
  const selectedPlan = options.plan ?? plan;
  store.appendRevision(run.id, selectedPlan);
  store.decideRevision(run.id, 1, 'approve', null);
  store.createPieces(run.id, selectedPlan);
  store.transition(run.id, ['planning'], 'working');
  store.updatePiece(run.id, 'p1', {
    state: 'in_review', issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43', prNumber: 61,
    prUrl: 'https://github.com/org/repo/pull/61', headSha: 'sha-1', headRef: 'copilot/p1',
  });
  store.updatePiece(run.id, 'p2', { state: 'blocked' });
  ports.state.pulls.push({
    number: 61, url: 'https://github.com/org/repo/pull/61', headSha: 'sha-1', headRef: 'copilot/p1', headRepoId: '7', baseRef: 'main',
    state: 'open', merged: false, draft: true, authorLogin: 'Copilot', files: [{ path: 'src/imports/cursor.ts', previousPath: null }],
    complete: true, closingIssueNumbers: [43],
  });
  const followUps: { pieceId: string; text: string; subject: string }[] = [];
  const outcomes: ('sent' | 'pending' | 'failed')[] = [];
  const unused = () => Promise.reject(new Error('Reviewing only follows up.'));
  const workMode: WorkModeStrategy = {
    start: unused, observe: unused, retry: unused,
    async followUp(_ctx, piece, input) {
      followUps.push({ pieceId: piece.pieceId, ...input });
      return outcomes.shift() ?? 'sent';
    },
  };
  const runner = createEffectsRunner({ effects, store, now });
  let ids = 0;
  const ctx = (): PhaseContext => ({
    run: store.run(run.id)!, ports, store, effects: runner, workMode, now, newId: () => `id-${++ids}`, signal: undefined,
  });
  const tick = () => reviewing(ctx());
  const piece = () => store.pieces(run.id)[0]!;
  const rounds = () => store.rounds(run.id, 'p1');
  const reviewers = () => store.sessions(run.id).filter(({ role }) => role === 'reviewer');
  const approvals = () => ports.calls.filter((call) => call === 'github.approveWorkflowRun').length;
  const notes = () => store.activity(run.id, 100).filter(({ kind }) => kind === 'note').map(({ label, pieceId }) => [label, pieceId]);
  // The latest reviewer ends its turn with this reply, and GitHub updates its task.
  function answer(text: string) {
    const reviewer = reviewers().at(-1)!;
    ports.state.sessions.find(({ id }) => id === reviewer.sessionId)!.turns
      .set(reviewer.pendingTurnId!, { status: 'ended', text, activity: [], usage: null });
    const task = ports.state.tasks.find(({ id }) => id === reviewer.sessionId);
    if (task) task.updatedAt += 1;
  }
  // Starts a reviewer on the current head, which answers with this verdict, and reads it.
  async function review(verdict: Verdict) {
    await tick();
    answer(reply(verdict));
    await tick();
  }
  // Copilot pushes a new head to the pull request.
  function push(headSha: string, files?: PullFile[]) {
    const pull = ports.state.pulls[0]!;
    pull.headSha = headSha;
    if (files) pull.files = files;
  }
  // The implementer's revision ends on a new head, and the implementing phase puts the piece back in review.
  function revise(headSha: string) {
    push(headSha);
    store.updatePiece(run.id, 'p1', { state: 'in_review', headSha });
  }
  // Retry review, once offered, clears the piece's blocker.
  const retryReview = () => store.updatePiece(run.id, 'p1', { blocker: null });
  const retryReviewOffered = () => pieceActions({
    run: store.run(run.id)!, piece: piece(), implementerActive: false,
    reviewerActive: store.activeSession(run.id, 'reviewer', 'p1') !== undefined,
  }).retryReview.available;
  async function settleLater() {
    clock.now += reconcileDelayMs;
    await expect(runner.settle(ctx())).resolves.toEqual([]);
  }
  return {
    clock, effects, ports, run, store, followUps, outcomes, tick, piece, rounds, reviewers, approvals, notes, answer, review, push,
    revise, retryReview, retryReviewOffered, settleLater, ctx,
  };
}

it('approves a held run once for the current head', async () => {
  const { tick, ports, effects, run, piece, approvals } = fixture();
  ports.state.workflowRuns.push(
    held('901', 'sha-1'), held('902', 'sha-1', { status: 'action_required', conclusion: null, event: 'push' }),
    held('903', 'sha-0'), held('904', 'sha-1', { conclusion: 'success' }),
  );
  await tick();
  expect(approvals()).toBe(2);
  expect(ports.state.workflowRuns.map(({ id, status }) => [id, status]))
    .toEqual([['901', 'queued'], ['902', 'queued'], ['903', 'completed'], ['904', 'completed']]);
  for (const id of ['901', '902']) {
    expect(effects.find(run.id, 'approve_workflow_run', `approve:${id}:sha-1`))
      .toMatchObject({ pieceId: 'p1', state: 'confirmed', providerRef: id });
  }
  expect(piece()).toMatchObject({ blocker: null, checks: 'awaiting_approval' });

  // GitHub can still list an approved run as held for a while.
  Object.assign(ports.state.workflowRuns[0]!, { status: 'completed', conclusion: 'action_required' });
  await tick();
  expect(approvals()).toBe(2);
});

it('refuses a later head that adds workflow changes', async () => {
  const { tick, ports, piece, approvals, notes, push } = fixture();
  ports.state.workflowRuns.push(held('901', 'sha-1'));
  await tick();
  expect(approvals()).toBe(1);

  push('sha-2', [...ports.state.pulls[0]!.files, workflowFile]);
  ports.state.workflowRuns.push(held('902', 'sha-2'));
  await tick();
  await tick();
  expect(approvals()).toBe(1);
  expect(ports.state.workflowRuns[1]).toMatchObject({ id: '902', status: 'completed', conclusion: 'action_required' });
  expect(piece()).toMatchObject({ headSha: 'sha-2', blocker: 'workflow_approval', checks: 'awaiting_approval' });
  expect(notes()).toEqual([workflowWait]);

  // The requester approves the run on GitHub; it is queued, so its checks are still to come.
  Object.assign(ports.state.workflowRuns[1]!, { status: 'queued', conclusion: null });
  await tick();
  expect(piece()).toMatchObject({ blocker: null, checks: 'pending' });
});

it('does not approve when the file list is incomplete', async () => {
  const { tick, ports, piece, approvals, notes } = fixture();
  ports.state.pulls[0]!.complete = false;
  ports.state.workflowRuns.push(held('901', 'sha-1'));
  await tick();
  await tick();
  expect(approvals()).toBe(0);
  expect(piece()).toMatchObject({ blocker: 'workflow_approval', checks: 'awaiting_approval' });
  expect(notes()).toEqual([workflowWait]);
});

it("does not approve when the file list can't be read", async () => {
  const { tick, ports, piece, approvals } = fixture();
  ports.state.workflowRuns.push(held('901', 'sha-1'));
  ports.fault('github.pullFiles', 'refuse', 'PROVIDER_ERROR');
  await tick();
  expect(approvals()).toBe(0);
  expect(piece().blocker).toBe('workflow_approval');

  // A listing read in full and free of workflow changes lets the factory approve, and the piece then stops waiting.
  await tick();
  expect(approvals()).toBe(1);
  await tick();
  expect(piece().blocker).toBeNull();
});

it('leaves a rate-limited or refused file listing to the engine', async () => {
  const { tick, ports, piece, approvals } = fixture();
  ports.state.workflowRuns.push(held('901', 'sha-1'));
  ports.fault('github.pullFiles', 'rate_limit');
  await expect(tick()).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 5 });
  ports.fault('github.pullFiles', 'reauth');
  await expect(tick()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  ports.fault('github.pullFiles', 'refuse');
  await expect(tick()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(approvals()).toBe(0);
  expect(piece().blocker).toBeNull();
});

it("keeps the piece waiting when the workflow runs can't be read", async () => {
  const { tick, ports, store, run, piece } = fixture();
  store.updatePiece(run.id, 'p1', { blocker: 'workflow_approval', checks: 'awaiting_approval' });
  ports.fault('github.workflowRuns', 'refuse', 'PROVIDER_ERROR');
  await expect(tick()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(ports.calls).toEqual(['github.pull', 'github.workflowRuns']);
  expect(piece()).toMatchObject({ blocker: 'workflow_approval', checks: 'awaiting_approval' });
});

it('does not approve waiting or dynamic runs', async () => {
  const { tick, ports, piece, approvals } = fixture();
  ports.state.workflowRuns.push(
    held('901', 'sha-1', { status: 'waiting', conclusion: null }), held('902', 'sha-1', { event: 'dynamic' }),
    held('903', 'sha-1', { status: 'action_required', conclusion: null, event: 'dynamic' }),
  );
  await tick();
  expect(approvals()).toBe(0);
  expect(ports.calls).not.toContain('github.pullFiles');
  // The waiting run is a deployment that only the requester can approve.
  expect(piece()).toMatchObject({ blocker: 'deployment_approval', checks: 'awaiting_approval' });
});

it('waits for the requester while a deployment on the head awaits approval', async () => {
  const { tick, ports, piece, notes, approvals } = fixture();
  ports.state.workflowRuns.push(held('901', 'sha-1'), held('902', 'sha-1', { status: 'waiting', conclusion: null }));
  await tick();
  await tick();
  expect(approvals()).toBe(1);
  expect(ports.state.workflowRuns.map(({ id, status }) => [id, status])).toEqual([['901', 'queued'], ['902', 'waiting']]);
  expect(piece()).toMatchObject({ blocker: 'deployment_approval', checks: 'awaiting_approval' });
  expect(notes()).toEqual([['A deployment is waiting for approval on GitHub', 'p1']]);
});

it('notes each change between waiting for workflow changes and for a deployment', async () => {
  const { tick, ports, piece, notes, approvals } = fixture();
  ports.state.pulls[0]!.files.push(workflowFile);
  ports.state.workflowRuns.push(held('901', 'sha-1'), held('902', 'sha-1', { status: 'waiting', conclusion: null }));
  await tick();
  await tick();
  expect(piece().blocker).toBe('workflow_approval');
  expect(notes()).toEqual([workflowWait]);

  // The requester approves the held run on GitHub, and the deployment still waits.
  Object.assign(ports.state.workflowRuns[0]!, { status: 'queued', conclusion: null });
  await tick();
  await tick();
  expect(piece().blocker).toBe('deployment_approval');
  expect(notes()).toEqual([['A deployment is waiting for approval on GitHub', 'p1'], workflowWait]);
  expect(approvals()).toBe(0);
});

it('keeps a piece from being ready until its waiting deployment completes', async () => {
  const { tick, ports, clock, piece, rounds, review } = fixture();
  ports.state.workflowRuns.push(held('901', 'sha-1', { status: 'waiting', conclusion: null }));
  await review(approved);
  expect(rounds()[0]!.state).toBe('posted');
  clock.now += 7_200_000;
  await tick();
  expect(piece()).toMatchObject({
    state: 'in_review', blocker: 'deployment_approval', checks: 'awaiting_approval', checksWaitStartedAt: null,
  });

  // The requester approves the deployment on GitHub, and it completes.
  Object.assign(ports.state.workflowRuns[0]!, { status: 'completed', conclusion: 'success' });
  ports.state.checkRuns.set('sha-1', [{ name: 'deploy', status: 'completed', conclusion: 'success', url: null }]);
  await tick();
  expect(piece()).toMatchObject({ state: 'ready', blocker: null, checks: 'passed', openFindings: 0 });
});

it('keeps an approved piece waiting for checks while the runs it approved have none yet', async () => {
  const { tick, ports, piece, rounds, review } = fixture();
  ports.state.workflowRuns.push(held('901', 'sha-1'));
  await review(approved);
  expect(ports.state.workflowRuns[0]!.status).toBe('queued');
  expect(piece()).toMatchObject({ state: 'in_review', checks: 'pending' });
  expect(rounds()[0]!.state).toBe('posted');

  Object.assign(ports.state.workflowRuns[0]!, { status: 'completed', conclusion: 'success' });
  ports.state.checkRuns.set('sha-1', [{ name: 'test', status: 'completed', conclusion: 'success', url: null }]);
  await tick();
  expect(piece()).toMatchObject({ state: 'ready', checks: 'passed', openFindings: 0 });
});

it("does not wait for Copilot's own agent runs", async () => {
  const { ports, piece, review } = fixture();
  ports.state.workflowRuns.push(held('901', 'sha-1', { status: 'in_progress', conclusion: null, event: 'dynamic' }));
  await review(approved);
  expect(piece()).toMatchObject({ state: 'ready', checks: 'none', openFindings: 0 });
});

it('waits for the requester when an approval is refused', async () => {
  const { tick, ports, effects, run, piece, approvals } = fixture();
  ports.state.workflowRuns.push(held('901', 'sha-1'));
  ports.fault('github.approveWorkflowRun', 'refuse');
  await tick();
  await tick();
  expect(approvals()).toBe(1);
  expect(effects.find(run.id, 'approve_workflow_run', 'approve:901:sha-1'))
    .toMatchObject({ state: 'failed', problemCode: 'ACCESS_DENIED' });
  expect(piece()).toMatchObject({ blocker: 'workflow_approval', checks: 'awaiting_approval' });
});

it('approves nothing when the head moves while its files are read', async () => {
  const { tick, ports, piece, approvals, push } = fixture();
  ports.state.pulls[0]!.files.push(workflowFile);
  ports.state.workflowRuns.push(held('901', 'sha-1'), held('902', 'sha-2'));
  const pullFiles = ports.github.pullFiles;
  vi.spyOn(ports.github, 'pullFiles').mockImplementationOnce(async (number) => {
    // Copilot pushes a head that reverts the workflow change while the files are listed.
    push('sha-2', [{ path: 'src/imports/cursor.ts', previousPath: null }]);
    return pullFiles(number);
  });
  await tick();
  expect(approvals()).toBe(0);

  // The next tick checks the new head, whose own held run executes its clean workflows.
  await tick();
  expect(piece().headSha).toBe('sha-2');
  expect(approvals()).toBe(1);
  expect(ports.state.workflowRuns.map(({ id, status }) => [id, status])).toEqual([['901', 'completed'], ['902', 'queued']]);
});

it("starts the reviewer on the PR head branch with another family's model", async () => {
  const { tick, ports, effects, run, clock, piece, rounds, reviewers } = fixture();
  await tick();
  const reviewer = reviewers()[0]!;
  expect(reviewers()).toEqual([expect.objectContaining({
    role: 'reviewer', pieceId: 'p1', workMode: 'factory_managed', model: 'claude-sonnet-4', reasoningEffort: 'medium',
    sessionId: 'id-1', pendingTurnId: 'id-2', headSha: 'sha-1', sessionUrl: 'https://github.com/copilot/tasks/id-1', active: true,
  })]);
  const prompt = reviewerPrompt({ piece: plan.pieces[0]!, planSummary: plan.summary, pullNumber: 61, headSha: 'sha-1' });
  expect(ports.state.sessions).toEqual([{
    id: 'id-1', branch: 'copilot/p1', model: 'claude-sonnet-4', reasoningEffort: 'medium', prompts: [{ turnId: 'id-2', prompt }],
    turns: new Map([['id-2', { status: 'pending', activity: [] }]]),
  }]);
  expect(effects.find(run.id, 'create_session', `session:${reviewer.id}`))
    .toMatchObject({ pieceId: 'p1', state: 'confirmed', providerRef: 'id-1' });
  expect(rounds()).toEqual([expect.objectContaining({
    attempt: 1, headSha: 'sha-1', reviewerSession: reviewer.id, state: 'reviewing', counted: false, verdict: null,
  })]);
  expect(ports.calls).toEqual(['github.pull', 'github.workflowRuns', 'github.checkRuns', 'github.statuses', 'sessions.start']);

  ports.state.tasks[0]!.usage = { aiCredits: 0.5, premiumRequests: 1 };
  await tick();
  expect(ports.calls.slice(5)).toEqual([
    'github.pull', 'github.workflowRuns', 'github.checkRuns', 'github.statuses', 'tasks.task', 'sessions.readTurn',
  ]);
  expect(reviewers()).toEqual([expect.objectContaining({
    active: true, providerState: 'in_progress', observedAt: clock.now, usageSource: 'tasks_api',
    usage: { aiCredits: 0.5, premiumRequests: 1 },
  })]);
  expect(piece()).toMatchObject({ state: 'in_review', checks: 'none' });
  expect(rounds()).toHaveLength(1);
});

it('starts the reviewer once after an ambiguous start', async () => {
  const { tick, ports, rounds, reviewers, settleLater } = fixture();
  ports.fault('sessions.start', 'lose');
  await tick();
  await tick();
  expect(ports.calls.filter((call) => call === 'sessions.start')).toHaveLength(1);
  expect(rounds()).toEqual([]);

  await settleLater();
  await tick();
  expect(ports.state.sessions.map(({ id }) => id)).toEqual(['id-1']);
  expect(reviewers().map(({ sessionId, pendingTurnId, active }) => [sessionId, pendingTurnId, active]))
    .toEqual([['id-1', 'id-2', true]]);
  expect(rounds()).toEqual([expect.objectContaining({ attempt: 1, headSha: 'sha-1', state: 'reviewing' })]);
});

it('retries a reviewer start proven absent with its reserved session and turn', async () => {
  const { tick, ports, rounds, settleLater } = fixture();
  ports.fault('sessions.start', 'refuse', 'PROVIDER_ERROR');
  await tick();
  await settleLater();
  await tick();
  expect(ports.state.sessions.map(({ id, prompts }) => [id, prompts.map(({ turnId }) => turnId)])).toEqual([['id-1', ['id-2']]]);
  expect(rounds()).toEqual([expect.objectContaining({ attempt: 1, state: 'reviewing' })]);
});

it('posts findings once after an ambiguous comment', async () => {
  const { tick, answer, ports, run, rounds, settleLater } = fixture();
  await tick();
  answer(reply(changes));
  ports.fault('github.createComment', 'lose');
  await tick();
  expect(rounds()).toEqual([expect.objectContaining({ state: 'reviewing', verdict: changes, commentId: null })]);

  // The saved verdict waits on the comment's outcome: it is neither read nor posted again.
  const calls = ports.calls.length;
  await tick();
  expect(ports.calls.slice(calls)).toEqual(['github.pull', 'github.workflowRuns', 'github.checkRuns', 'github.statuses']);

  await settleLater();
  await tick();
  const body = findingsComment({
    attempt: 1, headSha: 'sha-1', verdict: changes, reviewerModel: 'claude-sonnet-4', marker: marker(run.id, 'findings:p1:1'),
  });
  expect(ports.state.comments).toEqual([{ id: '9001', issueNumber: 61, authorLogin: 'alice', body }]);
  expect(rounds()).toEqual([expect.objectContaining({ state: 'followed_up', commentId: '9001' })]);
});

it('discards a verdict when the head moves before the follow-up', async () => {
  const { tick, answer, ports, piece, rounds, reviewers, followUps, push } = fixture();
  await tick();
  answer(reply(changes));
  const createComment = ports.github.createComment;
  vi.spyOn(ports.github, 'createComment').mockImplementationOnce(async (number, body) => {
    const comment = await createComment(number, body);
    push('sha-2');
    return comment;
  });
  await tick();
  expect(followUps).toEqual([]);
  expect(rounds()).toEqual([expect.objectContaining({
    attempt: 1, headSha: 'sha-1', state: 'discarded', counted: false, verdict: changes, commentId: '9001',
  })]);
  expect(piece()).toMatchObject({ state: 'in_review', roundsUsed: 0 });

  await tick();
  expect(piece().headSha).toBe('sha-2');
  expect(reviewers().map(({ headSha, active }) => [headSha, active])).toEqual([['sha-1', false], ['sha-2', true]]);
  expect(rounds().map(({ attempt, headSha, state }) => [attempt, headSha, state]))
    .toEqual([[1, 'sha-1', 'discarded'], [2, 'sha-2', 'reviewing']]);
});

it('discards a verdict when the head moves before its findings are posted', async () => {
  const { tick, answer, ports, rounds, reviewers, push } = fixture();
  await tick();
  answer(reply(changes));
  const readTurn = ports.sessions.readTurn;
  vi.spyOn(ports.sessions, 'readTurn').mockImplementationOnce(async (input, signal) => {
    push('sha-2');
    return readTurn(input, signal);
  });
  await tick();
  expect(rounds()).toEqual([expect.objectContaining({ state: 'discarded', verdict: null, commentId: null })]);
  expect(reviewers()[0]!.active).toBe(false);
  expect(ports.state.comments).toEqual([]);
});

it('discards the round under way and stops its reviewer when the head moves', async () => {
  const { tick, ports, piece, rounds, reviewers, push } = fixture();
  await tick();
  push('sha-2');
  await tick();
  expect(piece()).toMatchObject({ headSha: 'sha-2', headRef: 'copilot/p1' });
  expect(rounds().map(({ attempt, headSha, state }) => [attempt, headSha, state]))
    .toEqual([[1, 'sha-1', 'discarded'], [2, 'sha-2', 'reviewing']]);
  expect(reviewers().map(({ headSha, active }) => [headSha, active])).toEqual([['sha-1', false], ['sha-2', true]]);
  expect(ports.state.sessions[1]!.prompts).toEqual([{
    turnId: 'id-4', prompt: reviewerPrompt({ piece: plan.pieces[0]!, planSummary: plan.summary, pullNumber: 61, headSha: 'sha-2' }),
  }]);
});

it('waits for pending checks for at most 30 minutes', async () => {
  const { tick, ports, clock, piece, rounds, review } = fixture();
  ports.state.checkRuns.set('sha-1', [testing]);
  await review(approved);
  const started = clock.now;
  expect(piece()).toMatchObject({ state: 'in_review', checks: 'pending', checksWaitStartedAt: started });
  expect(rounds()[0]!.state).toBe('posted');

  clock.now = started + thirtyMinutes - 1;
  await tick();
  expect(piece()).toMatchObject({ state: 'in_review', checksWaitStartedAt: started });
  clock.now = started + thirtyMinutes;
  await tick();
  expect(piece()).toMatchObject({ state: 'ready', checks: 'pending', openFindings: 0 });
  expect(rounds()).toEqual([expect.objectContaining({ state: 'concluded', counted: false })]);
});

it('restarts the checks wait on a new head', async () => {
  const { tick, answer, ports, clock, piece, rounds, review, push } = fixture();
  ports.state.checkRuns.set('sha-1', [testing]);
  ports.state.checkRuns.set('sha-2', [testing]);
  await review(approved);
  const started = clock.now;
  expect(piece().checksWaitStartedAt).toBe(started);

  clock.now += 1_200_000;
  push('sha-2');
  await tick();
  expect(piece()).toMatchObject({ headSha: 'sha-2', checksWaitStartedAt: null });
  expect(rounds().map(({ headSha, state }) => [headSha, state])).toEqual([['sha-1', 'discarded'], ['sha-2', 'reviewing']]);

  answer(reply(approved));
  await tick();
  expect(piece().checksWaitStartedAt).toBe(started + 1_200_000);
  clock.now = started + thirtyMinutes;
  await tick();
  expect(piece().state).toBe('in_review');
});

type Fixture = ReturnType<typeof fixture>;
// Runs GitHub holds on the head stay held until the requester approves them on GitHub.
const holds = [
  { reason: 'the pull request changes workflows', hold: ({ ports }: Fixture) => ports.state.pulls[0]!.files.push(workflowFile) },
  { reason: 'their approval is refused', hold: ({ ports }: Fixture) => ports.fault('github.approveWorkflowRun', 'refuse') },
];

it.each(holds)('waits the full time for checks held because $reason once they are approved', async ({ hold }) => {
  const f = fixture();
  const { tick, ports, clock, piece, rounds, review } = f;
  hold(f);
  ports.state.workflowRuns.push(held('901', 'sha-1'));
  await review(approved);
  expect(rounds()[0]!.state).toBe('posted');
  expect(piece()).toMatchObject({
    state: 'in_review', blocker: 'workflow_approval', checks: 'awaiting_approval', checksWaitStartedAt: null,
  });

  clock.now += 2_400_000;
  await tick();
  expect(piece().checksWaitStartedAt).toBeNull();
  Object.assign(ports.state.workflowRuns[0]!, { status: 'queued', conclusion: null });
  await tick();
  const started = clock.now;
  expect(piece()).toMatchObject({ blocker: null, checks: 'pending', checksWaitStartedAt: started });

  clock.now = started + thirtyMinutes - 1;
  await tick();
  expect(piece().state).toBe('in_review');
  clock.now = started + thirtyMinutes;
  await tick();
  expect(piece()).toMatchObject({ state: 'ready', checks: 'pending', openFindings: 0 });
});

it('follows up on a check that fails once held runs are approved', async () => {
  const { tick, ports, run, clock, piece, followUps, review } = fixture();
  ports.state.pulls[0]!.files.push(workflowFile);
  ports.state.workflowRuns.push(held('901', 'sha-1'));
  await review(approved);
  clock.now += 2_400_000;
  Object.assign(ports.state.workflowRuns[0]!, { status: 'queued', conclusion: null });
  await tick();
  expect(piece()).toMatchObject({ state: 'in_review', checks: 'pending', checksWaitStartedAt: clock.now });

  clock.now += 600_000;
  Object.assign(ports.state.workflowRuns[0]!, { status: 'completed', conclusion: 'failure' });
  ports.state.checkRuns.set('sha-1', [lint]);
  await tick();
  const subject = 'mention:p1:1';
  const failingChecks = [{ name: 'lint', url: 'https://github.com/org/repo/runs/5' }];
  expect(followUps).toEqual([{
    pieceId: 'p1', subject,
    text: followUp({ workMode: 'factory_managed', findings: [], failingChecks, marker: marker(run.id, subject) }),
  }]);
  expect(piece()).toMatchObject({ state: 'revising', roundsUsed: 1, checks: 'failed', checksWaitStartedAt: null });
});

it('stops the checks wait while a new run on the head is held', async () => {
  const { tick, ports, clock, piece, review } = fixture();
  ports.state.checkRuns.set('sha-1', [testing]);
  await review(approved);
  expect(piece().checksWaitStartedAt).toBe(clock.now);

  // Marking the pull request ready for review starts another run on the same head, which GitHub holds.
  ports.state.workflowRuns.push(held('901', 'sha-1'));
  ports.fault('github.approveWorkflowRun', 'refuse');
  clock.now += 1_200_000;
  await tick();
  expect(piece()).toMatchObject({ state: 'in_review', checks: 'awaiting_approval', checksWaitStartedAt: null });

  clock.now += 2_400_000;
  Object.assign(ports.state.workflowRuns[0]!, { status: 'queued', conclusion: null });
  await tick();
  expect(piece()).toMatchObject({ state: 'in_review', checks: 'pending', checksWaitStartedAt: clock.now });
});

it('holds a reviewed frontend piece until the pull has both real screenshots', async () => {
  const { ports, review, tick, piece, store, run } = fixture();
  ports.state.issues[1]!.labels = ['accessibility'];
  await review(approved);
  expect(piece().state).toBe('in_review');
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  ports.state.pulls[0]!.body = '## Before and after\n![Before: previous view](https://example.test/before.png)\n' +
    '![After: updated view](https://example.test/after.png)';
  await tick();
  expect(piece().state).toBe('ready');
});

it('does not apply the parent frontend label to an unrelated backend piece', async () => {
  const { ports, review, piece } = fixture();
  ports.state.issues[0]!.labels = ['frontend'];
  await review(approved);
  expect(piece().state).toBe('ready');
});

it('re-evaluates the parent label for an applicable UI piece', async () => {
  const uiPlan: Plan = { ...plan, pieces: [
    { ...plan.pieces[0]!, title: 'Update the user interface', scope: 'Change the settings panel.' },
    plan.pieces[1]!,
  ] };
  const { ctx, ports } = fixture({ plan: uiPlan });
  const pull = ports.state.pulls[0]!;
  expect(await visualEvidenceProblem(ctx(), pull, 43)).toBeNull();
  ports.state.issues[0]!.labels = ['frontend'];
  expect(await visualEvidenceProblem(ctx(), pull, 43)).toContain('## Before and after');
  ports.state.issues[0]!.labels = [];
  expect(await visualEvidenceProblem(ctx(), pull, 43)).toBeNull();
});

it('marks the piece ready when the reviewer approves and the checks pass', async () => {
  const { ports, run, piece, rounds, followUps, review } = fixture();
  ports.state.checkRuns.set('sha-1', [{ name: 'test', status: 'completed', conclusion: 'success', url: null }]);
  const nit: Verdict = { verdict: 'approve', findings: [findings[1]!] };
  await review(nit);
  expect(piece()).toMatchObject({
    state: 'ready', checks: 'passed', checksPassed: 1, checksTotal: 1, openFindings: 0, roundsUsed: 0, blocker: null,
  });
  expect(rounds()).toEqual([expect.objectContaining({ state: 'concluded', counted: false, verdict: nit, commentId: '9001' })]);
  const body = findingsComment({
    attempt: 1, headSha: 'sha-1', verdict: nit, reviewerModel: 'claude-sonnet-4', marker: marker(run.id, 'findings:p1:1'),
  });
  expect(ports.state.comments.map(({ issueNumber, body: posted }) => [issueNumber, posted])).toEqual([[61, body]]);
  expect(followUps).toEqual([]);
});

it('saves how many checks passed with the checks state', async () => {
  const { tick, ports, piece } = fixture();
  ports.state.checkRuns.set('sha-1', [lint, testing, { name: 'build', status: 'completed', conclusion: 'success', url: null }]);
  ports.state.statuses.set('sha-1', [{ context: 'deploy', state: 'success', url: null }]);
  await tick();
  expect(piece()).toMatchObject({ checks: 'failed', checksPassed: 2, checksTotal: 4 });
});

it("reads the verdict while the reviewer's task isn't listed yet", async () => {
  const { tick, answer, ports, piece, reviewers } = fixture();
  await tick();
  ports.state.tasks = [];
  answer(reply(approved));
  await tick();
  expect(reviewers()[0]).toMatchObject({ active: false, providerState: null });
  expect(piece()).toMatchObject({ state: 'ready', checks: 'none', openFindings: 0 });
});

it('follows up factory-managed work by resuming the implementer session', async () => {
  const failingChecks = [{ name: 'lint', url: 'https://github.com/org/repo/runs/5' }];
  const { ports, run, piece, rounds, followUps, review } = fixture();
  ports.state.checkRuns.set('sha-1', [lint]);
  await review(changes);
  const subject = 'mention:p1:1';
  const text = followUp({ workMode: 'factory_managed', findings, failingChecks, marker: marker(run.id, subject) });
  expect(followUps).toEqual([{ pieceId: 'p1', subject, text }]);
  expect(text.startsWith('@copilot ')).toBe(false);
  expect(text.endsWith(marker(run.id, subject))).toBe(false);
  expect(piece()).toMatchObject({ state: 'revising', roundsUsed: 1, checksWaitStartedAt: null });
  expect(rounds()).toEqual([expect.objectContaining({ state: 'followed_up', counted: true, commentId: '9001' })]);
});

it('follows up on checks that fail while the piece waits for them', async () => {
  const { tick, ports, run, piece, followUps, review } = fixture();
  ports.state.checkRuns.set('sha-1', [testing]);
  await review(approved);
  expect(piece().checksWaitStartedAt).not.toBeNull();

  ports.state.checkRuns.set('sha-1', [{ ...testing, status: 'completed', conclusion: 'failure' }]);
  await tick();
  const subject = 'mention:p1:1';
  const failingChecks = [{ name: 'test', url: null }];
  expect(followUps).toEqual([{
    pieceId: 'p1', subject,
    text: followUp({ workMode: 'factory_managed', findings: [], failingChecks, marker: marker(run.id, subject) }),
  }]);
  expect(piece()).toMatchObject({ state: 'revising', roundsUsed: 1, checks: 'failed', checksWaitStartedAt: null });
});

it('retries a pending follow-up with the same subject and text', async () => {
  const { tick, piece, rounds, followUps, outcomes, review } = fixture();
  outcomes.push('pending');
  await review(changes);
  expect(piece()).toMatchObject({ state: 'in_review', roundsUsed: 0, blocker: null });
  expect(rounds()[0]!.state).toBe('posted');

  await tick();
  expect(followUps).toHaveLength(2);
  expect(followUps[1]).toEqual(followUps[0]);
  expect(followUps[0]!.subject).toBe('mention:p1:1');
  expect(piece()).toMatchObject({ state: 'revising', roundsUsed: 1 });
});

it('blocks with implementer_failed when the follow-up fails', async () => {
  const { tick, ports, piece, rounds, outcomes, review } = fixture();
  outcomes.push('failed');
  await review(changes);
  expect(piece()).toMatchObject({ state: 'in_review', blocker: 'implementer_failed', roundsUsed: 0 });
  expect(rounds()).toEqual([expect.objectContaining({ state: 'failed', counted: false, verdict: changes })]);
  const calls = ports.calls.length;
  await tick();
  expect(ports.calls).toHaveLength(calls);
});

it('ends the checks wait when the follow-up fails', async () => {
  const { tick, ports, piece, outcomes, review } = fixture();
  ports.state.checkRuns.set('sha-1', [testing]);
  await review(approved);
  expect(piece().checksWaitStartedAt).not.toBeNull();
  ports.state.checkRuns.set('sha-1', [{ ...testing, status: 'completed', conclusion: 'failure' }]);
  outcomes.push('failed');
  await tick();
  expect(piece()).toMatchObject({ state: 'in_review', blocker: 'implementer_failed', checksWaitStartedAt: null });
});

it('reviews the head afresh once a piece whose follow-up failed is back in review', async () => {
  const { tick, answer, store, run, piece, rounds, reviewers, followUps, outcomes, review } = fixture();
  outcomes.push('failed');
  await review(changes);

  // Retry piece runs the implementer again, and its turn ends on the same head.
  store.updatePiece(run.id, 'p1', { state: 'in_review', blocker: null });
  await tick();
  expect(reviewers().map(({ sessionId, active }) => [sessionId, active])).toEqual([['id-1', false], ['id-3', true]]);
  expect(rounds().map(({ attempt, headSha, state }) => [attempt, headSha, state]))
    .toEqual([[1, 'sha-1', 'failed'], [2, 'sha-1', 'reviewing']]);

  answer(reply(changes));
  await tick();
  expect(followUps.map(({ subject }) => subject)).toEqual(['mention:p1:1', 'mention:p1:2']);
  expect(piece()).toMatchObject({ state: 'revising', roundsUsed: 1, blocker: null });
});

it('marks the piece ready with open findings after 2 rounds', async () => {
  const { ports, piece, rounds, followUps, review, revise } = fixture();
  await review(changes);
  revise('sha-2');
  await review(changes);
  expect(piece()).toMatchObject({ state: 'revising', roundsUsed: 2 });

  revise('sha-3');
  ports.state.checkRuns.set('sha-3', [lint]);
  await review(changes);
  expect(piece()).toMatchObject({ state: 'ready', roundsUsed: 2, checks: 'failed', openFindings: 3 });
  expect(rounds().map(({ attempt, headSha, state, counted }) => [attempt, headSha, state, counted])).toEqual([
    [1, 'sha-1', 'followed_up', true], [2, 'sha-2', 'followed_up', true], [3, 'sha-3', 'concluded', false],
  ]);
  expect(followUps.map(({ subject }) => subject)).toEqual(['mention:p1:1', 'mention:p1:2']);
});

it.each([
  { roundsUsed: 0, state: 'revising' },
  { roundsUsed: 2, state: 'ready' },
] as const)('stops waiting for workflow approval once the piece is $state', async ({ roundsUsed, state }) => {
  const { ports, store, run, piece, notes, review } = fixture();
  store.updatePiece(run.id, 'p1', { roundsUsed });
  ports.state.pulls[0]!.files.push(workflowFile);
  ports.state.workflowRuns.push(held('901', 'sha-1'));
  await review(changes);
  expect(notes()).toEqual([workflowWait]);
  expect(piece()).toMatchObject({ state, blocker: null, checks: 'awaiting_approval' });
});

it('blocks with reviewer_failed on an invalid verdict', async () => {
  const { tick, answer, ports, piece, rounds, reviewers, retryReview, retryReviewOffered } = fixture();
  await tick();
  answer('The pull request looks good to me.');
  await tick();
  expect(rounds()).toEqual([expect.objectContaining({ state: 'failed', verdict: null })]);
  expect(piece()).toMatchObject({ state: 'in_review', blocker: 'reviewer_failed' });
  expect(reviewers()[0]!.active).toBe(false);
  expect(ports.state.comments).toEqual([]);
  expect(retryReviewOffered()).toBe(true);
  const calls = ports.calls.length;
  await tick();
  expect(ports.calls).toHaveLength(calls);

  retryReview();
  await tick();
  expect(reviewers().map(({ sessionId, active }) => [sessionId, active])).toEqual([['id-1', false], ['id-3', true]]);
  expect(rounds().map(({ attempt, state }) => [attempt, state])).toEqual([[1, 'failed'], [2, 'reviewing']]);
});

it("blocks with reviewer_failed when the reviewer's task fails", async () => {
  const { tick, ports, piece, rounds, reviewers, retryReview } = fixture();
  for (const state of ['failed', 'timed_out', 'cancelled'] as const) {
    await tick();
    ports.state.tasks.at(-1)!.state = state;
    await tick();
    expect(piece().blocker).toBe('reviewer_failed');
    expect(reviewers().at(-1)).toMatchObject({ active: false, providerState: state });
    retryReview();
  }
  expect(rounds().map(({ attempt, state }) => [attempt, state])).toEqual([[1, 'failed'], [2, 'failed'], [3, 'failed']]);
  expect(ports.calls).not.toContain('sessions.readTurn');
});

it('fails a review whose turn is still missing after 10 minutes', async () => {
  const { tick, ports, clock, piece, rounds, reviewers, retryReviewOffered } = fixture();
  await tick();
  ports.state.sessions[0]!.turns.clear();
  const started = rounds()[0]!.createdAt;
  clock.now = started + tenMinutes - 1;
  await tick();
  expect(rounds()[0]!.state).toBe('reviewing');

  // The first prompt, sent once more, never shows up either.
  ports.state.sessions[0]!.turns.clear();
  clock.now = started + tenMinutes;
  await tick();
  expect(rounds()).toEqual([expect.objectContaining({ state: 'failed' })]);
  expect(reviewers()[0]).toMatchObject({ active: false, providerState: 'in_progress' });
  expect(piece()).toMatchObject({ state: 'in_review', blocker: 'reviewer_failed' });
  expect(retryReviewOffered()).toBe(true);
  expect(ports.calls.filter((call) => call === 'sessions.send')).toHaveLength(1);
});

it("sends the reviewer's first prompt once more when a start confirmed by reconciliation never delivered it", async () => {
  const { tick, answer, ports, piece, rounds, settleLater } = fixture();
  ports.fault('sessions.start', 'lose');
  await tick();
  Object.assign(ports.state.sessions[0]!, { prompts: [], turns: new Map() });
  await settleLater();
  await tick();
  expect(rounds()).toEqual([expect.objectContaining({ attempt: 1, state: 'reviewing' })]);
  await tick();
  const prompt = reviewerPrompt({ piece: plan.pieces[0]!, planSummary: plan.summary, pullNumber: 61, headSha: 'sha-1' });
  expect(ports.state.sessions[0]?.prompts).toEqual([{ turnId: 'id-2', prompt }]);

  answer(reply(approved));
  await tick();
  expect(piece()).toMatchObject({ state: 'ready', checks: 'none' });
  expect(ports.calls.filter((call) => call === 'sessions.send')).toHaveLength(1);
});

it("blocks with reviewer_failed when the reviewer's first prompt is refused when sent again", async () => {
  const { tick, ports, piece, rounds, notes } = fixture();
  await tick();
  ports.state.sessions[0]!.turns.clear();
  ports.fault('sessions.send', 'refuse', 'NOT_FOUND');
  await tick();
  expect(rounds()).toEqual([expect.objectContaining({ state: 'failed' })]);
  expect(piece().blocker).toBe('reviewer_failed');
  expect(notes()).toEqual([['Refused: resume session for piece p1 (NOT_FOUND)', 'p1']]);
});

it('fails a review whose reviewer stopped without ending its turn after 10 minutes', async () => {
  const { tick, ports, clock, piece, rounds, reviewers, retryReview } = fixture();
  for (const state of ['idle', 'completed'] as const) {
    await tick();
    ports.state.tasks.at(-1)!.state = state;
    const started = rounds().at(-1)!.createdAt;
    clock.now = started + tenMinutes - 1;
    await tick();
    expect(rounds().at(-1)!.state).toBe('reviewing');

    clock.now = started + tenMinutes;
    await tick();
    expect(rounds().at(-1)!.state).toBe('failed');
    expect(reviewers().at(-1)).toMatchObject({ active: false, providerState: state });
    expect(piece().blocker).toBe('reviewer_failed');
    retryReview();
  }
});

it('keeps waiting for a reviewer still at work after 10 minutes', async () => {
  const { tick, ports, clock, piece, rounds, reviewers } = fixture();
  await tick();
  const task = ports.state.tasks[0]!;
  for (const state of ['queued', 'in_progress'] as const) {
    task.state = state;
    clock.now += tenMinutes;
    await tick();
  }
  // With no task to say otherwise, a turn still pending is work under way.
  ports.state.tasks = [];
  clock.now += tenMinutes;
  await tick();
  expect(rounds()).toEqual([expect.objectContaining({ state: 'reviewing' })]);
  expect(reviewers()[0]!.active).toBe(true);
  expect(piece().blocker).toBeNull();
});

it("blocks with reviewer_failed when the reviewer can't start", async () => {
  const { tick, ports, piece, rounds, reviewers, notes, retryReview, retryReviewOffered } = fixture();
  ports.fault('sessions.start', 'refuse');
  await tick();
  expect(piece().blocker).toBe('reviewer_failed');
  expect(reviewers().map(({ active }) => active)).toEqual([false]);
  expect(rounds()).toEqual([]);
  expect(notes()).toEqual([['Refused: create session for piece p1 (ACCESS_DENIED)', 'p1']]);
  expect(retryReviewOffered()).toBe(true);

  retryReview();
  await tick();
  expect(reviewers().map(({ sessionId, active }) => [sessionId, active])).toEqual([['id-1', false], ['id-3', true]]);
  expect(rounds()).toEqual([expect.objectContaining({ attempt: 1, state: 'reviewing' })]);
});

it('blocks with reviewer_failed when the reviewer start keeps failing with PROVIDER_ERROR', async () => {
  const { tick, ports, piece, rounds, reviewers, notes, settleLater, retryReviewOffered } = fixture();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    ports.fault('sessions.start', 'refuse', 'PROVIDER_ERROR');
    await tick();
    expect(piece().blocker).toBeNull();
    await settleLater();
  }
  await tick();
  expect(piece().blocker).toBe('reviewer_failed');
  expect(reviewers().map(({ active }) => active)).toEqual([false]);
  expect(rounds()).toEqual([]);
  expect(notes()).toEqual([['Refused: create session for piece p1 (PROVIDER_ERROR)', 'p1']]);
  expect(retryReviewOffered()).toBe(true);
  expect(ports.calls.filter((call) => call === 'sessions.start')).toHaveLength(3);
});

it("blocks with reviewer_failed when the findings can't be posted", async () => {
  const { ports, piece, rounds, followUps, notes, review } = fixture();
  ports.fault('github.createComment', 'refuse');
  await review(changes);
  expect(rounds()).toEqual([expect.objectContaining({ state: 'failed', verdict: changes, commentId: null })]);
  expect(piece()).toMatchObject({ state: 'in_review', blocker: 'reviewer_failed', roundsUsed: 0 });
  expect(notes()).toEqual([['Refused: post comment for piece p1 (ACCESS_DENIED)', 'p1']]);
  expect(followUps).toEqual([]);
});

it('reviews only pieces in review', async () => {
  const { tick, ports, store, run } = fixture();
  for (const state of ['implementing', 'revising', 'ready', 'merged'] as const) {
    store.updatePiece(run.id, 'p1', { state });
    await tick();
  }
  expect(ports.calls).toEqual([]);
});

it('leaves a closed or missing pull request to the implementing phase', async () => {
  const { tick, ports, piece } = fixture();
  ports.state.pulls[0]!.state = 'closed';
  await tick();
  ports.state.pulls = [];
  await tick();
  expect(ports.calls).toEqual(['github.pull', 'github.pull']);
  expect(piece()).toMatchObject({ state: 'in_review', checks: null });
});

it('reviews each head at most once', async () => {
  const { tick, ports, store, run, rounds } = fixture();
  await tick();
  for (const state of ['followed_up', 'concluded'] as const) {
    store.updateRound(run.id, 'p1', 1, { state });
    await tick();
  }
  expect(rounds()).toHaveLength(1);
  expect(ports.calls.filter((call) => call === 'sessions.start')).toHaveLength(1);
});
