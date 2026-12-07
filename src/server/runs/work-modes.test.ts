import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { migrate } from '../persistence/migrations.js';
import { createRunEffects } from '../persistence/run-effects.js';
import { createRunStore, type PiecePatch } from '../persistence/run-store.js';
import { createEffectsRunner, reconcileDelayMs } from './effects-runner.js';
import { pollMs } from './engine.js';
import { createFakePorts, seedRun, type FakePull } from './fake-ports.js';
import { implementerInstructions } from './instructions.js';
import type { PhaseContext } from './phase.js';
import { linkWaitMs } from './review-policy.js';
import type { Plan, PlanPiece, SessionUsage, TurnRead } from './types.js';
import { createWorkMode } from './work-modes.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

it('declares conflict resolution by runtime capability', () => {
  expect(createWorkMode('factory_managed').conflictResolution).toBe(false);
  expect(createWorkMode('github_managed').conflictResolution).toBe(true);
});

const startedAt = 1_000_000;
const cursor: PlanPiece = {
  id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.', acceptanceChecks: ['Pages 10k rows'], dependsOn: [],
};
const docs: PlanPiece = {
  id: 'p2', title: 'Docs for large imports', scope: 'Document the cursor.', acceptanceChecks: ['Docs name it'], dependsOn: ['p1'],
};
const plan: Plan = { summary: 'Encode the cursor, then document large imports.', pieces: [cursor, docs] };
const instructions = implementerInstructions({
  workMode: 'factory_managed', piece: cursor, issueNumber: 43, parentNumber: 42, planSummary: plan.summary,
});
const pull = (number: number, patch: Partial<FakePull> = {}): FakePull => ({
  number, url: `https://github.com/org/repo/pull/${number}`, headSha: `head-${number}`, headRef: `copilot/pull-${number}`,
  headRepoId: '7', baseRef: 'main', state: 'open', merged: false, draft: true, authorLogin: 'Copilot', files: [], complete: true,
  closingIssueNumbers: [43], ...patch,
});
const ended = (usage: SessionUsage | null = null): TurnRead => ({ status: 'ended', text: 'Opened a draft PR.', activity: [], usage });
const working = { kind: 'working' } as const;

function fixture() {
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
  const run = seedRun(db, store, { workMode: 'factory_managed' });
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
  const strategy = createWorkMode();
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

// A factory-managed piece whose session `id-1` opened draft PR #61, which doesn't close the sub-issue. Once the wait for its
// link was over, the phase failed the piece and retired its row, and Retry piece then refiled it.
async function unlinkedPull(f: ReturnType<typeof fixture>) {
  await f.start();
  f.ports.state.pulls.push(pull(61, { closingIssueNumbers: [] }));
  f.ports.state.tasks[0]!.pullNumbers = [61];
  f.ports.state.sessions[0]!.turns.set('id-2', ended());
  await f.observe();
  f.clock.now += linkWaitMs;
  expect(await f.observe()).toEqual({ kind: 'failed', error: "Opened PR #61, which doesn't close #43" });
  f.store.updateSession(f.rows()[0]!.id, { active: false });
  f.patch({ state: 'filed', blocker: null });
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
    prompts: [{ turnId: 'id-2', prompt: instructions }], turns: new Map([['id-2', { status: 'pending', activity: [] }]]),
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

// A session call fails with PROVIDER_ERROR before it acts, as the adapter reports any SDK failure.
async function failThreeTimes(f: ReturnType<typeof fixture>, target: string, call: () => Promise<unknown>) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    f.ports.fault(target, 'refuse', 'PROVIDER_ERROR');
    await call();
    f.clock.now += reconcileDelayMs;
    await expect(f.runner.settle(f.ctx())).resolves.toEqual([]);
  }
  await call();
}

it('fails a factory-managed start that keeps failing with PROVIDER_ERROR after 3 attempts', async () => {
  const f = fixture();
  const { start, piece, rows, notes, ports } = f;
  await failThreeTimes(f, 'sessions.start', start);
  expect(piece()).toMatchObject({ state: 'failed', blocker: 'implementer_failed', attempts: 1 });
  expect(rows().map(({ sessionId, active }) => [sessionId, active])).toEqual([['id-1', false]]);
  expect(notes()).toEqual([['p1', 'Refused: create session for piece p1 (PROVIDER_ERROR)']]);
  expect(ports.calls.filter((call) => call === 'sessions.start')).toHaveLength(3);
  expect(ports.state.sessions).toEqual([]);
});

