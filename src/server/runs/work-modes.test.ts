import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { migrate } from '../persistence/migrations.js';
import { createRunEffects } from '../persistence/run-effects.js';
import { createRunStore, type PiecePatch } from '../persistence/run-store.js';
import { createEffectsRunner } from './effects-runner.js';
import { createFakePorts, seedRun, type FakePull } from './fake-ports.js';
import { implementerInstructions, marker } from './instructions.js';
import type { PhaseContext } from './phase.js';
import { linkWaitMs } from './review-policy.js';
import type { AgentTask, Plan, PlanPiece, SessionUsage, TurnRead, WorkMode } from './types.js';
import { createWorkMode } from './work-modes.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const startedAt = 1_000_000;
const cursor: PlanPiece = {
  id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.', acceptanceChecks: ['Pages 10k rows'], dependsOn: [],
};
const docs: PlanPiece = {
  id: 'p2', title: 'Docs for large imports', scope: 'Document the cursor.', acceptanceChecks: ['Docs name it'], dependsOn: ['p1'],
};
const plan: Plan = { summary: 'Encode the cursor, then document large imports.', pieces: [cursor, docs] };
const instructions = (workMode: WorkMode) =>
  implementerInstructions({ workMode, piece: cursor, issueNumber: 43, parentNumber: 42, planSummary: plan.summary });
const pull = (number: number, patch: Partial<FakePull> = {}): FakePull => ({
  number, url: `https://github.com/org/repo/pull/${number}`, headSha: `head-${number}`, headRef: `copilot/pull-${number}`,
  headRepoId: '7', baseRef: 'main', state: 'open', merged: false, draft: true, authorLogin: 'Copilot', files: [], complete: true,
  closingIssueNumbers: [43], ...patch,
});
const agentTask = (id: string, patch: Partial<AgentTask> = {}): AgentTask => ({
  id, state: 'in_progress', createdAt: startedAt, updatedAt: startedAt, creatorId: '14', pullNumbers: [],
  url: `https://github.com/org/repo/copilot/tasks/${id}`, usage: null, error: null, ...patch,
});
const ended = (usage: SessionUsage | null = null): TurnRead => ({ status: 'ended', text: 'Opened a draft PR.', activity: [], usage });
const working = { kind: 'working' } as const;

function fixture(workMode: WorkMode = 'factory_managed') {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: startedAt };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store, { workMode });
  store.appendRevision(run.id, plan);
  store.decideRevision(run.id, 1, 'approve', null);
  store.createPieces(run.id, plan);
  store.transition(run.id, ['planning'], 'filing');
  store.transition(run.id, ['filing'], 'working');
  plan.pieces.forEach(({ id, title }, index) => {
    const number = 43 + index;
    const url = `https://github.com/org/repo/issues/${number}`;
    ports.state.issues.push({
      number, id: String(100_000 + number), url, state: 'open', title, body: '', assigneeLogins: [], authorLogin: 'alice',
      createdAt: 0, subIssueIds: [], blockedByIds: [], assignment: null,
    });
    store.updatePiece(run.id, id, { state: 'filed', issueNumber: number, issueId: String(100_000 + number), issueUrl: url });
  });
  const runner = createEffectsRunner({ effects, store, now });
  const strategy = createWorkMode(workMode);
  let ids = 0;
  const ctx = (): PhaseContext => ({
    run: store.run(run.id)!, ports, store, effects: runner, workMode: strategy, now, newId: () => `id-${++ids}`, signal: undefined,
  });
  const piece = () => store.pieces(run.id)[0]!;
  const patch = (piecePatch: PiecePatch) => store.updatePiece(run.id, 'p1', piecePatch);
  const rows = () => store.sessions(run.id).filter(({ role }) => role === 'implementer');
  const notes = () => store.activity(run.id, 100).filter(({ kind }) => kind === 'note').map(({ pieceId, label }) => [pieceId, label]);
  return {
    clock, store, effects, ports, run, runner, ctx, piece, patch, rows, notes,
    start: () => strategy.start(ctx(), piece()),
    observe: () => strategy.observe(ctx(), piece()),
    retry: () => strategy.retry(ctx(), piece()),
    followUp: (subject: string, text = 'Please revise this pull request.') => strategy.followUp(ctx(), piece(), { text, subject }),
  };
}

