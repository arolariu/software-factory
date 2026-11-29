import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { migrate } from '../../persistence/migrations.js';
import { createRunEffects } from '../../persistence/run-effects.js';
import { createRunStore, type PiecePatch } from '../../persistence/run-store.js';
import type { RunCapabilities } from '../capabilities.js';
import { createRunCommands } from '../commands.js';
import { createEffectsRunner, reconcileDelayMs } from '../effects-runner.js';
import { createRunEngine, pollMs } from '../engine.js';
import { createFakePorts, seedRun, type FakePull } from '../fake-ports.js';
import type { PhaseContext } from '../phase.js';
import { linkWaitMs } from '../review-policy.js';
import type { AgentTask, Finding, PieceState, PlanPiece, TurnRead, Verdict, WorkMode } from '../types.js';
import { createWorkMode } from '../work-modes.js';
import { implementing } from './implementing.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const planPiece = (id: string, dependsOn: string[] = []): PlanPiece =>
  ({ id, title: `Piece ${id}`, scope: `Change ${id}.`, acceptanceChecks: [`${id} works`], dependsOn });
const ended: TurnRead = { status: 'ended', text: 'Opened a draft PR.', activity: [], usage: null };
const finding: Finding = { severity: 'medium', path: 'src/cursor.ts', summary: 'The cursor skips a row.', suggestion: 'Fix the bound.' };
// A task that GitHub created for the requester.
const githubTask = (id: string, createdAt: number, patch: Partial<AgentTask> = {}): AgentTask => ({
  id, state: 'in_progress', createdAt, updatedAt: createdAt, creatorId: '14', pullNumbers: [], url: null, usage: null, error: null,
  ...patch,
});
const capabilities: RunCapabilities = {
  options: () => Promise.reject(new Error('Retry piece never reads run options.')),
  admit: () => Promise.reject(new Error('Retry piece never admits a run.')),
  offered: () => true,
};

function fixture(pieces: PlanPiece[], workMode: WorkMode = 'factory_managed') {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store, { workMode });
  const plan = { summary: 'Split the import work.', pieces };
  store.appendRevision(run.id, plan);
  store.decideRevision(run.id, 1, 'approve', null);
  store.createPieces(run.id, plan);
  store.transition(run.id, ['planning'], 'filing');
  store.transition(run.id, ['filing'], 'working');
  const issueOf = new Map(pieces.map(({ id }, index) => [id, 43 + index]));
  pieces.forEach(({ id, title, dependsOn }, index) => {
    const number = 43 + index;
    const url = `https://github.com/org/repo/issues/${number}`;
    ports.state.issues.push({
      number, id: String(100_000 + number), url, state: 'open', title, body: '', assigneeLogins: [], authorLogin: 'alice',
      createdAt: 0, subIssueIds: [], blockedByIds: [], assignment: null,
    });
    store.updatePiece(run.id, id, {
      state: dependsOn.length > 0 ? 'blocked' : 'filed', issueNumber: number, issueId: String(100_000 + number), issueUrl: url,
    });
  });
  const runner = createEffectsRunner({ effects, store, now });
  const strategy = createWorkMode(workMode);
  let ids = 0;
  const newId = () => `id-${++ids}`;
  const ctx = (): PhaseContext => ({ run: store.run(run.id)!, ports, store, effects: runner, workMode: strategy, now, newId, signal: undefined });
  const patch = (pieceId: string, piecePatch: PiecePatch) => store.updatePiece(run.id, pieceId, piecePatch);
  // Opens draft PR `number`, which closes the piece's sub-issue.
  function addPull(pieceId: string, number: number, pull: Partial<FakePull> = {}) {
    ports.state.pulls.push({
      number, url: `https://github.com/org/repo/pull/${number}`, headSha: `head-${number}`, headRef: `copilot/pull-${number}`,
      headRepoId: '7', baseRef: 'main', state: 'open', merged: false, draft: true, authorLogin: 'Copilot', files: [], complete: true,
      closingIssueNumbers: [issueOf.get(pieceId)!], ...pull,
    });
  }
  // Gives the piece draft PR `number`, as the turn that opened it would have.
  function withPull(pieceId: string, number: number, state: PieceState, pull: Partial<FakePull> = {}) {
    addPull(pieceId, number, pull);
    patch(pieceId, {
      state, prNumber: number, prUrl: `https://github.com/org/repo/pull/${number}`, headSha: `head-${number}`,
      headRef: `copilot/pull-${number}`,
    });
  }
  return {
    clock, store, effects, ports, run, runner, ctx, patch, addPull, withPull,
    tick: () => implementing(ctx()),
    engine: () => createRunEngine({
      store, effects, access: { open: async () => ports }, now, newId, phases: { reviewing: async () => {} },
    }),
    piece: (pieceId: string) => store.pieces(run.id).find((candidate) => candidate.pieceId === pieceId)!,
    states: () => store.pieces(run.id).map(({ pieceId, state, blocker }) => [pieceId, state, blocker]),
    rows: () => store.sessions(run.id).filter(({ role }) => role === 'implementer'),
    notes: () => store.activity(run.id, 100).filter(({ kind }) => kind === 'note').map(({ pieceId, label }) => [pieceId, label]),
    session: (id: string) => ports.state.sessions.find((candidate) => candidate.id === id)!,
    task: (id: string) => ports.state.tasks.find((candidate) => candidate.id === id)!,
  };
}