it('blocks a piece on its PR when the resume keeps failing with PROVIDER_ERROR', async () => {
  const f = fixture();
  const { start, retry, patch, piece, rows, notes, store, ports } = f;
  await start();
  patch({ state: 'filed', prNumber: 50, prUrl: 'https://github.com/org/repo/pull/50', headSha: 'head-50', headRef: 'copilot/pull-50' });
  store.updateSession(rows()[0]!.id, { active: false });
  await failThreeTimes(f, 'sessions.send', retry);
  expect(piece()).toMatchObject({ state: 'filed', blocker: 'implementer_failed', prNumber: 50, attempts: 2 });
  expect(rows().map(({ active }) => active)).toEqual([false]);
  expect(notes()).toEqual([['p1', 'Refused: resume session for piece p1 (PROVIDER_ERROR)']]);
  expect(ports.calls.filter((call) => call === 'sessions.send')).toHaveLength(3);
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

  // A first turn that ends without a link waits for one, for a bounded time.
  task.pullNumbers = [50, 51];
  expect(await observe()).toEqual(working);
  task.pullNumbers = [52];
  task.creatorId = '15';
  expect(await observe()).toEqual(working);
  ports.state.tasks = [];
  expect(await observe()).toEqual(working);
});

it('waits for a pull request that GitHub lists after the first turn ends', async () => {
  const { start, observe, rows, ports, clock } = fixture();
  await start();
  ports.state.sessions[0]!.turns.set('id-2', ended());
  expect(await observe()).toEqual(working);
  expect(rows()[0]?.turnEndedAt).toBe(clock.now);

  clock.now += linkWaitMs - 1;
  ports.state.pulls.push(pull(50));
  ports.state.tasks[0]!.pullNumbers = [50];
  expect(await observe()).toMatchObject({ kind: 'turn_ended', pull: { number: 50, headSha: 'head-50' } });
  // The ended turn isn't read again while the piece waits for its link.
  expect(ports.calls.filter((call) => call === 'sessions.readTurn')).toHaveLength(1);
});

it('names a pull request that never closes the sub-issue, and a retry fixes it in the same session', async () => {
  const { start, observe, retry, patch, piece, rows, store, ports, clock } = fixture();
  await start();
  ports.state.pulls.push(pull(61, { closingIssueNumbers: [] }));
  ports.state.tasks[0]!.pullNumbers = [61];
  ports.state.sessions[0]!.turns.set('id-2', ended());
  expect(await observe()).toEqual(working);
  clock.now += linkWaitMs;
  expect(await observe()).toEqual({ kind: 'failed', error: "Opened PR #61, which doesn't close #43" });

  // The phase failed the piece and retired its row; Retry piece then refiled it.
  store.updateSession(rows()[0]!.id, { active: false });
  patch({ state: 'filed', blocker: null });
  await retry();
  expect(ports.state.sessions.map(({ id }) => id)).toEqual(['id-1']);
  expect(ports.state.sessions[0]?.prompts.at(-1)).toEqual({
    turnId: 'mention-p1-retry-2', prompt: 'Make pull request #61 close #43: add "Closes #43" to its description.',
  });
  expect(rows().map(({ pendingTurnId, turnEndedAt, active }) => [pendingTurnId, turnEndedAt, active]))
    .toEqual([['mention-p1-retry-2', null, true]]);
  expect(piece()).toMatchObject({ state: 'implementing', prNumber: null, attempts: 2 });

  ports.state.pulls[0]!.closingIssueNumbers = [43];
  ports.state.sessions[0]!.turns.set('mention-p1-retry-2', ended());
  expect(await observe()).toMatchObject({ kind: 'turn_ended', pull: { number: 61 } });
});