// A GitHub-managed piece whose assignment has produced the task `task-1` with draft PR #50.
async function linked(github: ReturnType<typeof fixture>, patch: Partial<AgentTask> = {}) {
  await github.start();
  github.ports.state.pulls.push(pull(50));
  const task = agentTask('task-1', { pullNumbers: [50], ...patch });
  github.ports.state.tasks.push(task);
  return { task, observation: await github.observe() };
}

it('factory-managed start reserves the session and sends implementer instructions', async () => {
  const { start, rows, piece, ports, effects, run } = fixture();
  await start();
  const [row] = rows();
  expect(row).toMatchObject({
    pieceId: 'p1', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high', sessionId: 'id-1', pendingTurnId: 'id-2',
    sessionUrl: 'https://github.com/copilot/tasks/id-1', active: true,
  });
  expect(ports.state.sessions).toEqual([{
    id: 'id-1', branch: 'main', model: 'gpt-5', reasoningEffort: 'high',
    prompts: [{ turnId: 'id-2', prompt: instructions('factory_managed') }], turns: new Map([['id-2', { status: 'pending', activity: [] }]]),
  }]);
  expect(effects.find(run.id, 'create_session', `session:${row!.id}`))
    .toMatchObject({ pieceId: 'p1', state: 'confirmed', providerRef: 'id-1' });
  expect(piece()).toMatchObject({ state: 'implementing', blocker: null, attempts: 1, assignedAt: null });
});

it('fails a refused factory-managed start and starts a new session on retry', async () => {
  const { start, retry, patch, rows, piece, notes, ports } = fixture();
  ports.fault('sessions.start', 'refuse');
  await start();
  expect(piece()).toMatchObject({ state: 'failed', blocker: 'implementer_failed', attempts: 1 });
  expect(rows().map(({ sessionId, active }) => [sessionId, active])).toEqual([['id-1', false]]);
  expect(notes()).toEqual([['p1', 'Refused: create session for piece p1 (ACCESS_DENIED)']]);

  patch({ state: 'filed', blocker: null });
  await retry();
  expect(rows().map(({ sessionId, active }) => [sessionId, active])).toEqual([['id-1', false], ['id-3', true]]);
  expect(ports.state.sessions.map(({ id }) => id)).toEqual(['id-3']);
  expect(piece()).toMatchObject({ state: 'implementing', blocker: null, attempts: 2 });
});

it('links a factory-managed PR only on full evidence', async () => {
  const { start, observe, ports } = fixture();
  await start();
  ports.state.pulls.push(pull(50, { closingIssueNumbers: [44] }), pull(51, { headRepoId: '8' }), pull(52));
  const task = ports.state.tasks[0]!;
  task.pullNumbers = [53, 50, 51, 52];
  ports.state.sessions[0]!.turns.set('id-2', ended());
  ports.calls.length = 0;
  expect(await observe()).toMatchObject({ kind: 'turn_ended', pull: { number: 52, headSha: 'head-52', headRef: 'copilot/pull-52' } });
  expect(ports.calls).toEqual([
    'tasks.task', 'sessions.readTurn', 'github.pull', 'github.pull', 'github.closingIssueNumbers', 'github.pull',
    'github.closingIssueNumbers', 'github.pull', 'github.closingIssueNumbers',
  ]);

  task.pullNumbers = [50, 51];
  expect(await observe()).toEqual({ kind: 'turn_ended', pull: null });
  task.pullNumbers = [52];
  task.creatorId = '15';
  expect(await observe()).toEqual({ kind: 'turn_ended', pull: null });
  ports.state.tasks = [];
  expect(await observe()).toEqual({ kind: 'turn_ended', pull: null });
});