it('starts at most 3 pieces in plan order', async () => {
  const { tick, states, ports } = fixture([planPiece('p1'), planPiece('p2'), planPiece('p3'), planPiece('p4')]);
  await tick();
  const started = [['p1', 'implementing', null], ['p2', 'implementing', null], ['p3', 'implementing', null], ['p4', 'filed', null]];
  expect(states()).toEqual(started);
  expect(ports.state.sessions.map(({ prompts }) => /issue #(\d+)/.exec(prompts[0]!.prompt)?.[1])).toEqual(['43', '44', '45']);
  expect(ports.calls).toEqual(['sessions.start', 'sessions.start', 'sessions.start']);

  await tick();
  expect(states()).toEqual(started);
  expect(ports.calls.filter((call) => call === 'sessions.start')).toHaveLength(3);
});

it('starts a dependent piece after its prerequisite merges', async () => {
  const { tick, states, rows, ports, patch, withPull } = fixture([planPiece('p1'), planPiece('p2', ['p1'])]);
  await tick();
  patch('p1', { state: 'ready', prNumber: 50, headSha: 'head-50' });
  await tick();
  withPull('p1', 50, 'ready');
  await tick();
  expect(states()).toEqual([['p1', 'ready', null], ['p2', 'blocked', null]]);

  Object.assign(ports.state.pulls[0]!, { state: 'closed', merged: true });
  await tick();
  expect(states()).toEqual([['p1', 'merged', null], ['p2', 'implementing', null]]);
  expect(rows().map(({ pieceId, active }) => [pieceId, active])).toEqual([['p1', false], ['p2', true]]);
});

it('blocks dependents when a prerequisite PR closes unmerged', async () => {
  const { tick, states, rows, ports, withPull } = fixture([planPiece('p1'), planPiece('p2', ['p1']), planPiece('p3', ['p2'])]);
  await tick();
  withPull('p1', 50, 'in_review', { state: 'closed' });
  await tick();
  expect(states()).toEqual([['p1', 'closed', null], ['p2', 'blocked', 'prerequisite_closed'], ['p3', 'blocked', null]]);
  expect(rows().map(({ pieceId, active }) => [pieceId, active])).toEqual([['p1', false]]);
  expect(ports.calls.filter((call) => call === 'sessions.start')).toHaveLength(1);
});

it('merges a PR whose implementer was already retired', async () => {
  const { tick, states, rows, store, patch, withPull } = fixture([planPiece('p1')]);
  await tick();
  withPull('p1', 50, 'in_review', { state: 'closed', merged: true });
  patch('p1', { blocker: 'implementer_failed' });
  store.updateSession(rows()[0]!.id, { active: false });
  await tick();
  expect(states()).toEqual([['p1', 'merged', null]]);
});

it('retires every session of a piece whose PR merges', async () => {
  const { tick, states, store, run, withPull } = fixture([planPiece('p1'), planPiece('p2')]);
  await tick();
  withPull('p1', 50, 'in_review', { state: 'closed', merged: true });
  store.addSession({
    runId: run.id, pieceId: 'p1', role: 'reviewer', workMode: 'factory_managed', model: 'claude-sonnet-4', reasoningEffort: null,
    sessionId: 'review-p1', headSha: 'head-50', pendingTurnId: 'turn-1',
  });
  await tick();
  expect(states()).toEqual([['p1', 'merged', null], ['p2', 'implementing', null]]);
  expect(store.sessions(run.id).filter(({ active }) => active).map(({ pieceId, role }) => [pieceId, role]))
    .toEqual([['p2', 'implementer']]);
});

it('settles a failed or implementing piece whose PR the requester merged or closed', async () => {
  const { tick, states, store, run, withPull } = fixture([planPiece('p1'), planPiece('p2'), planPiece('p3', ['p2'])]);
  await tick();
  withPull('p1', 50, 'failed', { state: 'closed', merged: true });
  withPull('p2', 51, 'implementing', { state: 'closed' });
  await tick();
  expect(states()).toEqual([['p1', 'merged', null], ['p2', 'closed', null], ['p3', 'blocked', 'prerequisite_closed']]);
  expect(store.sessions(run.id).filter(({ active }) => active)).toEqual([]);
});

it('fails a piece whose turn ends without a PR once the link wait is over', async () => {
  const { tick, states, rows, notes, session, clock } = fixture([planPiece('p1')]);
  await tick();
  session('id-1').turns.set('id-2', ended);
  await tick();
  expect(states()).toEqual([['p1', 'implementing', null]]);
  clock.now += linkWaitMs;
  await tick();
  expect(states()).toEqual([['p1', 'failed', 'implementer_failed']]);
  expect(notes()).toEqual([['p1', 'Ended without a pull request']]);
  expect(rows().map(({ active }) => active)).toEqual([false]);
});

it('fails a piece whose implementer fails, and starts a new session on retry', async () => {
  const { tick, states, rows, notes, patch, task, ports } = fixture([planPiece('p1')]);
  await tick();
  Object.assign(task('id-1'), { state: 'cancelled', error: null });
  await tick();
  expect(states()).toEqual([['p1', 'failed', 'implementer_failed']]);
  expect(notes()).toEqual([]);

  patch('p1', { state: 'filed', blocker: null });
  await tick();
  expect(states()).toEqual([['p1', 'implementing', null]]);
  expect(rows().map(({ sessionId, active }) => [sessionId, active])).toEqual([['id-1', false], ['id-3', true]]);
  expect(ports.state.sessions.map(({ id }) => id)).toEqual(['id-1', 'id-3']);
});

it('shows agent_waiting and clears it', async () => {
  const { tick, states, task } = fixture([planPiece('p1')]);
  await tick();
  task('id-1').state = 'waiting_for_user';
  await tick();
  expect(states()).toEqual([['p1', 'implementing', 'agent_waiting']]);
  await tick();
  expect(states()).toEqual([['p1', 'implementing', 'agent_waiting']]);
  task('id-1').state = 'in_progress';
  await tick();
  expect(states()).toEqual([['p1', 'implementing', null]]);
});

it('does not create a second session after an ambiguous start', async () => {
  const { tick, states, rows, ports, runner, ctx, clock } = fixture([planPiece('p1')]);
  ports.fault('sessions.start', 'lose');
  await tick();
  await tick();
  expect(states()).toEqual([['p1', 'filed', null]]);
  expect(ports.calls).toEqual(['sessions.start']);

  clock.now += reconcileDelayMs;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  await tick();
  expect(states()).toEqual([['p1', 'implementing', null]]);
  expect(ports.state.sessions.map(({ id }) => id)).toEqual(['id-1']);
  expect(rows().map(({ sessionId, active }) => [sessionId, active])).toEqual([['id-1', true]]);
  expect(ports.calls).toEqual(['sessions.start', 'tasks.task']);
});

it('sends a piece to review when its turn ends with a PR, and marks an unchanged revision ready', async () => {
  const { tick, ctx, store, run, states, piece, patch, addPull, session, task, ports } = fixture([planPiece('p1'), planPiece('p2')]);
  await tick();
  const opened = [{ id: 'p1', sessionId: 'id-1', turnId: 'id-2', number: 50 }, { id: 'p2', sessionId: 'id-3', turnId: 'id-4', number: 51 }];
  for (const { id, sessionId, turnId, number } of opened) {
    addPull(id, number);
    task(sessionId).pullNumbers = [number];
    session(sessionId).turns.set(turnId, ended);
  }
  await tick();
  expect(states()).toEqual([['p1', 'in_review', null], ['p2', 'in_review', null]]);
  expect(piece('p1')).toMatchObject({
    prNumber: 50, prUrl: 'https://github.com/org/repo/pull/50', headSha: 'head-50', headRef: 'copilot/pull-50',
  });

  // A review asked for changes on both pieces, and their follow-ups were sent.
  const verdict: Verdict = { verdict: 'changes_requested', findings: [finding, finding] };
  for (const { id, number } of opened) {
    const reviewer = store.addSession({
      runId: run.id, pieceId: id, role: 'reviewer', workMode: 'factory_managed', model: 'claude-sonnet-4', reasoningEffort: null,
      sessionId: `review-${id}`, headSha: `head-${number}`, pendingTurnId: 'turn-1',
    });
    store.addRound({ runId: run.id, pieceId: id, headSha: `head-${number}`, reviewerSession: reviewer.id });
    store.updateRound(run.id, id, 1, { state: 'followed_up', counted: true, verdict });
    await expect(ctx().workMode.followUp(ctx(), piece(id), { text: 'Please revise this pull request.', subject: `mention:${id}:1` }))
      .resolves.toBe('sent');
    patch(id, { state: 'revising', roundsUsed: 1 });
  }
  session('id-1').turns.set('mention-p1-1', ended);
  session('id-3').turns.set('mention-p2-1', ended);
  ports.state.pulls[1]!.headSha = 'head-51-revised';
  await tick();
  expect(states()).toEqual([['p1', 'ready', null], ['p2', 'in_review', null]]);
  expect(piece('p1')).toMatchObject({ openFindings: 2, headSha: 'head-50' });
  expect(piece('p2')).toMatchObject({ openFindings: null, headSha: 'head-51-revised' });
});

it('ignores the failure a piece was retried from for 10 minutes', async () => {
  const { tick, states, piece, patch, notes, session, task, clock, withPull } = fixture([planPiece('p1')]);
  await tick();
  withPull('p1', 50, 'revising');
  clock.now += pollMs.active;
  Object.assign(task('id-1'), { state: 'failed', error: 'The session crashed.', updatedAt: clock.now });
  await tick();
  expect(states()).toEqual([['p1', 'failed', 'implementer_failed']]);

  patch('p1', { state: 'filed', blocker: null });
  clock.now += pollMs.active;
  await tick();
  const retriedAt = clock.now;
  expect(piece('p1')).toMatchObject({ state: 'implementing', blocker: null, prNumber: 50, assignedAt: retriedAt, attempts: 2 });
  expect(session('id-1').prompts.at(-1)).toEqual({ turnId: 'mention-p1-retry-2', prompt: 'Continue this piece on its pull request.' });

  clock.now += pollMs.active;
  await tick();
  clock.now = retriedAt + 599_999;
  await tick();
  expect(states()).toEqual([['p1', 'implementing', null]]);
  // A session that never takes the retry up can't hold the piece longer than that.
  clock.now = retriedAt + 600_000;
  await tick();
  expect(states()).toEqual([['p1', 'failed', 'implementer_failed']]);
  expect(notes()).toEqual([['p1', 'The session crashed.'], ['p1', 'The session crashed.']]);
});

it("ends a retried piece's turn on its own PR", async () => {
  const { tick, states, piece, patch, addPull, withPull, session, task, ports, clock } = fixture([planPiece('p1'), planPiece('p2')]);
  await tick();
  withPull('p1', 50, 'revising');
  withPull('p2', 52, 'revising');
  clock.now += pollMs.active;
  for (const id of ['id-1', 'id-3']) Object.assign(task(id), { state: 'failed', updatedAt: clock.now });
  await tick();
  expect(states()).toEqual([['p1', 'failed', 'implementer_failed'], ['p2', 'failed', 'implementer_failed']]);
  for (const id of ['p1', 'p2']) patch(id, { state: 'filed', blocker: null });
  clock.now += pollMs.active;
  await tick();
  expect(states()).toEqual([['p1', 'implementing', null], ['p2', 'implementing', null]]);

  // The first session also lists another PR that closes the sub-issue; the second session's task is gone.
  addPull('p1', 51);
  clock.now += pollMs.active;
  Object.assign(task('id-1'), { state: 'idle', updatedAt: clock.now, pullNumbers: [51, 50] });
  ports.state.tasks = ports.state.tasks.filter(({ id }) => id !== 'id-3');
  session('id-1').turns.set('mention-p1-retry-2', ended);
  session('id-3').turns.set('mention-p2-retry-2', ended);
  await tick();
  expect(states()).toEqual([['p1', 'in_review', null], ['p2', 'in_review', null]]);
  expect(piece('p1')).toMatchObject({ prNumber: 50, prUrl: 'https://github.com/org/repo/pull/50', headSha: 'head-50' });
  expect(piece('p2')).toMatchObject({ prNumber: 52, prUrl: 'https://github.com/org/repo/pull/52', headSha: 'head-52' });
});

it('ends a stale checks wait when a turn puts the piece back in review on a new head', async () => {
  const { tick, piece, patch, withPull, session, ports, clock } = fixture([planPiece('p1')]);
  await tick();
  withPull('p1', 50, 'implementing');
  patch('p1', { checksWaitStartedAt: clock.now });
  ports.state.pulls[0]!.headSha = 'head-50-retried';
  session('id-1').turns.set('id-2', ended);
  clock.now += 60_000;
  await tick();
  expect(piece('p1')).toMatchObject({ state: 'in_review', headSha: 'head-50-retried', checksWaitStartedAt: null });
});

it('fails a piece whose pull request is gone when its turn ends', async () => {
  const { tick, states, notes, withPull, session, ports } = fixture([planPiece('p1')]);
  await tick();
  withPull('p1', 50, 'implementing');
  ports.state.pulls = [];
  session('id-1').turns.set('id-2', ended);
  await tick();
  expect(states()).toEqual([['p1', 'failed', 'implementer_failed']]);
  expect(notes()).toEqual([['p1', 'Ended without a pull request']]);
});

it('assigns an unlinked GitHub-managed piece again on retry', async () => {
  const { tick, states, piece, patch, ports, clock } = fixture([planPiece('p1')], 'github_managed');
  await tick();
  clock.now += linkWaitMs;
  await tick();
  expect(states()).toEqual([['p1', 'implementing', null]]);

  patch('p1', { state: 'filed' });
  await tick();
  expect(ports.calls).toEqual(['github.assignCopilot', 'tasks.tasksSince', 'github.unassignCopilot', 'github.assignCopilot']);
  expect(piece('p1')).toMatchObject({ state: 'implementing', assignedAt: clock.now, attempts: 2 });
});

// Retry piece, as the requester's command applies it.
function retryPiece({ store, effects, run, clock }: ReturnType<typeof fixture>, pieceId: string, requestId: string) {
  const commands = createRunCommands({
    store, effects, capabilities, access: () => 'valid', requestKey: new Uint8Array(32), now: () => clock.now,
  });
  commands.act({ id: run.requesterId }, run.id, { requestId, action: 'retry_piece', pieceId });
}

it('starts a new session for a factory-managed piece reopened after its pull request closed during a retry', async () => {
  const f = fixture([planPiece('p1')]);
  const { tick, states, piece, patch, rows, store, effects, run, task, ports, withPull } = f;
  await tick();
  // The session opened PR #50 for the piece, then failed; Retry piece continues the piece on its pull request.
  withPull('p1', 50, 'failed');
  patch('p1', { blocker: 'implementer_failed' });
  task('id-1').pullNumbers = [50];
  store.updateSession(rows()[0]!.id, { active: false });
  retryPiece(f, 'p1', 'retry-1');
  // The continuation reaches the session, but its response is lost; then the requester closes the pull request.
  ports.fault('sessions.send', 'lose');
  await tick();
  const continuation = `turn:${rows()[0]!.id}:mention-p1-retry-2`;
  expect(effects.find(run.id, 'resume_session', continuation)?.state).toBe('uncertain');
  ports.state.pulls[0]!.state = 'closed';
  await tick();
  expect(states()).toEqual([['p1', 'closed', null]]);

  retryPiece(f, 'p1', 'retry-2');
  expect(piece('p1')).toMatchObject({ state: 'filed', prNumber: null, attempts: 2 });
  expect(store.closedPrs(run.id)).toEqual(new Map([['p1', [{ number: 50, url: 'https://github.com/org/repo/pull/50' }]]]));
  await tick();
  // The replacement is a new attempt: Retry piece concluded the continuation the previous attempt left uncertain, so it doesn't
  // hold the replacement to the old session.
  expect(effects.find(run.id, 'resume_session', continuation)).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR' });
  expect(ports.state.sessions.map(({ id }) => id)).toEqual(['id-1', 'id-3']);
  expect(rows().map(({ sessionId, active }) => [sessionId, active])).toEqual([['id-1', false], ['id-3', true]]);
  expect(piece('p1')).toMatchObject({ state: 'implementing', attempts: 3 });
});

it('reassigns a reopened GitHub-managed piece whose pull request closed during a retry, never linking it again', async () => {
  const f = fixture([planPiece('p1')], 'github_managed');
  const { tick, states, piece, effects, run, ports, addPull, clock } = f;
  await tick();
  // GitHub's task for the assignment opened PR #50 for the piece, then failed; Retry piece continues the piece on it.
  addPull('p1', 50);
  ports.state.tasks.push(githubTask('task-1', clock.now, { pullNumbers: [50], state: 'failed', error: 'The agent stopped.' }));
  await tick();
  expect(states()).toEqual([['p1', 'failed', 'implementer_failed']]);
  retryPiece(f, 'p1', 'retry-1');
  // The @copilot mention is posted, but its response is lost; then the requester closes the pull request.
  ports.fault('github.createComment', 'lose');
  clock.now += pollMs.active;
  await tick();
  expect(effects.find(run.id, 'post_comment', 'mention:p1:retry-2')?.state).toBe('uncertain');
  ports.state.pulls[0]!.state = 'closed';
  await tick();
  expect(states()).toEqual([['p1', 'closed', null]]);

  retryPiece(f, 'p1', 'retry-2');
  // GitHub takes the mention up in a new task on the closed pull request.
  ports.state.tasks.push(githubTask('task-2', clock.now, { pullNumbers: [50] }));
  ports.calls.length = 0;
  await tick();
  expect(ports.calls).toEqual(['github.unassignCopilot', 'github.assignCopilot']);
  expect(effects.find(run.id, 'assign_copilot', 'assign:p1:3')?.state).toBe('confirmed');
  expect(piece('p1')).toMatchObject({ state: 'implementing', prNumber: null, assignedAt: clock.now, attempts: 3 });

  clock.now += pollMs.active;
  await tick();
  expect(piece('p1')).toMatchObject({ state: 'implementing', prNumber: null });

  addPull('p1', 51);
  ports.state.tasks.push(githubTask('task-3', clock.now, { pullNumbers: [51] }));
  clock.now += pollMs.active;
  await tick();
  expect(piece('p1')).toMatchObject({ state: 'implementing', prNumber: 51 });
});

it('keeps the run working when a merged prerequisite frees a piece that cannot start yet', async () => {
  const { tick, engine, store, run, states, ports, clock, withPull } = fixture([planPiece('p1'), planPiece('p2', ['p1'])]);
  await tick();
  withPull('p1', 50, 'ready', { state: 'closed', merged: true });
  ports.fault('sessions.start', 'rate_limit');
  await engine().runNext();
  expect(states()).toEqual([['p1', 'merged', null], ['p2', 'filed', null]]);
  expect(store.run(run.id)).toMatchObject({ state: 'working', nextPollAt: clock.now + 5_000 });
});