it('keeps a retry in the session it may have asked to link its pull request, even once that pull request closes', async () => {
  const f = fixture();
  const { retry, piece, rows, ports, effects, runner, ctx, run, clock } = f;
  await unlinkedPull(f);
  // The resume reaches the session, but its response is lost; then the requester closes the pull request.
  ports.fault('sessions.send', 'lose');
  await retry();
  expect(effects.find(run.id, 'resume_session', `turn:${rows()[0]!.id}:mention-p1-retry-2`)?.state).toBe('uncertain');
  ports.state.pulls[0]!.state = 'closed';
  await retry();
  expect(ports.state.sessions.map(({ id }) => id)).toEqual(['id-1']);
  expect(piece()).toMatchObject({ state: 'filed', attempts: 1 });

  // Reconciliation finds the resume delivered, so the attempt goes on in that session.
  clock.now += reconcileDelayMs;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  await retry();
  expect(ports.state.sessions.map(({ id }) => id)).toEqual(['id-1']);
  expect(piece()).toMatchObject({ state: 'implementing', attempts: 2 });
  expect(rows().map(({ pendingTurnId, active }) => [pendingTurnId, active])).toEqual([['mention-p1-retry-2', true]]);
});

it('starts a new session on retry once the link request is proven unsent and its pull request closes', async () => {
  const f = fixture();
  const { retry, piece, ports, runner, ctx, clock } = f;
  await unlinkedPull(f);
  ports.fault('sessions.send', 'refuse', 'PROVIDER_ERROR');
  await retry();
  clock.now += reconcileDelayMs;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  ports.state.pulls[0]!.state = 'closed';
  await retry();
  expect(ports.state.sessions.map(({ id }) => id)).toEqual(['id-1', 'id-3']);
  expect(ports.state.sessions[0]?.prompts.map(({ turnId }) => turnId)).toEqual(['id-2']);
  expect(piece()).toMatchObject({ state: 'implementing', attempts: 2 });
});

it('never links a pull request closed without merging, even once it closes the sub-issue', async () => {
  const f = fixture();
  const { retry, observe, piece, ports, runner, ctx, clock } = f;
  await unlinkedPull(f);
  ports.fault('sessions.send', 'lose');
  await retry();
  ports.state.pulls[0]!.state = 'closed';
  clock.now += reconcileDelayMs;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  await retry();
  expect(piece()).toMatchObject({ state: 'implementing', attempts: 2 });

  // The session makes the pull request close the sub-issue, but the requester has closed it.
  ports.state.pulls[0]!.closingIssueNumbers = [43];
  ports.state.sessions[0]!.turns.set('mention-p1-retry-2', ended());
  expect(await observe()).toEqual(working);
  clock.now += linkWaitMs;
  expect(await observe()).toMatchObject({ kind: 'failed' });
});

it('links a pull request that the requester merged before the factory linked it', async () => {
  const { start, observe, ports } = fixture();
  await start();
  ports.state.pulls.push(pull(52, { state: 'closed', merged: true }));
  ports.state.tasks[0]!.pullNumbers = [52];
  ports.state.sessions[0]!.turns.set('id-2', ended());
  expect(await observe()).toMatchObject({ kind: 'turn_ended', pull: { number: 52, state: 'closed', merged: true } });
});

it('fails a first turn that ends without a pull request once the wait is over', async () => {
  const { start, observe, retry, patch, rows, store, ports, clock } = fixture();
  await start();
  ports.state.pulls.push(pull(61, { state: 'closed', closingIssueNumbers: [] }));
  ports.state.tasks[0]!.pullNumbers = [61];
  ports.state.sessions[0]!.turns.set('id-2', ended());
  await observe();
  ports.state.tasks[0]!.pullNumbers = [];
  clock.now += linkWaitMs;
  expect(await observe()).toEqual({ kind: 'failed', error: 'Ended without a pull request' });

  // Without an open pull request to fix, a retry starts a new session.
  store.updateSession(rows()[0]!.id, { active: false });
  patch({ state: 'filed', blocker: null });
  ports.state.tasks[0]!.pullNumbers = [61];
  await retry();
  expect(ports.state.sessions.map(({ id }) => id)).toEqual(['id-1', 'id-3']);
});