it('observes a factory-managed session through its task and its pending turn', async () => {
  const { start, observe, patch, rows, store, run, ports, clock } = fixture();
  await start();
  const task = ports.state.tasks[0]!;
  const turn = (activity: { label: string }[]) =>
    ports.state.sessions[0]!.turns.set('id-2', { status: 'pending', activity: activity.map(({ label }) => ({ kind: 'tool', label, at: 1 })) });
  const tools = () => store.activity(run.id, 100).filter(({ kind }) => kind === 'tool').map(({ label }) => label);
  clock.now += 10_000;
  expect(await observe()).toEqual(working);
  expect(rows()[0]).toMatchObject({ providerState: 'in_progress', observedAt: clock.now });

  turn([{ label: 'Searched' }, { label: 'Edited files' }]);
  expect(await observe()).toEqual(working);
  expect(await observe()).toEqual(working);
  turn([{ label: 'Ran a command' }]);
  expect(await observe()).toEqual(working);
  expect(tools()).toEqual(['Ran a command', 'Edited files']);

  ports.state.sessions[0]!.turns.clear();
  expect(await observe()).toEqual(working);
  task.state = 'waiting_for_user';
  expect(await observe()).toEqual({ kind: 'agent_waiting', url: 'https://github.com/copilot/tasks/id-1' });
  for (const state of ['failed', 'timed_out', 'cancelled'] as const) {
    Object.assign(task, { state, error: `The session ${state}.` });
    expect(await observe()).toEqual({ kind: 'failed', error: `The session ${state}.` });
  }
  expect(rows()[0]?.providerState).toBe('cancelled');

  store.updateSession(rows()[0]!.id, { active: false });
  patch({ state: 'implementing' });
  expect(await observe()).toEqual({ kind: 'failed', error: null });
});

it('prefers the tasks API usage over the SDK sample', async () => {
  const { start, observe, rows, ports } = fixture();
  await start();
  const task = ports.state.tasks[0]!;
  const usage = () => rows().map(({ usageSource, usage: measured }) => [usageSource, measured]);
  const sample = { aiCredits: 0.5, premiumRequests: null };
  ports.state.sessions[0]!.turns.set('id-2', ended(sample));
  await observe();
  expect(usage()).toEqual([['sdk', sample]]);

  task.usage = { aiCredits: 2, premiumRequests: 1 };
  await observe();
  expect(usage()).toEqual([['tasks_api', { aiCredits: 2, premiumRequests: 1 }]]);
  task.usage = null;
  await observe();
  expect(usage()).toEqual([['tasks_api', { aiCredits: 2, premiumRequests: 1 }]]);
});

it('assigns Copilot with the agent assignment', async () => {
  const { start, piece, rows, ports, effects, run, clock } = fixture('github_managed');
  await start();
  expect(ports.state.issues.find(({ number }) => number === 43)).toMatchObject({
    assigneeLogins: ['Copilot'], assignment: { baseBranch: 'main', instructions: instructions('github_managed'), model: 'gpt-5' },
  });
  expect(effects.find(run.id, 'assign_copilot', 'assign:p1:1')).toMatchObject({ pieceId: 'p1', state: 'confirmed', providerRef: 'copilot' });
  expect(piece()).toMatchObject({ state: 'implementing', blocker: null, assignedAt: clock.now, attempts: 1 });
  expect(rows()).toEqual([]);
});

it('fails a piece Copilot cannot be assigned to, and assigns it under the next attempt', async () => {
  const { start, patch, piece, notes, ports, effects, run } = fixture('github_managed');
  ports.fault('github.assignCopilot', 'refuse', 'INVALID_REQUEST');
  await start();
  expect(piece()).toMatchObject({ state: 'failed', blocker: 'implementer_failed', assignedAt: null, attempts: 1 });
  expect(notes()).toEqual([['p1', 'Refused: assign Copilot for piece p1 (INVALID_REQUEST)']]);

  patch({ state: 'filed', blocker: null });
  await start();
  expect(effects.find(run.id, 'assign_copilot', 'assign:p1:2')?.state).toBe('confirmed');
  expect(piece()).toMatchObject({ state: 'implementing', attempts: 2 });
});

it('finds a task created up to 5 minutes before the recorded assignment', async () => {
  const { start, observe, piece, rows, ports, clock } = fixture('github_managed');
  await start();
  const assignedAt = clock.now;
  clock.now += 60_000;
  ports.state.pulls.push(pull(50), pull(51));
  ports.state.tasks.push(agentTask('too-early', { createdAt: assignedAt - 300_001, pullNumbers: [51] }));
  expect(await observe()).toEqual({ kind: 'waiting', label: 'Assigned; waiting for GitHub' });

  ports.state.tasks.push(agentTask('skewed', { createdAt: assignedAt - 300_000, pullNumbers: [50], usage: { aiCredits: 1, premiumRequests: null } }));
  expect(await observe()).toEqual(working);
  expect(rows()).toMatchObject([{
    pieceId: 'p1', workMode: 'github_managed', model: 'gpt-5', reasoningEffort: null, sessionId: 'skewed', pendingTurnId: null,
    sessionUrl: 'https://github.com/org/repo/copilot/tasks/skewed', providerState: 'in_progress', observedAt: clock.now, active: true,
    usageSource: 'tasks_api', usage: { aiCredits: 1, premiumRequests: null },
  }]);
  expect(piece()).toMatchObject({
    state: 'implementing', prNumber: 50, prUrl: 'https://github.com/org/repo/pull/50', headSha: 'head-50', headRef: 'copilot/pull-50',
  });
});

it('never adopts a PR that does not close the sub-issue', async () => {
  const { start, observe, piece, rows, store, run, ports } = fixture('github_managed');
  await start();
  store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high',
    sessionId: 'planner', headSha: null, pendingTurnId: null,
  });
  ports.state.pulls.push(pull(50, { closingIssueNumbers: [44] }), pull(51, { headRepoId: '8' }), pull(52));
  ports.state.tasks.push(
    agentTask('planner', { pullNumbers: [52] }), agentTask('other-piece', { pullNumbers: [50] }),
    agentTask('fork', { pullNumbers: [51] }), agentTask('branch-only'),
  );
  expect(await observe()).toEqual({ kind: 'waiting', label: 'Assigned; waiting for GitHub' });
  expect(rows()).toEqual([]);
  expect(piece()).toMatchObject({ state: 'implementing', prNumber: null, headSha: null });
});

it('maps a linked GitHub-managed task to what the implementer is doing', async () => {
  const github = fixture('github_managed');
  const { observe, ports } = github;
  const { task, observation } = await linked(github, { state: 'queued' });
  expect(observation).toEqual(working);
  task.state = 'waiting_for_user';
  const urls = [
    ['https://github.com/ORG/Repo/copilot/tasks/task-1', 'https://github.com/ORG/Repo/copilot/tasks/task-1'],
    ['https://github.com/copilot/tasks/task-1', 'https://github.com/copilot/tasks/task-1'],
    ['https://github.com/org/other/copilot/tasks/task-1', null], ['https://example.com/org/repo/copilot/tasks/task-1', null],
    ['https://github.com/org/repo/copilot/tasks/task-2', null], [null, null],
  ] as const;
  for (const [url, shown] of urls) {
    task.url = url;
    expect(await observe()).toEqual({ kind: 'agent_waiting', url: shown });
  }
  Object.assign(task, { state: 'timed_out', error: 'The task timed out.' });
  expect(await observe()).toEqual({ kind: 'failed', error: 'The task timed out.' });
  task.state = 'completed';
  expect(await observe()).toMatchObject({ kind: 'turn_ended', pull: { number: 50, headSha: 'head-50' } });
  ports.state.tasks = [];
  expect(await observe()).toEqual(working);
});