it('observes a factory-managed session through its task and its pending turn', async () => {
  const { start, observe, patch, rows, store, run, ports, clock } = fixture();
  await start();
  const task = ports.state.tasks[0]!;
  // GitHub updates the session's task as the session works.
  const turn = (activity: { label: string }[]) => {
    ports.state.sessions[0]!.turns.set('id-2', { status: 'pending', activity: activity.map(({ label }) => ({ kind: 'tool', label, at: 1 })) });
    task.updatedAt += 1;
  };
  const tools = () => store.activity(run.id, 100).filter(({ kind }) => kind === 'tool').map(({ label }) => label);
  clock.now += pollMs.active;
  expect(await observe()).toEqual(working);
  expect(rows()[0]).toMatchObject({ providerState: 'in_progress', observedAt: clock.now, readMarker: task.updatedAt });

  turn([{ label: 'Searched' }, { label: 'Edited files' }]);
  expect(await observe()).toEqual(working);
  // A task that hasn't changed since the last read leaves its pending turn unread.
  expect(await observe()).toEqual(working);
  // A read that finds the same latest tool records it once.
  task.updatedAt += 1;
  expect(await observe()).toEqual(working);
  turn([{ label: 'Ran a command' }]);
  expect(await observe()).toEqual(working);
  expect(tools()).toEqual(['Ran a command', 'Edited files']);
  expect(ports.calls.filter((call) => call === 'sessions.readTurn')).toHaveLength(4);

  ports.state.sessions[0]!.turns.clear();
  task.updatedAt += 1;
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

it('sends the first prompt once more when a start confirmed by reconciliation never delivered it', async () => {
  const { start, observe, piece, rows, effects, run, ports, runner, ctx, clock } = fixture();
  // The start times out after GitHub created the session, but before its first prompt arrived.
  ports.fault('sessions.start', 'lose');
  await start();
  Object.assign(ports.state.sessions[0]!, { prompts: [], turns: new Map() });
  clock.now += reconcileDelayMs;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  await start();
  expect(piece()).toMatchObject({ state: 'implementing', attempts: 1 });

  expect(await observe()).toEqual(working);
  expect(ports.state.sessions[0]?.prompts).toEqual([{ turnId: 'id-2', prompt: instructions }]);
  expect(effects.find(run.id, 'resume_session', `turn:${rows()[0]!.id}:id-2`)).toMatchObject({ state: 'confirmed' });
  ports.state.sessions[0]!.turns.delete('id-2');
  expect(await observe()).toEqual(working);
  expect(ports.calls.filter((call) => call === 'sessions.send')).toHaveLength(1);
});

it('blocks a piece whose first prompt is refused when sent again', async () => {
  const { start, observe, ports } = fixture();
  await start();
  ports.state.sessions[0]!.turns.clear();
  ports.fault('sessions.send', 'refuse', 'NOT_FOUND');
  expect(await observe()).toEqual({ kind: 'failed', error: 'Refused: resume session for piece p1 (NOT_FOUND)' });
});

it('fails an implementer whose turn stops unfinished 10 minutes after it was sent', async () => {
  const { start, observe, ports, clock } = fixture();
  await start();
  const task = ports.state.tasks[0]!;
  expect(await observe()).toEqual(working);
  task.state = 'idle';
  clock.now += 599_999;
  expect(await observe()).toEqual(working);
  clock.now += 1;
  expect(await observe()).toEqual({ kind: 'failed', error: 'The session stopped without finishing its turn' });
  // A queued or in-progress task keeps waiting, and so does a pending turn whose task isn't listed.
  for (const state of ['queued', 'in_progress'] as const) {
    task.state = state;
    expect(await observe()).toEqual(working);
  }
  ports.state.tasks = [];
  expect(await observe()).toEqual(working);
  ports.state.sessions[0]!.turns.clear();
  ports.fault('sessions.send', 'lose');
  expect(await observe()).toEqual({ kind: 'failed', error: 'The session stopped without finishing its turn' });
});

it('prefers the tasks API usage over the SDK sample', async () => {
  const { start, observe, rows, ports, store, run } = fixture();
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
  expect(store.costCheckpoints(run.id)).toEqual(expect.arrayContaining([
    expect.objectContaining({ stage: 'implementation', source: 'sdk', usage: sample }),
    expect.objectContaining({ stage: 'implementation', source: 'tasks_api', usage: { aiCredits: 2, premiumRequests: 1 } }),
  ]));
});

it('resumes a factory-managed implementer for a follow-up turn', async () => {
  const factory = fixture();
  await factory.start();
  factory.ports.state.sessions[0]!.turns.set('id-2', ended());
  factory.ports.state.pulls.push(pull(50, { closingIssueNumbers: [] }));
  factory.patch({ state: 'revising', prNumber: 50, prUrl: 'https://github.com/org/repo/pull/50', headSha: 'head-49', headRef: 'copilot/pull-50' });
  expect(await factory.followUp('mention:p1:1')).toBe('sent');
  expect(factory.rows()[0]?.pendingTurnId).toBe('mention-p1-1');
  expect(await factory.observe()).toEqual(working);
  factory.ports.state.sessions[0]!.turns.set('mention-p1-1', ended());
  factory.ports.state.tasks[0]!.updatedAt += 1;
  expect(await factory.observe()).toMatchObject({ kind: 'turn_ended', pull: { number: 50, headSha: 'head-50' } });
});

it('sends a factory-managed follow-up once after an uncertain send', async () => {
  const { start, followUp, rows, ports, runner, ctx, clock } = fixture();
  await start();
  ports.fault('sessions.send', 'lose');
  expect(await followUp('mention:p1:1')).toBe('pending');
  expect(await followUp('mention:p1:1')).toBe('pending');
  expect(rows()[0]?.pendingTurnId).toBe('id-2');

  clock.now += reconcileDelayMs;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  expect(await followUp('mention:p1:1')).toBe('sent');
  expect(rows()[0]?.pendingTurnId).toBe('mention-p1-1');
  expect(ports.calls.filter((call) => call === 'sessions.send')).toHaveLength(1);
  expect(ports.state.sessions[0]?.prompts.at(-1)).toEqual({ turnId: 'mention-p1-1', prompt: 'Please revise this pull request.' });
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

it('discounts a prior task failure during revision until the follow-up window expires, and retires refused revision follow-ups', async () => {
  const { start, observe, followUp, patch, piece, rows, notes, store, run, ports, clock } = fixture();
  await start();
  const reviewer = store.addSession({
    runId: run.id, pieceId: 'p1', role: 'reviewer', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: null,
    sessionId: 'rev-1', headSha: 'head-50', pendingTurnId: null,
  });
  store.addRound({ runId: run.id, pieceId: 'p1', headSha: 'head-50', reviewerSession: reviewer.id });
  clock.now += 5_000;
  store.updateRound(run.id, 'p1', 1, { state: 'followed_up', counted: true });
  patch({ state: 'revising', prNumber: 50, prUrl: 'https://github.com/org/repo/pull/50', headSha: 'head-50', headRef: 'copilot/pull-50' });

  const task = ports.state.tasks[0]!;
  task.state = 'failed';
  task.error = 'Prior turn failed.';
  task.updatedAt = startedAt + 1_000;
  expect(await observe()).toEqual(working);

  clock.now += 600_000;
  expect(await observe()).toEqual({ kind: 'failed', error: 'Prior turn failed.' });

  ports.fault('sessions.send', 'refuse', 'NOT_FOUND');
  expect(await followUp('mention:p1:2')).toBe('failed');
  expect(piece()).toMatchObject({ state: 'revising', attempts: 1, blocker: null });
  expect(rows().map(({ active }) => active)).toEqual([false]);
  expect(notes()).toEqual([['p1', 'Refused: resume session for piece p1 (NOT_FOUND)']]);
});

it('captures task API usage before retrying an unlinked pull request', async () => {
  const f = fixture();
  await unlinkedPull(f);
  f.ports.state.tasks[0]!.usage = { aiCredits: 1.5, premiumRequests: 1 };
  await f.retry();
  expect(f.store.costCheckpoints(f.run.id)).toEqual(expect.arrayContaining([
    expect.objectContaining({ stage: 'implementation', source: 'tasks_api', usage: { aiCredits: 1.5, premiumRequests: 1 } }),
  ]));
});