it("does not treat the previous session's end as the follow-up's end", async () => {
  const github = fixture('github_managed');
  const { task } = await linked(github, { state: 'idle' });
  const { store, run, clock, patch } = github;
  const reviewer = store.addSession({
    runId: run.id, pieceId: 'p1', role: 'reviewer', workMode: 'factory_managed', model: 'claude-sonnet-4', reasoningEffort: null,
    sessionId: 'review-1', headSha: 'head-50', pendingTurnId: 'turn-1',
  });
  store.addRound({ runId: run.id, pieceId: 'p1', headSha: 'head-50', reviewerSession: reviewer.id });
  clock.now += 60_000;
  const followedUpAt = clock.now;
  store.updateRound(run.id, 'p1', 1, { state: 'followed_up', counted: true });
  patch({ state: 'revising' });
  task.updatedAt = followedUpAt;
  expect(await github.observe()).toEqual(working);
  // Only failures stop being discounted after 10 minutes; an earlier end never counts as the follow-up's.
  clock.now += 600_000;
  expect(await github.observe()).toEqual(working);
  task.updatedAt = followedUpAt + 1;
  expect(await github.observe()).toMatchObject({ kind: 'turn_ended', pull: { number: 50 } });

  const factory = fixture();
  await factory.start();
  factory.ports.state.sessions[0]!.turns.set('id-2', ended());
  factory.ports.state.pulls.push(pull(50, { closingIssueNumbers: [] }));
  factory.patch({ state: 'revising', prNumber: 50, prUrl: 'https://github.com/org/repo/pull/50', headSha: 'head-49', headRef: 'copilot/pull-50' });
  expect(await factory.followUp('mention:p1:1')).toBe('sent');
  expect(factory.rows()[0]?.pendingTurnId).toBe('mention-p1-1');
  expect(await factory.observe()).toEqual(working);
  factory.ports.state.sessions[0]!.turns.set('mention-p1-1', ended());
  expect(await factory.observe()).toMatchObject({ kind: 'turn_ended', pull: { number: 50, headSha: 'head-50' } });
});

it('sends a factory-managed follow-up once after an uncertain send', async () => {
  const { start, followUp, rows, ports, runner, ctx, clock } = fixture();
  await start();
  ports.fault('sessions.send', 'lose');
  expect(await followUp('mention:p1:1')).toBe('pending');
  expect(await followUp('mention:p1:1')).toBe('pending');
  expect(rows()[0]?.pendingTurnId).toBe('id-2');

  clock.now += 10_000;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  expect(await followUp('mention:p1:1')).toBe('sent');
  expect(rows()[0]?.pendingTurnId).toBe('mention-p1-1');
  expect(ports.calls.filter((call) => call === 'sessions.send')).toHaveLength(1);
  expect(ports.state.sessions[0]?.prompts.at(-1)).toEqual({ turnId: 'mention-p1-1', prompt: 'Please revise this pull request.' });
});

it('retries without a PR by unassigning and assigning again', async () => {
  const { start, retry, patch, piece, store, ports, effects, run, clock } = fixture('github_managed');
  await start();
  clock.now += linkWaitMs;
  patch({ state: 'filed' });
  ports.fault('github.assignCopilot', 'rate_limit');
  ports.calls.length = 0;
  await retry();
  expect(piece()).toMatchObject({ state: 'filed', attempts: 1 });
  expect(store.run(run.id)?.nextPollAt).toBe(clock.now + 5_000);

  clock.now += 5_000;
  await retry();
  expect(ports.calls).toEqual(['github.unassignCopilot', 'github.assignCopilot', 'github.assignCopilot']);
  expect(effects.find(run.id, 'unassign_copilot', 'unassign:p1:2')).toMatchObject({ state: 'confirmed', providerRef: 'unassigned' });
  expect(effects.find(run.id, 'assign_copilot', 'assign:p1:2')).toMatchObject({ state: 'confirmed', providerRef: 'copilot' });
  expect(ports.state.issues.find(({ number }) => number === 43)?.assigneeLogins).toEqual(['Copilot']);
  expect(piece()).toMatchObject({ state: 'implementing', assignedAt: clock.now, attempts: 2 });
});

it('fails a retry that cannot unassign Copilot', async () => {
  const { start, retry, patch, piece, notes, ports } = fixture('github_managed');
  await start();
  patch({ state: 'filed' });
  ports.fault('github.unassignCopilot', 'rate_limit');
  await retry();
  expect(piece()).toMatchObject({ state: 'filed', blocker: null, attempts: 1 });
  ports.fault('github.unassignCopilot', 'refuse');
  await retry();
  expect(piece()).toMatchObject({ state: 'failed', blocker: 'implementer_failed', attempts: 2 });
  expect(notes()).toEqual([['p1', 'Refused: unassign Copilot for piece p1 (ACCESS_DENIED)']]);
  expect(ports.calls).toEqual(['github.assignCopilot', 'github.unassignCopilot', 'github.unassignCopilot']);
});

it('retries with a PR by mentioning @copilot', async () => {
  const github = fixture('github_managed');
  const { task, observation } = await linked(github, { state: 'failed', error: 'The agent stopped.' });
  const { retry, observe, patch, piece, rows, store, ports, effects, run, clock } = github;
  expect(observation).toEqual({ kind: 'failed', error: 'The agent stopped.' });
  // The phase failed the piece and retired its row; Retry piece then refiled it.
  store.updateSession(rows()[0]!.id, { active: false });
  clock.now += 60_000;
  patch({ state: 'filed' });
  await retry();
  const subject = 'mention:p1:retry-2';
  expect(ports.state.comments).toEqual([{
    id: '9001', issueNumber: 50, authorLogin: 'alice', body: `@copilot Please continue this piece.\n\n${marker(run.id, subject)}`,
  }]);
  expect(effects.find(run.id, 'post_comment', subject)).toMatchObject({ pieceId: 'p1', state: 'confirmed', providerRef: '9001' });
  expect(piece()).toMatchObject({ state: 'implementing', blocker: null, prNumber: 50, assignedAt: clock.now, attempts: 2 });
  expect(rows().map(({ active }) => active)).toEqual([true]);

  // Until the task changes after the mention, its earlier failure is not this attempt's.
  clock.now += 10_000;
  expect(await observe()).toEqual(working);
  task.updatedAt = clock.now;
  expect(await observe()).toEqual({ kind: 'failed', error: 'The agent stopped.' });
});

it('continues a factory-managed piece on its PR, and blocks it when the session refuses', async () => {
  const { start, retry, patch, piece, rows, notes, store, ports, clock } = fixture();
  await start();
  patch({ state: 'filed', prNumber: 50, prUrl: 'https://github.com/org/repo/pull/50', headSha: 'head-50', headRef: 'copilot/pull-50' });
  store.updateSession(rows()[0]!.id, { active: false });
  clock.now += 60_000;
  await retry();
  expect(ports.state.sessions[0]?.prompts.at(-1)).toEqual({ turnId: 'mention-p1-retry-2', prompt: 'Continue this piece on its pull request.' });
  expect(rows().map(({ pendingTurnId, active }) => [pendingTurnId, active])).toEqual([['mention-p1-retry-2', true]]);
  expect(piece()).toMatchObject({ state: 'implementing', blocker: null, assignedAt: clock.now, attempts: 2 });

  patch({ state: 'filed' });
  ports.fault('sessions.send', 'refuse', 'NOT_FOUND');
  await retry();
  expect(piece()).toMatchObject({ state: 'filed', blocker: 'implementer_failed', prNumber: 50, attempts: 3 });
  expect(rows().map(({ active }) => active)).toEqual([false]);
  expect(notes()).toEqual([['p1', 'Refused: resume session for piece p1 (NOT_FOUND)']]);
});

it('retires the GitHub-managed implementer when its follow-up is refused', async () => {
  const github = fixture('github_managed');
  await linked(github);
  const { followUp, rows, notes, ports } = github;
  ports.fault('github.createComment', 'refuse');
  expect(await followUp('mention:p1:1', '@copilot Please revise this pull request.')).toBe('failed');
  expect(rows().map(({ active }) => active)).toEqual([false]);
  expect(notes()).toEqual([['p1', 'Refused: post comment for piece p1 (ACCESS_DENIED)']]);
  ports.fault('github.createComment', 'rate_limit');
  expect(await followUp('mention:p1:2', '@copilot Please revise this pull request.')).toBe('pending');
  expect(ports.state.comments).toEqual([]);
});

